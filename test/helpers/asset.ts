import {
  type AssetUploadFile,
  type AssetVersionView,
  type AssetView,
  assetEtagOf,
  type ListAssetsQuery,
} from '../../src/domain/assets'
import type { Principal } from '../../src/domain/auth/principal'
import { cursorOf, valueInCursor } from '../../src/domain/cursor'
import { DEFAULT_PAGE_SIZE, ifMatchSatisfied, MAX_REVISION } from '../../src/domain/documents'
import { newId } from '../../src/domain/ids'
import { problems } from '../../src/domain/problems'
import { detectAssetType, validateAssetRenameName } from '../../src/services/asset/detect'
import type { AssetRestoration, AssetService } from '../../src/services/asset/service'
import { sha256Hex } from '../../src/storage/blob/keys'
import { ASSET_BYTES } from './app'

export interface FakeAssetVersion {
  view: AssetVersionView
  content: Uint8Array
}

export interface FakeAsset {
  view: AssetView
  versions: FakeAssetVersion[]
}

export interface FakeAssetCalls {
  list: { documentId: string; query: ListAssetsQuery | undefined }[]
  upload: {
    documentId: string
    files: readonly AssetUploadFile[]
    by: Principal
    requestId: string
  }[]
  download: { documentId: string; name: string }[]
  replace: {
    documentId: string
    name: string
    content: Uint8Array
    by: Principal
    requestId: string
    ifMatch: string | undefined
  }[]
  rename: {
    documentId: string
    name: string
    newName: string
    by: Principal
    requestId: string
    ifMatch: string | undefined
  }[]
  delete: {
    documentId: string
    name: string
    by: Principal
    requestId: string
    ifMatch: string | undefined
  }[]
  versions: {
    documentId: string
    name: string
    page: { limit?: number; cursor?: string } | undefined
  }[]
  downloadVersion: { documentId: string; name: string; version: number }[]
  restore: {
    assetId: string
    restoration: AssetRestoration
    by: Principal
    requestId: string
    ifMatch: string | undefined
  }[]
}

const STAMP = '2026-11-29T19:26:00.000Z'

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

export function anAsset(
  documentId: string,
  overrides: Partial<AssetView> = {},
  content: Uint8Array = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><text x="8" y="24">Checkout</text></svg>\n',
  ),
): FakeAsset {
  const sha256 = sha256Hex(content)
  const view: AssetView = {
    id: overrides.id ?? newId(),
    document_id: documentId,
    name: overrides.name ?? 'checkout-flow.svg',
    content_type: overrides.content_type ?? 'image/svg+xml',
    size_bytes: overrides.size_bytes ?? content.byteLength,
    sha256: overrides.sha256 ?? sha256,
    current_version: overrides.current_version ?? 1,
    referenced: overrides.referenced ?? true,
    created_at: overrides.created_at ?? STAMP,
    updated_at: overrides.updated_at ?? STAMP,
    deleted_at: overrides.deleted_at ?? null,
  }
  const version: AssetVersionView = {
    version: view.current_version,
    content_type: view.content_type,
    size_bytes: view.size_bytes,
    sha256: view.sha256,
    author: 'alice',
    author_client_id: null,
    created_at: view.updated_at,
  }
  return { view, versions: [{ view: version, content }] }
}

/**
 * In-memory `AssetService` stand-in for route and OpenAPI contract tests.
 * Uses the real `detectAssetType` and `validateAssetRenameName` so route unit
 * tests exercise the same rules as production.
 */
export function fakeAssetService(
  options: { assetBytes?: number; hasDocument?: (id: string) => boolean } = {},
) {
  const assetBytes = options.assetBytes ?? ASSET_BYTES
  const hasDocument = options.hasDocument ?? (() => true)
  const stored = new Map<string, FakeAsset>()
  const calls: FakeAssetCalls = {
    list: [],
    upload: [],
    download: [],
    replace: [],
    rename: [],
    delete: [],
    versions: [],
    downloadVersion: [],
    restore: [],
  }

  const liveByName = (documentId: string, name: string): FakeAsset | undefined => {
    for (const item of stored.values()) {
      if (
        item.view.document_id === documentId &&
        item.view.name === name &&
        item.view.deleted_at === null
      ) {
        return item
      }
    }
    return undefined
  }

  const checkIfMatch = (asset: AssetView, ifMatch: string | undefined) => {
    const etag = assetEtagOf({ id: asset.id, version: asset.current_version })
    if (!ifMatchSatisfied(ifMatch, etag)) {
      throw problems.preconditionFailed(`If-Match does not match ${etag}`)
    }
  }

  const service: AssetService = {
    async list(documentId, query) {
      calls.list.push({ documentId, query })
      if (!hasDocument(documentId)) return undefined
      const includeDeleted = query?.include_deleted === 'true'
      const onlyDeleted = query?.only_deleted === 'true'
      const rows = [...stored.values()]
        .map((item) => item.view)
        .filter((item) => {
          if (item.document_id !== documentId) return false
          if (onlyDeleted) return item.deleted_at !== null
          if (!includeDeleted) return item.deleted_at === null
          return true
        })
        .sort((left, right) => {
          if (left.name !== right.name) return left.name < right.name ? -1 : 1
          const leftDel = left.deleted_at === null ? 0 : 1
          const rightDel = right.deleted_at === null ? 0 : 1
          if (leftDel !== rightDel) return leftDel - rightDel
          return left.id < right.id ? -1 : 1
        })
      return { document_id: documentId, assets: rows }
    },

    async upload(documentId, files, by, requestId) {
      calls.upload.push({ documentId, files, by, requestId })
      for (const file of files) {
        if (file.content.byteLength > assetBytes) {
          throw problems.payloadTooLarge(`Asset "${file.name}" exceeds ${assetBytes} bytes`)
        }
      }
      const prepared: { name: string; content: Uint8Array; contentType: string; sha256: string }[] =
        []
      const issues: { path: string; message: string }[] = []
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
      if (!hasDocument(documentId)) throw problems.notFound('document')
      for (const item of prepared) {
        if (liveByName(documentId, item.name) !== undefined) {
          throw problems.conflict(`An asset with this name exists: ${item.name}`)
        }
      }
      const created: AssetView[] = []
      for (const item of prepared) {
        const now = new Date().toISOString()
        const view: AssetView = {
          id: newId(),
          document_id: documentId,
          name: item.name,
          content_type: item.contentType,
          size_bytes: item.content.byteLength,
          sha256: item.sha256,
          current_version: 1,
          referenced: false,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        }
        const version: AssetVersionView = {
          version: 1,
          content_type: item.contentType,
          size_bytes: item.content.byteLength,
          sha256: item.sha256,
          author: by.name,
          author_client_id: by.kind === 'service' ? by.clientId : null,
          created_at: now,
        }
        stored.set(view.id, { view, versions: [{ view: version, content: item.content }] })
        created.push(view)
      }
      return { assets: created }
    },

    async download(documentId, name) {
      calls.download.push({ documentId, name })
      if (!hasDocument(documentId)) return { missing: 'document' }
      const item = liveByName(documentId, name)
      if (item === undefined) return { missing: 'asset' }
      const latest = item.versions.find((v) => v.view.version === item.view.current_version)
      if (latest === undefined) return { missing: 'asset' }
      return {
        value: {
          assetId: item.view.id,
          name: item.view.name,
          version: item.view.current_version,
          contentType: item.view.content_type,
          sizeBytes: item.view.size_bytes,
          sha256: item.view.sha256,
          body: streamOf(latest.content),
        },
      }
    },

    async replace(documentId, name, content, by, requestId, ifMatch) {
      calls.replace.push({ documentId, name, content, by, requestId, ifMatch })
      if (content.byteLength > assetBytes) {
        throw problems.payloadTooLarge(`Asset "${name}" exceeds ${assetBytes} bytes`)
      }
      const detected = await detectAssetType(content, name)
      if (!detected.ok) {
        throw problems.validation([{ path: 'body.file', message: `"${name}" ${detected.reason}` }])
      }
      if (!hasDocument(documentId)) throw problems.notFound('document')
      const item = liveByName(documentId, name)
      if (item === undefined) throw problems.notFound('asset')
      checkIfMatch(item.view, ifMatch)
      const sha256 = sha256Hex(content)
      if (item.view.sha256 === sha256 && item.view.content_type === detected.contentType) {
        return { asset: item.view }
      }
      const nextVersion = item.view.current_version + 1
      const now = new Date().toISOString()
      const updated: AssetView = {
        ...item.view,
        content_type: detected.contentType,
        size_bytes: content.byteLength,
        sha256,
        current_version: nextVersion,
        updated_at: now,
      }
      const version: AssetVersionView = {
        version: nextVersion,
        content_type: detected.contentType,
        size_bytes: content.byteLength,
        sha256,
        author: by.name,
        author_client_id: by.kind === 'service' ? by.clientId : null,
        created_at: now,
      }
      item.view = updated
      item.versions.push({ view: version, content })
      return { asset: updated }
    },

    async rename(documentId, name, newName, by, requestId, ifMatch) {
      calls.rename.push({ documentId, name, newName, by, requestId, ifMatch })
      if (!hasDocument(documentId)) throw problems.notFound('document')
      const item = liveByName(documentId, name)
      if (item === undefined) throw problems.notFound('asset')
      checkIfMatch(item.view, ifMatch)
      const fault = validateAssetRenameName(newName, item.view.content_type)
      if (fault !== undefined) {
        throw problems.validation([{ path: 'body.name', message: `"${newName}" ${fault}` }])
      }
      if (newName === item.view.name) return { asset: item.view }
      if (liveByName(documentId, newName) !== undefined) {
        throw problems.conflict(`An asset with this name exists: ${newName}`)
      }
      item.view = { ...item.view, name: newName, updated_at: new Date().toISOString() }
      return { asset: item.view }
    },

    async delete(documentId, name, by, requestId, ifMatch) {
      calls.delete.push({ documentId, name, by, requestId, ifMatch })
      if (!hasDocument(documentId)) throw problems.notFound('document')
      const item = liveByName(documentId, name)
      if (item === undefined) throw problems.notFound('asset')
      checkIfMatch(item.view, ifMatch)
      item.view = { ...item.view, deleted_at: new Date().toISOString(), referenced: false }
    },

    async versions(documentId, name, page = {}) {
      calls.versions.push({ documentId, name, page })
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
      if (!hasDocument(documentId)) return { missing: 'document' }
      const item = liveByName(documentId, name)
      if (item === undefined) return { missing: 'asset' }
      const all = [...item.versions]
        .map((v) => v.view)
        .filter((v) => below === undefined || v.version < below)
        .sort((left, right) => right.version - left.version)
      const shown = all.slice(0, limit)
      const last = shown.at(-1)
      return {
        value: {
          asset_id: item.view.id,
          name: item.view.name,
          current_version: item.view.current_version,
          versions: shown,
          next_cursor:
            all.length > limit && last !== undefined ? cursorOf({ version: last.version }) : null,
        },
      }
    },

    async downloadVersion(documentId, name, version) {
      calls.downloadVersion.push({ documentId, name, version })
      if (!hasDocument(documentId)) return { missing: 'document' }
      const item = liveByName(documentId, name)
      if (item === undefined) return { missing: 'asset' }
      const found = item.versions.find((v) => v.view.version === version)
      if (found === undefined) return { missing: 'version' }
      return {
        value: {
          assetId: item.view.id,
          name: item.view.name,
          version: found.view.version,
          contentType: found.view.content_type,
          sizeBytes: found.view.size_bytes,
          sha256: found.view.sha256,
          body: streamOf(found.content),
        },
      }
    },

    async restore(assetId, restoration, by, requestId, ifMatch) {
      calls.restore.push({ assetId, restoration, by, requestId, ifMatch })
      const item = stored.get(assetId)
      if (item === undefined) throw problems.notFound('asset')
      if (!hasDocument(item.view.document_id)) throw problems.conflict('Document is deleted')
      checkIfMatch(item.view, ifMatch)
      if (item.view.deleted_at === null) return { asset: item.view }
      const name = restoration.name ?? item.view.name
      if (name !== item.view.name) {
        const fault = validateAssetRenameName(name, item.view.content_type)
        if (fault !== undefined) {
          throw problems.validation([{ path: 'body.name', message: `"${name}" ${fault}` }])
        }
      }
      if (liveByName(item.view.document_id, name) !== undefined) {
        throw problems.conflict(`An asset with this name exists: ${name}`)
      }
      item.view = { ...item.view, name, deleted_at: null }
      return { asset: item.view }
    },
  }

  return {
    service,
    calls,
    add(asset: FakeAsset) {
      stored.set(asset.view.id, asset)
      return asset
    },
    clear() {
      stored.clear()
    },
  }
}
