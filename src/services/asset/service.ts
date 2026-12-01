import type { Logger } from 'pino'
import {
  type AssetDownload,
  type AssetList,
  type AssetUploadFile,
  type AssetVersionList,
  type AssetVersionView,
  type AssetView,
  assetEtagOf,
  type ListAssetsQuery,
  type UploadedAssets,
} from '../../domain/assets'
import type { Principal } from '../../domain/auth/principal'
import { cursorOf, valueInCursor } from '../../domain/cursor'
import { DEFAULT_PAGE_SIZE, ifMatchSatisfied, MAX_REVISION } from '../../domain/documents'
import { newId } from '../../domain/ids'
import { type ProblemIssue, problems } from '../../domain/problems'
import { blobKey, sha256Hex } from '../../storage/blob/keys'
import type { S3BlobStore } from '../../storage/blob/s3'
import {
  type AssetRecord,
  type AssetVersionRecord,
  findAssetById,
  findAssetVersion,
  findLiveAsset,
  insertAsset,
  insertAssetVersion,
  listAssetsByDocument,
  listAssetVersions,
  renameAssetRecord,
  restoreAssetRecord,
  softDeleteAsset,
  updateAssetContent,
} from '../../storage/db/assets'
import { auditEventFrom, recordAuditEvent } from '../../storage/db/audit'
import { referencedAssetIds, syncDocumentAssetLinks } from '../../storage/db/derived'
import { type DocumentRecord, findDocument, findLiveDocument } from '../../storage/db/documents'
import { isUniqueViolation } from '../../storage/db/errors'
import type { Database, Executor } from '../../storage/db/index'
import { detectAssetType, validateAssetRenameName } from './detect'

export type AssetFound<T> =
  | { readonly value: T }
  | { readonly missing: 'document' | 'asset' | 'version' }

export interface AssetRestoration {
  readonly name?: string
}

export interface AssetService {
  /** Lists assets of a live document with live reference state (FR-A6). */
  list(documentId: string, query?: ListAssetsQuery): Promise<AssetList | undefined>
  /** Uploads one or more new assets to a live document in one transaction (FR-A1, FR-A2). */
  upload(
    documentId: string,
    files: readonly AssetUploadFile[],
    by: Principal,
    requestId: string,
  ): Promise<UploadedAssets>
  /** Streams the current version of a live asset (FR-A3). */
  download(documentId: string, name: string): Promise<AssetFound<AssetDownload>>
  /** Replaces a live asset's bytes, creating a new version unless unchanged (FR-A4). */
  replace(
    documentId: string,
    name: string,
    content: Uint8Array,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<{ asset: AssetView }>
  /** Renames a live asset within its document without creating a new version. */
  rename(
    documentId: string,
    name: string,
    newName: string,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<{ asset: AssetView }>
  /** Soft-deletes a live asset (FR-A5). */
  delete(
    documentId: string,
    name: string,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<void>
  /** Lists versions of a live asset, newest first, with keyset pagination (FR-A4). */
  versions(
    documentId: string,
    name: string,
    page?: { limit?: number; cursor?: string },
  ): Promise<AssetFound<AssetVersionList>>
  /** Streams a specific version of a live asset (FR-A4, FR-A3). */
  downloadVersion(
    documentId: string,
    name: string,
    version: number,
  ): Promise<AssetFound<AssetDownload>>
  /** Restores a soft-deleted asset by id during retention (FR-A5; plan.md, decision 20). */
  restore(
    assetId: string,
    restoration: AssetRestoration,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<{ asset: AssetView }>
}

export interface AssetDependencies {
  database: Database
  blobs: Pick<S3BlobStore, 'putIfAbsent' | 'get'>
  /** Maximum size of a single asset in bytes (`MAX_ASSET_BYTES`). */
  assetBytes: number
  /** How long a deleted asset stays restorable, in days (`RETENTION_DELETED_DAYS`). */
  retentionDeletedDays: number
  logger: Logger
}

const DAY_MS = 24 * 60 * 60 * 1000
const ONE_READING = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const

function toAssetView(record: AssetRecord, referenced: boolean): AssetView {
  return {
    id: record.id,
    document_id: record.documentId,
    name: record.name,
    content_type: record.contentType,
    size_bytes: record.sizeBytes,
    sha256: record.sha256,
    current_version: record.currentVersion,
    referenced: record.deletedAt === null && referenced,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    deleted_at: record.deletedAt?.toISOString() ?? null,
  }
}

function toAssetVersionView(record: AssetVersionRecord): AssetVersionView {
  return {
    version: record.version,
    content_type: record.contentType,
    size_bytes: record.sizeBytes,
    sha256: record.sha256,
    author: record.author,
    author_client_id: record.authorClientId,
    created_at: record.createdAt.toISOString(),
  }
}

/**
 * Assets attached to documents (FR-A1 to FR-A6).
 *
 * Every mutation locks the parent `documents` row first (matching `DocumentService`
 * and `replaceDerived`), so asset writes, document writes and indexing never
 * deadlock and `document_links.resolved_asset_id` stays exact.
 */
export function createAssetService(deps: AssetDependencies): AssetService {
  const db = deps.database.db
  const { blobs, assetBytes, retentionDeletedDays, logger } = deps

  const tooLarge = (name: string, bytes: number) =>
    problems.payloadTooLarge(
      `The asset "${name}" is ${bytes} bytes, and an asset may be at most ${assetBytes} bytes`,
    )

  const missingBlob = (assetId: string, sha256: string) => {
    logger.error({ assetId, sha256 }, 'the file of an asset version is not in the object store')
    return new Error(
      `The file stored under ${sha256} of asset ${assetId} is not in the object store`,
    )
  }

  const expectVersion = (asset: AssetRecord, ifMatch: string | undefined): void => {
    const etag = assetEtagOf({ id: asset.id, version: asset.currentVersion })
    if (!ifMatchSatisfied(ifMatch, etag)) {
      throw problems.preconditionFailed(
        `If-Match does not hold the ETag of the current asset version. The asset is at version ${asset.currentVersion}, whose ETag is ${etag}. Read it again, and send that ETag`,
      )
    }
  }

  const referencedSetOf = async (tx: Executor, doc: DocumentRecord): Promise<Set<string>> => {
    if (doc.indexStatus !== 'indexed' || doc.indexedRevision !== doc.currentRevision) {
      return new Set()
    }
    return referencedAssetIds(tx, doc.id, doc.currentRevision)
  }

  return {
    async list(documentId, query = {}) {
      return db.transaction(async (tx) => {
        const doc = await findLiveDocument(tx, { id: documentId })
        if (doc === undefined) return undefined
        const rows = await listAssetsByDocument(tx, documentId, {
          includeDeleted: query.include_deleted === 'true',
          onlyDeleted: query.only_deleted === 'true',
        })
        const referenced = await referencedSetOf(tx, doc)
        return {
          document_id: doc.id,
          assets: rows.map((row) => toAssetView(row, referenced.has(row.id))),
        }
      }, ONE_READING)
    },

    async upload(documentId, files, by, requestId) {
      // Check sizes before inspecting bytes or hitting stores.
      for (const file of files) {
        if (file.content.byteLength > assetBytes) throw tooLarge(file.name, file.content.byteLength)
      }

      // Detect every file's content type from bytes (FR-A2); report all invalid files together.
      const prepared: {
        readonly name: string
        readonly content: Uint8Array
        readonly contentType: string
        readonly sha256: string
      }[] = []
      const issues: ProblemIssue[] = []
      for (const [index, file] of files.entries()) {
        const detected = await detectAssetType(file.content, file.name)
        if (!detected.ok) {
          issues.push({
            path: files.length === 1 ? 'body.file' : `body.files.${index}`,
            message: `"${file.name}" ${detected.reason}`,
          })
          continue
        }
        prepared.push({
          name: file.name,
          content: file.content,
          contentType: detected.contentType,
          sha256: sha256Hex(file.content),
        })
      }
      if (issues.length > 0) throw problems.validation(issues)

      try {
        return await db.transaction(async (tx) => {
          const doc = await findLiveDocument(tx, { id: documentId }, { lock: 'for update' })
          if (doc === undefined) throw problems.notFound('document')

          for (const item of prepared) {
            const existing = await findLiveAsset(tx, doc.id, item.name)
            if (existing !== undefined) {
              throw nameTaken(doc.id, item.name)
            }
          }

          // Store unique blobs first (D-06); crash before commit leaves unreferenced blobs for R2.10 GC.
          const uploadedBlobs = new Set<string>()
          for (const item of prepared) {
            if (uploadedBlobs.has(item.sha256)) continue
            await blobs.putIfAbsent(blobKey(item.sha256), item.content, { sha256: item.sha256 })
            uploadedBlobs.add(item.sha256)
          }

          const now = new Date()
          const created: AssetRecord[] = []
          for (const item of prepared) {
            const asset = await insertAsset(tx, {
              id: newId(),
              documentId: doc.id,
              name: item.name,
              contentType: item.contentType,
              currentVersion: 1,
              sha256: item.sha256,
              sizeBytes: item.content.byteLength,
              createdAt: now,
              updatedAt: now,
            })
            await insertAssetVersion(tx, {
              assetId: asset.id,
              version: 1,
              sha256: item.sha256,
              sizeBytes: item.content.byteLength,
              contentType: item.contentType,
              author: by.name,
              authorClientId: by.kind === 'service' ? by.clientId : null,
              createdAt: now,
            })
            await recordAuditEvent(tx, {
              ...auditEventFrom(by, requestId, 'asset.created', {
                asset: {
                  id: asset.id,
                  name: asset.name,
                  content_type: asset.contentType,
                  version: 1,
                  size_bytes: asset.sizeBytes,
                  sha256: asset.sha256,
                },
              }),
              documentId: doc.id,
              revision: doc.currentRevision,
            })
            created.push(asset)
          }

          await syncDocumentAssetLinks(tx, doc)
          const referenced = await referencedSetOf(tx, doc)
          return { assets: created.map((asset) => toAssetView(asset, referenced.has(asset.id))) }
        })
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw problems.conflict(
            'An asset with one of these names was created concurrently on this document. Read the assets list and use PATCH to replace an existing asset',
          )
        }
        throw error
      }
    },

    async download(documentId, name) {
      const found: { readonly asset: AssetRecord } | { readonly missing: 'document' | 'asset' } =
        await db.transaction(async (tx) => {
          const doc = await findLiveDocument(tx, { id: documentId })
          if (doc === undefined) return { missing: 'document' as const }
          const asset = await findLiveAsset(tx, doc.id, name)
          if (asset === undefined) return { missing: 'asset' as const }
          return { asset }
        }, ONE_READING)
      if ('missing' in found) return found
      const { asset } = found
      const blob = await blobs.get(blobKey(asset.sha256))
      if (blob === undefined) throw missingBlob(asset.id, asset.sha256)
      return {
        value: {
          assetId: asset.id,
          name: asset.name,
          version: asset.currentVersion,
          contentType: asset.contentType,
          sizeBytes: asset.sizeBytes,
          sha256: asset.sha256,
          body: blob.body,
        },
      }
    },

    async replace(documentId, name, content, by, requestId, ifMatch) {
      if (content.byteLength > assetBytes) throw tooLarge(name, content.byteLength)
      const detected = await detectAssetType(content, name)
      if (!detected.ok) {
        throw problems.validation([{ path: 'body.file', message: `"${name}" ${detected.reason}` }])
      }
      const sha256 = sha256Hex(content)

      return db.transaction(async (tx) => {
        const doc = await findLiveDocument(tx, { id: documentId }, { lock: 'for update' })
        if (doc === undefined) throw problems.notFound('document')
        const current = await findLiveAsset(tx, doc.id, name, { lock: 'for update' })
        if (current === undefined) throw problems.notFound('asset')
        expectVersion(current, ifMatch)

        const referenced = await referencedSetOf(tx, doc)
        if (current.sha256 === sha256 && current.contentType === detected.contentType) {
          return { asset: toAssetView(current, referenced.has(current.id)) }
        }
        if (current.currentVersion >= MAX_REVISION) {
          throw problems.validation([
            {
              path: 'body.file',
              message: `cannot create version ${current.currentVersion + 1}: an asset may have at most ${MAX_REVISION} versions`,
            },
          ])
        }

        await blobs.putIfAbsent(blobKey(sha256), content, { sha256 })
        const now = new Date()
        const nextVersion = current.currentVersion + 1
        const updated = await updateAssetContent(tx, current.id, {
          contentType: detected.contentType,
          currentVersion: nextVersion,
          sha256,
          sizeBytes: content.byteLength,
          updatedAt: now,
        })
        await insertAssetVersion(tx, {
          assetId: current.id,
          version: nextVersion,
          sha256,
          sizeBytes: content.byteLength,
          contentType: detected.contentType,
          author: by.name,
          authorClientId: by.kind === 'service' ? by.clientId : null,
          createdAt: now,
        })
        await recordAuditEvent(tx, {
          ...auditEventFrom(by, requestId, 'asset.updated', {
            asset: {
              id: current.id,
              name: current.name,
              content_type: detected.contentType,
              from_version: current.currentVersion,
              version: nextVersion,
              size_bytes: content.byteLength,
              sha256,
            },
          }),
          documentId: doc.id,
          revision: doc.currentRevision,
        })
        return { asset: toAssetView(updated, referenced.has(updated.id)) }
      })
    },

    async rename(documentId, name, newName, by, requestId, ifMatch) {
      try {
        return await db.transaction(async (tx) => {
          const doc = await findLiveDocument(tx, { id: documentId }, { lock: 'for update' })
          if (doc === undefined) throw problems.notFound('document')
          const current = await findLiveAsset(tx, doc.id, name, { lock: 'for update' })
          if (current === undefined) throw problems.notFound('asset')
          expectVersion(current, ifMatch)

          const fault = validateAssetRenameName(newName, current.contentType)
          if (fault !== undefined) {
            throw problems.validation([{ path: 'body.name', message: `"${newName}" ${fault}` }])
          }

          if (newName === current.name) {
            const referenced = await referencedSetOf(tx, doc)
            return { asset: toAssetView(current, referenced.has(current.id)) }
          }

          const conflict = await findLiveAsset(tx, doc.id, newName)
          if (conflict !== undefined) throw nameTaken(doc.id, newName)

          const now = new Date()
          const renamed = await renameAssetRecord(tx, current.id, { name: newName, updatedAt: now })
          await syncDocumentAssetLinks(tx, doc)
          await recordAuditEvent(tx, {
            ...auditEventFrom(by, requestId, 'asset.renamed', {
              asset: {
                id: current.id,
                from_name: current.name,
                name: newName,
                version: current.currentVersion,
              },
            }),
            documentId: doc.id,
            revision: doc.currentRevision,
          })
          const referenced = await referencedSetOf(tx, doc)
          return { asset: toAssetView(renamed, referenced.has(renamed.id)) }
        })
      } catch (error) {
        if (isUniqueViolation(error)) throw nameTaken(documentId, newName)
        throw error
      }
    },

    async delete(documentId, name, by, requestId, ifMatch) {
      await db.transaction(async (tx) => {
        const doc = await findLiveDocument(tx, { id: documentId }, { lock: 'for update' })
        if (doc === undefined) throw problems.notFound('document')
        const current = await findLiveAsset(tx, doc.id, name, { lock: 'for update' })
        if (current === undefined) throw problems.notFound('asset')
        expectVersion(current, ifMatch)

        const now = new Date()
        await softDeleteAsset(tx, current.id, now)
        await syncDocumentAssetLinks(tx, doc)
        await recordAuditEvent(tx, {
          ...auditEventFrom(by, requestId, 'asset.deleted', {
            asset: {
              id: current.id,
              name: current.name,
              content_type: current.contentType,
              version: current.currentVersion,
              size_bytes: current.sizeBytes,
              sha256: current.sha256,
            },
          }),
          documentId: doc.id,
          revision: doc.currentRevision,
        })
      })
    },

    async versions(documentId, name, page = {}) {
      const limit = page.limit ?? DEFAULT_PAGE_SIZE
      let below: number | undefined
      if (page.cursor !== undefined) {
        const named = valueInCursor(page.cursor)?.version
        if (
          typeof named !== 'number' ||
          !Number.isInteger(named) ||
          named < 1 ||
          named > MAX_REVISION
        ) {
          throw problems.requestValidation([
            {
              path: 'query.cursor',
              message:
                'is not a cursor this service gave. Send the next_cursor of an answer as it is',
            },
          ])
        }
        below = named
      }
      return db.transaction(async (tx) => {
        const doc = await findLiveDocument(tx, { id: documentId })
        if (doc === undefined) return { missing: 'document' as const }
        const asset = await findLiveAsset(tx, doc.id, name)
        if (asset === undefined) return { missing: 'asset' as const }
        const rows = await listAssetVersions(tx, asset.id, { limit: limit + 1, below })
        const shown = rows.slice(0, limit)
        const last = shown.at(-1)
        return {
          value: {
            asset_id: asset.id,
            name: asset.name,
            current_version: asset.currentVersion,
            versions: shown.map(toAssetVersionView),
            next_cursor:
              rows.length > limit && last !== undefined
                ? cursorOf({ version: last.version })
                : null,
          },
        }
      }, ONE_READING)
    },

    async downloadVersion(documentId, name, version) {
      const found:
        | { readonly asset: AssetRecord; readonly ver: AssetVersionRecord }
        | { readonly missing: 'document' | 'asset' | 'version' } = await db.transaction(
        async (tx) => {
          const doc = await findLiveDocument(tx, { id: documentId })
          if (doc === undefined) return { missing: 'document' as const }
          const asset = await findLiveAsset(tx, doc.id, name)
          if (asset === undefined) return { missing: 'asset' as const }
          const ver = await findAssetVersion(tx, asset.id, version)
          if (ver === undefined) return { missing: 'version' as const }
          return { asset, ver }
        },
        ONE_READING,
      )
      if ('missing' in found) return found
      const { asset, ver } = found
      const blob = await blobs.get(blobKey(ver.sha256))
      if (blob === undefined) throw missingBlob(asset.id, ver.sha256)
      return {
        value: {
          assetId: asset.id,
          name: asset.name,
          version: ver.version,
          contentType: ver.contentType,
          sizeBytes: ver.sizeBytes,
          sha256: ver.sha256,
          body: blob.body,
        },
      }
    },

    async restore(assetId, restoration, by, requestId, ifMatch) {
      let targetName: string | undefined
      return db.transaction(async (tx) => {
        try {
          // Read asset first only to learn its parent documentId, then lock documents -> assets in canonical order.
          const peek = await findAssetById(tx, assetId)
          if (peek === undefined) throw problems.notFound('asset')
          const doc = await findDocument(tx, { id: peek.documentId }, { lock: 'for update' })
          if (doc === undefined) throw problems.notFound('asset')
          if (doc.deletedAt !== null) {
            throw problems.conflict(
              `The document (${doc.id}) that owns this asset is deleted. Restore the document first`,
            )
          }

          const current = await findAssetById(tx, assetId, { lock: 'for update' })
          if (current === undefined) throw problems.notFound('asset')
          if (current.deletedAt === null) {
            expectVersion(current, ifMatch)
            const referenced = await referencedSetOf(tx, doc)
            return { asset: toAssetView(current, referenced.has(current.id)) }
          }

          const now = new Date()
          const until = current.deletedAt.getTime() + retentionDeletedDays * DAY_MS
          if (now.getTime() >= until) {
            throw problems.conflict(
              `The asset was deleted on ${current.deletedAt.toISOString()}, more than ${retentionDeletedDays} day${retentionDeletedDays === 1 ? '' : 's'} ago, and can no longer be restored`,
            )
          }
          expectVersion(current, ifMatch)

          const renamed = restoration.name !== undefined && restoration.name !== current.name
          const name = restoration.name ?? current.name
          if (renamed) {
            const fault = validateAssetRenameName(name, current.contentType)
            if (fault !== undefined) {
              throw problems.validation([{ path: 'body.name', message: `"${name}" ${fault}` }])
            }
          }

          const taken = await findLiveAsset(tx, doc.id, name)
          if (taken !== undefined) {
            throw problems.conflict(
              `An asset with this name exists: ${name} (${taken.id}). Restore this asset under another name, or delete or rename that one first`,
            )
          }
          targetName = name

          const back = await restoreAssetRecord(tx, current.id, name)
          if (back === undefined) {
            throw new Error(`Restoring the deleted asset ${assetId} returned no row`)
          }
          await syncDocumentAssetLinks(tx, doc)
          await recordAuditEvent(tx, {
            ...auditEventFrom(by, requestId, 'asset.restored', {
              asset: {
                id: back.id,
                name: back.name,
                content_type: back.contentType,
                version: back.currentVersion,
              },
              deleted_at: current.deletedAt.toISOString(),
              ...(renamed ? { from_name: current.name } : {}),
            }),
            documentId: doc.id,
            revision: doc.currentRevision,
          })
          const referenced = await referencedSetOf(tx, doc)
          return { asset: toAssetView(back, referenced.has(back.id)) }
        } catch (error) {
          if (isUniqueViolation(error) && targetName !== undefined) {
            throw problems.conflict(
              `Another live asset took the name "${targetName}" while this one was being restored. Restore this asset under another name, or delete or rename that one first`,
            )
          }
          throw error
        }
      })
    },
  }
}

function nameTaken(documentId: string, name: string) {
  return problems.conflict(
    `An asset with this name exists: ${name}. Use PATCH /v1/documents/${documentId}/assets/${name} to replace it`,
  )
}
