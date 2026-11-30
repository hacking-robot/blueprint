import { fileTypeFromBuffer } from 'file-type'
import type { Logger } from 'pino'
import type { Principal } from '../../domain/auth/principal'
import {
  type CreatedDocument,
  collectionOf,
  type DocumentContent,
  type DocumentView,
  fileOf,
  type NewDocument,
  type ResolvedDocument,
  referenceIn,
} from '../../domain/documents'
import { newId } from '../../domain/ids'
import { problems } from '../../domain/problems'
import {
  type CollectionState,
  type EffectiveHeader,
  type HeaderContext,
  processMarkdownHeader,
  processObjectHeader,
} from '../../markdown/header'
import { collectionAddressIn } from '../../markdown/header/schema'
import { blobKey, sha256Hex } from '../../storage/blob/keys'
import type { S3BlobStore } from '../../storage/blob/s3'
import { auditEventFrom, recordAuditEvent } from '../../storage/db/audit'
import { findCollection } from '../../storage/db/collections'
import {
  type DocumentRecord,
  findDocument,
  findDocumentByAlias,
  findLiveDocument,
  insertDocument,
  insertDocumentVersion,
  listDocumentAliases,
  liveDocumentExists,
} from '../../storage/db/documents'
import { isUniqueViolation } from '../../storage/db/errors'
import type { Database } from '../../storage/db/index'
import { enqueue } from '../../storage/db/jobs'

export interface DocumentService {
  /**
   * Creates a document (FR-D1, FR-D7): its file, its first version and its
   * indexing job in one transaction, with an audit event. The path of a
   * document that is not deleted cannot be taken twice.
   */
  create(input: NewDocument, by: Principal, requestId: string): Promise<CreatedDocument>
  /** The document with the id, when it exists and is not deleted. */
  get(id: string): Promise<DocumentView | undefined>
  /** The document, and the stored bytes of its current revision (FR-D2). */
  content(id: string): Promise<DocumentContent | undefined>
  /** The document a reference names: its id, its path, or a former path (FR-D8). */
  resolve(reference: string): Promise<ResolvedDocument | undefined>
}

export interface DocumentDependencies {
  database: Database
  blobs: Pick<S3BlobStore, 'putIfAbsent' | 'get'>
  /** The most the file of a document may be, in bytes. */
  documentBytes: number
  logger: Logger
}

/** The file types whose file is not text, so that its bytes say what it is. */
const KNOWN_BY_BYTES: ReadonlySet<string> = new Set(['pdf', 'docx', 'pptx', 'xlsx'])

function toView(record: DocumentRecord, aliases: readonly string[]): DocumentView {
  return {
    id: record.id,
    path: record.path,
    collection: collectionOf(record.path),
    media_type: record.mediaType,
    size_bytes: record.currentSizeBytes,
    sha256: record.currentSha256,
    revision: record.currentRevision,
    index_status: record.indexStatus,
    indexed_revision: record.indexedRevision,
    aliases: [...aliases],
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    header: record.header,
  }
}

/** The columns a document copies from its header, so that a filter of listing is an ordinary column. */
function facetsOf(header: EffectiveHeader) {
  return {
    title: header.title,
    type: header.type,
    status: header.status,
    stage: header.stage ?? null,
    summary: header.summary ?? null,
    owners: [...header.owners],
    tags: [...header.tags],
    labels: { ...header.labels },
    classification: header.classification,
    language: header.language,
    approvedBy: header.approved_by ?? null,
    approvedAt: header.approved_at === undefined ? null : new Date(header.approved_at),
  }
}

/** What the header module asks about a document reference: its id, or its absolute path, with any `#fragment` left out. A reference that is only a fragment names the document being written. */
function askedOf(reference: string): { id: string } | { path: string } | undefined {
  const fragment = reference.indexOf('#')
  const target = fragment === -1 ? reference : reference.slice(0, fragment)
  return target === '' ? undefined : referenceIn(target)
}

/**
 * Documents (FR-D1, FR-D2, FR-D7, FR-D8). The write path does little work on
 * purpose (architecture.md, section 6.1): the header is validated and
 * stamped, the file is checksummed, and the rest is left to the indexer.
 */
export function createDocumentService(deps: DocumentDependencies): DocumentService {
  const db = deps.database.db
  const { blobs, documentBytes, logger } = deps

  const tooLarge = (bytes: number) =>
    problems.payloadTooLarge(
      `The document is ${bytes} bytes, and a document may be at most ${documentBytes} bytes`,
    )

  /** The type a file's bytes name, when they name one the reader of types knows. */
  const typeInBytes = async (bytes: Uint8Array): Promise<string | undefined> => {
    try {
      return (await fileTypeFromBuffer(bytes))?.ext
    } catch (error) {
      // The reader met bytes it could not look at. They are of no type it knows.
      logger.warn({ err: error }, 'the type of a file could not be read from its bytes')
      return undefined
    }
  }

  /** The document as the API shows it, with its former paths. */
  const viewOf = async (record: DocumentRecord): Promise<DocumentView> =>
    toView(record, await listDocumentAliases(db, record.id))

  return {
    async create(input, by, requestId) {
      // The route has refused a path and a file type that break the rules of the domain; these read them again only to know them.
      const file = fileOf(input.path)
      const address = collectionAddressIn(collectionOf(input.path))
      if (file === undefined || address === undefined) {
        throw new Error(`Creating a document at a path the route did not check: ${input.path}`)
      }
      if (input.content.byteLength > documentBytes) throw tooLarge(input.content.byteLength)
      // The type is read from the bytes and never from what the client says (architecture.md, section 10).
      if (KNOWN_BY_BYTES.has(file.extension)) {
        const seen = await typeInBytes(input.content)
        if (seen !== file.extension) {
          throw problems.validation([
            {
              path: 'body.file',
              message:
                seen === undefined
                  ? `is not a .${file.extension} file: its bytes are of no type the service recognises`
                  : `is not a .${file.extension} file: its bytes are those of a .${seen} file`,
            },
          ])
        }
      }

      try {
        return await db.transaction(async (tx) => {
          const now = new Date()
          // The collection of the document is read under a share lock, held until this transaction ends (architecture.md, section 9.2).
          // An archive under way is waited for, and then seen; an archive that follows waits for this write, and finds the document in the collection it closes.
          const collection = await findCollection(tx, address.kind, address.slug, {
            lock: 'for share',
          })
          const own = collectionOf(input.path)
          const stateOf = async (named: string): Promise<CollectionState> => {
            // Of the document's own collection nothing more is asked: it was read under the lock, and nothing can archive it until the transaction ends.
            if (named === own) {
              if (collection === undefined) return 'missing'
              return collection.archivedAt === null ? 'active' : 'archived'
            }
            const other = collectionAddressIn(named)
            if (other === undefined) return 'missing'
            const record = await findCollection(tx, other.kind, other.slug)
            if (record === undefined) return 'missing'
            return record.archivedAt === null ? 'active' : 'archived'
          }
          // A path that is taken is answered before the header is read and before a blob is written. The unique index decides in the end, whoever else writes in between.
          const taken = await findLiveDocument(tx, { path: input.path })
          if (taken !== undefined) throw pathTaken(input.path)

          const context: HeaderContext = {
            actor: by.name,
            path: input.path,
            now,
            newId: newId,
            // Only a person can approve, so only a person's write brings an approval (FR-U7). The module leaves it out when the header does not say approved.
            ...(by.kind === 'human' ? { approval: { by: by.name, at: now } } : {}),
            ...(collection?.defaultClassification === null ||
            collection?.defaultClassification === undefined
              ? {}
              : { collectionClassification: collection.defaultClassification }),
            references: {
              collection: stateOf,
              document: (reference) => {
                const asked = askedOf(reference)
                // A reference that is only a fragment names the document being written.
                return asked === undefined ? true : liveDocumentExists(tx, asked)
              },
            },
          }
          const result =
            file.kind === 'markdown'
              ? await processMarkdownHeader(input.content, context)
              : await processObjectHeader(input.header, context)
          if (!result.ok) throw problems.headerValidation(result.issues)
          const header = result.header
          const content = file.kind === 'markdown' ? result.content : input.content
          if (content === undefined) {
            throw new Error('The header module gave no file for a Markdown document')
          }
          // An id is never given to two documents, so one that is chosen may be one no document has.
          if ((await findDocument(tx, { id: header.id })) !== undefined) throw idTaken(header.id)
          const sha256 = sha256Hex(content)
          if (content.byteLength > documentBytes) throw tooLarge(content.byteLength)

          // The blob first, then the rows in this one transaction (D-06): a crash in between leaves a blob that nothing references, which garbage collection removes.
          if (collection === undefined) {
            // The module refuses a header whose collection does not exist, so a header that passed is in a collection that is there.
            throw new Error(
              'The header module accepted a header in a collection that does not exist',
            )
          }
          await blobs.putIfAbsent(blobKey(sha256), content, { sha256 })
          const record = await insertDocument(tx, {
            id: header.id,
            collectionId: collection.id,
            path: input.path,
            ...facetsOf(header),
            header,
            mediaType: file.mediaType,
            currentRevision: header.revision,
            currentSha256: sha256,
            currentSizeBytes: content.byteLength,
            createdAt: now,
            updatedAt: now,
          })
          await insertDocumentVersion(tx, {
            documentId: header.id,
            revision: header.revision,
            sha256,
            sizeBytes: content.byteLength,
            header,
            author: by.name,
            authorClientId: by.kind === 'service' ? by.clientId : null,
            createdAt: now,
          })
          // The indexing job is committed with the version (architecture.md, section 6.1): a version is acknowledged only with its job.
          await enqueue(tx, {
            type: 'index',
            payload: { document_id: header.id, revision: header.revision },
          })
          await recordAuditEvent(tx, {
            ...auditEventFrom(by, requestId, 'document.created', {
              document: {
                id: header.id,
                path: input.path,
                collection: own,
                type: header.type,
                title: header.title,
                status: header.status,
              },
              authors: header.authors,
              media_type: file.mediaType,
              size_bytes: content.byteLength,
              sha256,
              ...(header.approved_by === undefined || header.approved_at === undefined
                ? {}
                : { approved_by: header.approved_by, approved_at: header.approved_at }),
            }),
            documentId: header.id,
            revision: header.revision,
          })
          return { document: toView(record, []), warnings: result.warnings }
        })
      } catch (error) {
        if (isUniqueViolation(error)) {
          // Another writer took the path, or the id, between the reading and the writing.
          throw problems.conflict(
            `Another document took the path ${input.path}, or the id, while this one was being created. Read the collection, or choose another`,
          )
        }
        throw error
      }
    },

    async get(id) {
      const record = await findLiveDocument(db, { id })
      return record === undefined ? undefined : viewOf(record)
    },

    async content(id) {
      const record = await findLiveDocument(db, { id })
      if (record === undefined) return undefined
      const blob = await blobs.get(blobKey(record.currentSha256))
      if (blob === undefined) {
        // No acknowledged version is lost (NFR-4), so this is a fault of the stores, and it is logged as one.
        logger.error(
          { documentId: id, revision: record.currentRevision, sha256: record.currentSha256 },
          'the file of a document is not in the object store',
        )
        throw new Error(
          `The file of revision ${record.currentRevision} of document ${id} is not in the object store`,
        )
      }
      return { view: await viewOf(record), body: blob.body }
    },

    async resolve(reference) {
      // A path names the document that has it before the one that had it.
      const target = referenceIn(reference)
      const record =
        'id' in target
          ? await findLiveDocument(db, target)
          : target.path === ''
            ? undefined
            : ((await findLiveDocument(db, { path: target.path })) ??
              (await findDocumentByAlias(db, target.path)))
      if (record === undefined) return undefined
      const resolved_by = 'id' in target ? 'id' : record.path === target.path ? 'path' : 'alias'
      return { document: await viewOf(record), resolved_by }
    },
  }
}

function pathTaken(path: string) {
  return problems.conflict(
    `A document that is not deleted has this path already: ${path}. Choose another path`,
  )
}

function idTaken(id: string) {
  return problems.conflict(
    `A document has the id ${id} already. Leave the id out of the header, and the service gives the document one`,
  )
}
