import { fileTypeFromBuffer } from 'file-type'
import type { Logger } from 'pino'
import type { AuditAction } from '../../domain/audit'
import type { Principal } from '../../domain/auth/principal'
import { cursorOf, valueInCursor } from '../../domain/cursor'
import {
  collectionOf,
  DEFAULT_PAGE_SIZE,
  type DocumentChanges,
  type DocumentContent,
  type DocumentFile,
  type DocumentView,
  etagOf,
  faultsOfOtherFile,
  fileOf,
  ifMatchSatisfied,
  MAX_REVISION,
  mergePatch,
  type NewDocument,
  type Replacement,
  type ResolvedDocument,
  type Restoration,
  type Reversion,
  referenceIn,
  type VersionList,
  type VersionView,
  type WrittenDocument,
} from '../../domain/documents'
import { newId } from '../../domain/ids'
import {
  type ContentLinksMode,
  type DocumentLinksView,
  resolvedAssetUrl,
  resolvedDocumentUrl,
} from '../../domain/links'
import {
  cursorAfter,
  type FolderList,
  folderIn,
  type ListDocumentsQuery,
  type ListedDocument,
  type ListedDocuments,
  type ListFoldersQuery,
  type ListingSort,
  listingFilterIn,
  NOT_A_CURSOR,
  positionIn,
  type SortableDocument,
  sortIn,
} from '../../domain/listing'
import { type Problem, problems } from '../../domain/problems'
import {
  type CollectionState,
  type EffectiveHeader,
  type HeaderContext,
  type HeaderIssue,
  type Position,
  processMarkdownHeader,
  processObjectHeader,
  readFile,
  type StoredHeader,
  sameAuthoredHeader,
  sameJson,
  withHeaderFields,
  withoutServiceFields,
} from '../../markdown/header'
import { HEADER_PATH } from '../../markdown/header/issue'
import { collectionAddressIn, type Status, serviceFields } from '../../markdown/header/schema'
import { rewriteLinks } from '../../markdown/rewrite'
import { blobKey, sha256Hex } from '../../storage/blob/keys'
import type { S3BlobStore } from '../../storage/blob/s3'
import { type AuditEventInput, auditEventFrom, recordAuditEvent } from '../../storage/db/audit'
import { type CollectionRecord, findCollection } from '../../storage/db/collections'
import { listLiveLinks } from '../../storage/db/derived'
import {
  addDocumentAlias,
  type DocumentRecord,
  type DocumentVersionRecord,
  deleteDocument,
  findDocument,
  findDocumentByAlias,
  findLiveDocument,
  findVersion,
  forgetDocumentAlias,
  insertDocument,
  insertDocumentVersion,
  listDocumentAliases,
  listVersions,
  liveDocumentExists,
  moveDocument,
  restoreDocument,
  updateDocument,
} from '../../storage/db/documents'
import { isUniqueViolation } from '../../storage/db/errors'
import type { Database, Executor } from '../../storage/db/index'
import { enqueue } from '../../storage/db/jobs'
import {
  aliasesOf,
  collectionIdsIn,
  countDocuments,
  type ListingWhere,
  listDocuments,
  listFolders,
} from '../../storage/db/listing'
import type { AuditDetail } from '../../storage/db/schema'

export interface DocumentService {
  /**
   * Creates a document (FR-D1, FR-D7): its file, its first version and its
   * indexing job in one transaction, with an audit event. The path of a
   * document that is not deleted cannot be taken twice.
   */
  create(input: NewDocument, by: Principal, requestId: string): Promise<WrittenDocument>
  /** The document with the id, when it exists and is not deleted. */
  get(id: string): Promise<DocumentView | undefined>
  /** The document, and the stored bytes of its current revision, or with resolved links rewritten (FR-D2, FR-K1). */
  content(
    id: string,
    options?: { readonly links?: ContentLinksMode },
  ): Promise<DocumentContent | undefined>
  /** Outgoing links of the document's current revision, with live target resolution (FR-K1, FR-K2). */
  links(id: string): Promise<DocumentLinksView | undefined>
  /** The document a reference names: its id, its path, or a former path (FR-D8). */
  resolve(reference: string): Promise<ResolvedDocument | undefined>
  /**
   * One page of the listing (FR-L1, L3, L4, FR-L6): the documents that meet
   * the filters, in the order asked for, from where the cursor says. The page,
   * the former paths of its documents and the count are one reading of the
   * store. A cursor that is none of this service, or one made for another
   * order, is a 400.
   */
  list(query: ListDocumentsQuery): Promise<ListedDocuments>
  /** The folders directly under a collection, or under one of its folders, each with the number of documents under it that meet the filters (FR-L7). */
  folders(query: ListFoldersQuery): Promise<FolderList>
  /**
   * Replaces the file of a document, which makes a new version unless nothing
   * its author wrote differs from the current one (FR-D3, FR-V4).
   * `ifMatch` is the `If-Match` of the request (FR-X3).
   */
  replace(
    id: string,
    replacement: Replacement,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<WrittenDocument>
  /**
   * Changes fields of the header without the file being sent again (FR-D4),
   * and moves or renames the document when `changes.path` is given (FR-D5): a
   * move inside its collection makes no version, and a move to another
   * collection makes one, since the collection of the header follows the path.
   * A change that changes nothing writes nothing.
   */
  patch(
    id: string,
    changes: DocumentChanges,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<WrittenDocument>
  /**
   * Deletes a document (FR-D6): a soft delete. The document is not found from
   * then on, and keeps its row, its file, its versions and its former paths,
   * so that it can be restored. A document deleted already is answered as one
   * that is, and nothing is written.
   */
  delete(id: string, by: Principal, requestId: string, ifMatch?: string): Promise<Deletion>
  /**
   * Brings a deleted document back where it was, or at `path` when its own is
   * taken (FR-D6). A document that is not deleted is answered as it is.
   */
  restore(
    id: string,
    restoration: Restoration,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<{ document: DocumentView }>
  /** The versions of a document, the newest first, one page of them (FR-V2). */
  versions(id: string, page?: { limit?: number; cursor?: string }): Promise<VersionList | undefined>
  /** One version of a document, with its header (FR-V2). */
  version(id: string, revision: number): Promise<VersionFound<VersionView>>
  /** One version of a document, the path of the document, and the stored bytes of its file (FR-V2). */
  versionContent(
    id: string,
    revision: number,
  ): Promise<VersionFound<{ version: VersionView; path: string; body: ReadableStream<Uint8Array> }>>
  /** Writes an older version again as a new one (FR-V3). */
  revert(
    id: string,
    reversion: Reversion,
    by: Principal,
    requestId: string,
    ifMatch?: string,
  ): Promise<WrittenDocument>
}

/** What a read of one version found: the version, or what is missing for it to exist. */
export type VersionFound<T> = { readonly value: T } | { readonly missing: 'document' | 'version' }

/** What a deletion found: the document was live, or it was deleted already. */
export type Deletion = 'deleted' | 'already-deleted'

export interface DocumentDependencies {
  database: Database
  blobs: Pick<S3BlobStore, 'putIfAbsent' | 'get'>
  /** The most the file of a document may be, in bytes. */
  documentBytes: number
  /**
   * How long a deleted document can be restored, in days. After that a
   * restoring is refused, until the purge removes the document (R2.10).
   */
  retentionDeletedDays: number
  /** Public base URL used to build absolute API URLs for resolved links (`PUBLIC_BASE_URL`). */
  publicBaseUrl: string
  logger: Logger
}

/** A day, in milliseconds: the retention of a deleted document is counted in days. */
const DAY_MS = 24 * 60 * 60 * 1000

/** How a page of the listing reads the store: one snapshot for the page, for the former paths of its documents and for the count, so that a write landing in between is in none of them or in all. */
const ONE_READING = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const

/** The file types whose file is not text, so that its bytes say what it is. */
const KNOWN_BY_BYTES: ReadonlySet<string> = new Set(['pdf', 'docx', 'pptx', 'xlsx'])

/**
 * A write by a service client that would approve the document. It leaves the
 * transaction of the write, so that the write leaves nothing behind; the
 * refusal is then written to the audit trail, and the problem is the answer.
 */
class ApprovalRefused extends Error {
  constructor(
    readonly event: AuditEventInput,
    readonly problem: Problem,
  ) {
    super('A service client tried to approve a document')
  }
}

/**
 * The document as the API shows it. Its former paths are read from the table
 * (`documentAliases`) in both places the answer holds them: in `aliases`, and
 * in the effective header, whose `aliases` the document's own writes refresh.
 * A path that another document took meanwhile, or one the document takes
 * again as it is restored, leaves the table without a write of the document
 * that had it, so the copy in `header` could name a path that was no longer
 * its former path, or that was its path (found in the review of R1.6).
 */
export function toDocumentView(record: DocumentRecord, aliases: readonly string[]): DocumentView {
  const formerPaths = [...aliases]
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
    aliases: formerPaths,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    header: { ...record.header, aliases: formerPaths },
  }
}

const toView = toDocumentView

/** A document as a list shows it: the document, and when it was deleted. */
function toListed(record: DocumentRecord, aliases: readonly string[]): ListedDocument {
  return { ...toView(record, aliases), deleted_at: record.deletedAt?.toISOString() ?? null }
}

/**
 * What the order of a listing reads in a document, from the columns the store
 * compared it by. They are copied from the header on every write, so a cursor
 * names the value the store holds and not one read from the JSON.
 */
function sortableOf(record: DocumentRecord): SortableDocument {
  return {
    path: record.path,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    header: {
      title: record.title,
      type: record.type,
      status: record.status,
      stage: record.stage ?? null,
      milestone: record.milestone ?? null,
    },
  }
}

/** A folder before another by the bytes of its name, as the store compares paths. */
function byName(left: { name: string }, right: { name: string }): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

function toVersionView(record: DocumentVersionRecord): VersionView {
  return {
    revision: record.revision,
    author: record.author,
    author_client_id: record.authorClientId,
    created_at: record.createdAt.toISOString(),
    change_note: record.changeNote,
    sha256: record.sha256,
    size_bytes: record.sizeBytes,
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
    milestone: header.milestone ?? null,
    owners: [...header.owners],
    tags: [...header.tags],
    labels: { ...header.labels },
    classification: header.classification,
    language: header.language,
    approvedBy: header.approved_by ?? null,
    approvedAt: header.approved_at === undefined ? null : new Date(header.approved_at),
  }
}

/**
 * What the audit event of a write says about the header: the fields that
 * changed, a change of status on its own, since that is what an auditor looks
 * for (FR-U4), and an approval made in the write.
 */
function changesBetween(before: EffectiveHeader, after: EffectiveHeader): AuditDetail {
  const old = before as unknown as Record<string, unknown>
  const new_ = after as unknown as Record<string, unknown>
  const owned = serviceFields as readonly string[]
  const fields = [...new Set([...Object.keys(old), ...Object.keys(new_)])]
    .filter((key) => !owned.includes(key) && !sameJson(old[key], new_[key]))
    .sort()
  return {
    ...(fields.length === 0 ? {} : { fields }),
    ...(before.status === after.status
      ? {}
      : { status: { from: before.status, to: after.status } }),
    // An approval made in the write, named as the event of a creation names it.
    ...(after.approved_by === undefined ||
    after.approved_at === undefined ||
    (before.approved_by === after.approved_by && before.approved_at === after.approved_at)
      ? {}
      : { approved_by: after.approved_by, approved_at: after.approved_at }),
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < right.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** A write on a document that exists, once its row is read and locked: what the rest of the write needs. */
interface Writing {
  readonly tx: Executor
  readonly now: Date
  readonly by: Principal
  readonly requestId: string
  /** The document as it is before the write. */
  readonly current: DocumentRecord
  readonly file: DocumentFile
  /** The collection of the document. */
  readonly collection: CollectionRecord | undefined
  /** The file of the current version. */
  readonly storedBytes: Uint8Array
}

/** A version ready to be stored: its effective header, its file, and the warnings of its header. */
interface NewVersion {
  readonly header: EffectiveHeader
  readonly content: Uint8Array
  readonly warnings: readonly HeaderIssue[]
}

/** A file prepared for a new version, or the answer that it changes nothing. */
type PreparedFile =
  | { readonly unchanged: true; readonly warnings: readonly HeaderIssue[] }
  | (NewVersion & { readonly unchanged: false })

/**
 * Documents (FR-D1 to D8, FR-V1 to V4, FR-X3). The write path does little
 * work on purpose (architecture.md, section 6.1): the header is validated and
 * stamped, the file is checksummed, and the rest is left to the indexer.
 */
export function createDocumentService(deps: DocumentDependencies): DocumentService {
  const db = deps.database.db
  const { blobs, documentBytes, retentionDeletedDays, publicBaseUrl, logger } = deps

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

  /**
   * The type of a file that is not text is read from its bytes and never from
   * what the client says (architecture.md, section 10): the bytes must be of
   * the type the path names, at the creation and at every write after it.
   */
  const refusingFileType = async (file: DocumentFile, content: Uint8Array): Promise<void> => {
    if (!KNOWN_BY_BYTES.has(file.extension)) return
    const seen = await typeInBytes(content)
    if (seen === file.extension) return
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

  /** The document as the API shows it, with its former paths. */
  const viewOf = async (tx: Executor, record: DocumentRecord): Promise<DocumentView> =>
    toView(record, await listDocumentAliases(tx, record.id))

  /** The bytes the object store holds under a checksum. No acknowledged version is lost (NFR-4), so a file that is not there is a fault of the stores, and it is logged as one. */
  const bytesOf = async (documentId: string, sha256: string): Promise<Uint8Array> => {
    const blob = await blobs.get(blobKey(sha256))
    if (blob === undefined) throw missingFile(documentId, sha256)
    return new Uint8Array(await new Response(blob.body).arrayBuffer())
  }

  const missingFile = (documentId: string, sha256: string) => {
    logger.error(
      { documentId, sha256 },
      'the file of a version of a document is not in the object store',
    )
    return new Error(
      `The file stored under ${sha256} of document ${documentId} is not in the object store`,
    )
  }

  /**
   * What is written again when an older version is: its file without the
   * lines of the fields the service stamps, and, for a document whose file
   * holds no header, its header without the fields the service owns. They are
   * set anew by the write, as the document is now and not as it was then.
   */
  const sentAgain = async (
    write: Writing,
    old: DocumentVersionRecord,
  ): Promise<{ content: Uint8Array; header?: unknown }> => {
    // The version the document is at has nothing to be written again. The stored file is sent as it is, the lines the service stamps included, which the module checks as always: a header in braces could not have them taken out, and the write changes nothing all the same.
    if (old.revision === write.current.currentRevision && write.file.kind === 'markdown') {
      return { content: write.storedBytes }
    }
    const file = await bytesOf(old.documentId, old.sha256)
    if (write.file.kind === 'markdown') {
      const read = readFile(file)
      if (read === undefined) {
        throw new Error(
          `The stored file of version ${old.revision} of the document ${old.documentId} cannot be read`,
        )
      }
      if (read.authored === undefined) {
        // The fields the service stamps cannot be left out of a header in braces, and cannot be set anew in it either: the module cannot add a line there.
        throw problems.headerValidation([
          {
            path: HEADER_PATH,
            message: `is written as one collection in braces, { … }, so the fields the service stamps cannot be taken out of it and set anew. To make the document as it was at version ${old.revision}, read that version, and send its file with PUT /v1/documents/${write.current.id}/content, with the fields the service owns as the document holds them now`,
          },
        ])
      }
      // The collection of the header follows the path of the document, as the fields the service owns belong to the document and not to a version: the file of an older version names the collection the document was in then. Where the file writes it, its line is the collection the document is in now.
      return { content: withCollectionOf(write, read.authored, read.authoredHeader) }
    }
    const header: Record<string, unknown> = {
      ...old.header,
      collection: collectionOf(write.current.path),
    }
    for (const field of serviceFields) delete header[field]
    return { content: file, header }
  }

  /**
   * The file of an older version with the collection of its header as the
   * document's is now. A file that leaves the collection out takes it from
   * the path and is left as it is; one that writes it has its line rewritten
   * where it stands, as a change of the header rewrites one.
   */
  const withCollectionOf = (
    write: Writing,
    file: Uint8Array,
    header: Record<string, unknown> | undefined,
  ): Uint8Array => {
    const collection = collectionOf(write.current.path)
    // A file whose header is not a block of fields is left to the module, which refuses it and says where.
    if (header === undefined) return file
    if (!Object.hasOwn(header, 'collection') || header.collection === collection) return file
    const written = withHeaderFields(file, new Map([['collection', collection]]))
    if ('problem' in written) throw refusedWriting(written.problem, write.current.id)
    return written.bytes
  }

  /** A file whose header cannot take a change of its fields in place. The answer asks for the whole file (D-05). */
  const refusedWriting = (problem: 'unreadable' | 'flow' | 'anchor', id: string): Problem => {
    if (problem === 'unreadable') {
      throw new Error(`The stored file of the Markdown document ${id} cannot be read`)
    }
    return problems.headerValidation([
      {
        path: HEADER_PATH,
        message:
          problem === 'anchor'
            ? 'uses a YAML anchor that a field to change defines, and another field stands for it. That field cannot be changed on its own. Send the whole file with PUT /v1/documents/{id}/content'
            : 'is written as one collection in braces, { … }, or not as plain `key: value` lines, so a field of it cannot be changed on its own. Send the whole file with PUT /v1/documents/{id}/content',
      },
    ])
  }

  /**
   * Runs a write. A service client that tried to approve the document is
   * answered with a 403, and the attempt is written to the audit trail once
   * the write has left nothing behind (FR-U7).
   */
  const audited = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof ApprovalRefused)) throw error
      await recordAuditEvent(db, error.event)
      throw error.problem
    }
  }

  /**
   * A service client cannot set the status of a document to approved
   * (FR-U7). The status is read before the header module runs, which would
   * refuse it in its own words, and the answer is a 403. A document that is
   * approved stays approved whatever writes it: that is not an approval.
   */
  const refuseApprovalBy = (
    by: Principal,
    requestId: string,
    about: {
      status: unknown
      /** The status of the document as it is stored. Absent for a document being created. */
      stored: Status | undefined
      kind: 'create' | 'content' | 'header' | 'revert'
      path: string
      document?: { id: string; path: string }
      at?: Position
    },
  ): void => {
    if (by.kind !== 'service' || about.status !== 'approved' || about.stored === 'approved') return
    throw new ApprovalRefused(
      {
        ...auditEventFrom(by, requestId, 'document.approval_refused', {
          kind: about.kind,
          path: about.path,
          ...(about.document === undefined ? {} : { document: about.document }),
        }),
        ...(about.document === undefined ? {} : { documentId: about.document.id }),
      },
      problems.approvalRefused({
        path: 'status',
        message:
          'is set to approved, which only a person can do. A service client cannot approve a document',
        ...(about.at ?? {}),
      }),
    )
  }

  /**
   * What the header module is told about the document a write changes, from
   * its row. `aliases` are the former paths the document has after the write,
   * which a move changes before the module runs.
   */
  const storedOf = async (
    tx: Executor,
    current: DocumentRecord,
    aliases?: readonly string[],
  ): Promise<StoredHeader> => ({
    id: current.id,
    created: current.header.created,
    updated: current.header.updated,
    revision: current.currentRevision,
    status: current.header.status,
    ...(current.header.approved_by === undefined ? {} : { approvedBy: current.header.approved_by }),
    ...(current.header.approved_at === undefined ? {} : { approvedAt: current.header.approved_at }),
    authors: current.header.authors,
    aliases: aliases ?? (await listDocumentAliases(tx, current.id)),
  })

  /** What a document reference is asked of the store as: its id, or its absolute path, with any `#fragment` left out. A reference that is only a fragment names the document being written. */
  const askedOf = (reference: string) => {
    const target = referenceIn(reference)
    return 'path' in target && target.path === '' ? undefined : target
  }

  /**
   * What the header module is told about the writer and the stores, for one
   * write. The index is asked once for each collection and once for each
   * document the header names, however many times the module runs.
   */
  const contextOf = (
    write: {
      tx: Executor
      now: Date
      by: Principal
      path: string
      collection: CollectionRecord | undefined
    },
    stored: StoredHeader | undefined,
    /**
     * That the row of the document's own collection is read under a lock,
     * held until the write ends: nothing more is then asked of that collection
     * (architecture.md, section 9.2).
     */
    ownLocked = false,
  ): HeaderContext => {
    const states = new Map<string, CollectionState>()
    const documents = new Map<string, boolean>()
    const stateOf = async (named: string): Promise<CollectionState> => {
      const known = states.get(named)
      if (known !== undefined) return known
      const other = collectionAddressIn(named)
      if (other === undefined) return 'missing'
      const found = await findCollection(write.tx, other.kind, other.slug)
      const state: CollectionState =
        found === undefined ? 'missing' : found.archivedAt === null ? 'active' : 'archived'
      states.set(named, state)
      return state
    }
    if (ownLocked) {
      states.set(
        collectionOf(write.path),
        write.collection === undefined
          ? 'missing'
          : write.collection.archivedAt === null
            ? 'active'
            : 'archived',
      )
    }
    return {
      actor: write.by.name,
      path: write.path,
      now: write.now,
      newId: newId,
      // Only a person can approve, so only a person's write brings an approval (FR-U7). The module leaves it out when the header does not say approved.
      ...(write.by.kind === 'human' ? { approval: { by: write.by.name, at: write.now } } : {}),
      ...(write.collection?.defaultClassification == null
        ? {}
        : { collectionClassification: write.collection.defaultClassification }),
      ...(stored === undefined ? {} : { stored }),
      references: {
        collection: stateOf,
        document: async (reference) => {
          const asked = askedOf(reference)
          // A reference that is only a fragment names the document being written.
          if (asked === undefined) return true
          const key = JSON.stringify(asked)
          const known = documents.get(key)
          if (known !== undefined) return known
          const exists = await liveDocumentExists(write.tx, asked)
          documents.set(key, exists)
          return exists
        },
      },
    }
  }

  /**
   * The context of a write on a document that exists: at the place the
   * document is, or at the place a move takes it to. There the collection is
   * the one of the new path, read under a lock that is held until the write
   * ends (`locked`), so the module is not asked for it again.
   */
  const contextOfWrite = (
    write: Writing,
    stored: StoredHeader | undefined,
    where: {
      path: string
      collection: CollectionRecord | undefined
      locked?: boolean
    } = { path: write.current.path, collection: write.collection },
  ): HeaderContext =>
    contextOf(
      {
        tx: write.tx,
        now: write.now,
        by: write.by,
        path: where.path,
        collection: where.collection,
      },
      stored,
      where.locked === true,
    )

  /**
   * Whether the revision a write expects is the one it finds (FR-X3). A write
   * without an `If-Match` expects any revision.
   */
  const expectRevision = (current: DocumentRecord, ifMatch: string | undefined): void => {
    const etag = etagOf({ id: current.id, revision: current.currentRevision })
    if (!ifMatchSatisfied(ifMatch, etag)) {
      throw problems.preconditionFailed(
        `If-Match does not hold the ETag of the current revision. The document is at revision ${current.currentRevision}, whose ETag is ${etag}. Read it again, and send that ETag`,
      )
    }
  }

  /**
   * Gives a document that is not deleted a path (architecture.md, section
   * 9.2). A path is the former path of one document and of none while another
   * has it: the path stops being a former path of whoever had it. When the
   * write moves the document, the path it leaves becomes one of its own.
   *
   * Answers the other document that had the path as a former path, for the
   * audit trail of the write.
   */
  const givePath = async (
    tx: Executor,
    documentId: string,
    path: string,
    formerPath: string | undefined,
    at: Date,
  ): Promise<string | undefined> => {
    const hadIt = (await forgetDocumentAlias(tx, path)).filter((other) => other !== documentId)
    if (formerPath !== undefined) {
      await addDocumentAlias(tx, { alias: formerPath, documentId, createdAt: at })
    }
    return hadIt[0]
  }

  /** What an audit event says of a path that was a former path of another document: that document no longer resolves by it. */
  const takenFrom = (other: string | undefined): AuditDetail =>
    other === undefined ? {} : { took_former_path_of: other }

  /**
   * Reads the document a write changes, under a lock held until the
   * transaction ends, so that writes of one document are one after the other
   * and each checks the revision it expects against the one it finds.
   */
  const begin = async (
    tx: Executor,
    id: string,
    ifMatch: string | undefined,
    by: Principal,
    requestId: string,
  ): Promise<Writing> => {
    const current = await findLiveDocument(tx, { id }, { lock: 'for update' })
    if (current === undefined) throw problems.notFound('document')
    expectRevision(current, ifMatch)
    const file = fileOf(current.path)
    if (file === undefined) {
      throw new Error(
        `The document ${id} is stored at a path that names no file type: ${current.path}`,
      )
    }
    const address = collectionAddressIn(collectionOf(current.path))
    const collection =
      address === undefined ? undefined : await findCollection(tx, address.kind, address.slug)
    return {
      tx,
      now: new Date(),
      by,
      requestId,
      current,
      file,
      collection,
      storedBytes: await bytesOf(id, current.currentSha256),
    }
  }

  /**
   * Stores a new version: the file, then the rows, in the transaction of the
   * write (D-06). A crash in between leaves a blob that nothing references,
   * which garbage collection removes. A version that moves the document to
   * another collection (`move`) writes where it goes, and its path becomes a
   * former path of it.
   */
  const storeVersion = async (
    write: Writing,
    version: {
      header: EffectiveHeader
      content: Uint8Array
      warnings: readonly HeaderIssue[]
      changeNote?: string
      // One of the actions the audit log records: the type keeps a new one to the list.
      event: { action: AuditAction; detail: AuditDetail }
    },
    move?: { path: string; collectionId: string },
  ): Promise<WrittenDocument> => {
    const { current, tx, now, by, requestId } = write
    const { content, header } = version
    if (content.byteLength > documentBytes) throw tooLarge(content.byteLength)
    const sha256 = sha256Hex(content)
    await blobs.putIfAbsent(blobKey(sha256), content, { sha256 })
    const took =
      move === undefined ? undefined : await givePath(tx, current.id, move.path, current.path, now)
    const record = await updateDocument(tx, current.id, {
      ...facetsOf(header),
      header,
      currentRevision: header.revision,
      currentSha256: sha256,
      currentSizeBytes: content.byteLength,
      updatedAt: now,
      // A document that is not deleted cannot have the path already (checked before, and decided by the unique index when two writers race).
      ...(move === undefined ? {} : { path: move.path, collectionId: move.collectionId }),
    })
    await insertDocumentVersion(tx, {
      documentId: current.id,
      revision: header.revision,
      sha256,
      sizeBytes: content.byteLength,
      header,
      author: by.name,
      authorClientId: by.kind === 'service' ? by.clientId : null,
      createdAt: now,
      changeNote: version.changeNote,
    })
    // The indexing job is committed with the version (architecture.md, section 6.1): a version is acknowledged only with its job.
    await enqueue(tx, {
      type: 'index',
      payload: { document_id: current.id, revision: header.revision },
    })
    await recordAuditEvent(tx, {
      ...auditEventFrom(by, requestId, version.event.action, {
        ...version.event.detail,
        ...takenFrom(took),
      }),
      documentId: current.id,
      revision: header.revision,
    })
    return { document: await viewOf(tx, record), warnings: version.warnings }
  }

  /**
   * Moves a document inside its collection, which makes no version: nothing
   * an author wrote changes, and the file is the same (FR-D5). The row takes
   * its path and its former paths, the document waits for the indexer again,
   * since a link written relative to it resolves from its new folder, and the
   * audit trail says where it went. The time of its last change stays.
   */
  const movedWithoutVersion = async (
    write: Writing,
    move: {
      path: string
      /** The former paths of the document after the move. */
      aliases: string[]
      warnings: readonly HeaderIssue[]
    },
  ): Promise<WrittenDocument> => {
    const { current, tx, now, by, requestId } = write
    const took = await givePath(tx, current.id, move.path, current.path, now)
    const record = await moveDocument(tx, current.id, {
      path: move.path,
      // The collection is the one the document is in: nothing else is asked of it.
      collectionId: current.collectionId,
      // Nothing is derived again: the header is the one the document had, with its former paths as they are now.
      header: { ...current.header, aliases: move.aliases },
    })
    await enqueue(tx, {
      type: 'index',
      payload: { document_id: current.id, revision: current.currentRevision },
    })
    await recordAuditEvent(tx, {
      ...auditEventFrom(by, requestId, 'document.moved', {
        kind: 'move',
        from_path: current.path,
        path: move.path,
        from_revision: current.currentRevision,
        revision: current.currentRevision,
        ...takenFrom(took),
      }),
      documentId: current.id,
      revision: current.currentRevision,
    })
    return { document: toView(record, move.aliases), warnings: move.warnings }
  }

  /**
   * The file of a new version, from what was sent, for a document that
   * exists. Nothing an author wrote differs from the current version when the
   * files are the same, or when they differ only in the lines of the fields
   * the service stamps, which the sent file leaves out (FR-V4). A sent file
   * that carries those lines is checked for them as always. The module runs
   * on every file, so that a write that changes nothing is refused where any
   * write would be, and answers with the warnings of its header.
   */
  const prepareFile = async (
    write: Writing,
    stored: StoredHeader,
    sent: { content: Uint8Array; header?: unknown },
    kind: 'content' | 'revert',
  ): Promise<PreparedFile> => {
    const { current, file } = write
    const inFile = file.kind === 'markdown' ? readFile(sent.content) : undefined
    refuseApprovalBy(write.by, write.requestId, {
      status: inFile === undefined ? record(sent.header)?.status : inFile.status,
      ...(inFile?.statusAt === undefined ? {} : { at: inFile.statusAt }),
      stored: stored.status,
      kind,
      path: current.path,
      document: { id: current.id, path: current.path },
    })
    if (sent.content.byteLength > documentBytes) throw tooLarge(sent.content.byteLength)
    await refusingFileType(file, sent.content)
    const context = contextOfWrite(write, stored)
    if (file.kind === 'markdown') {
      // The service could not read the header as the file writes it. The module reads the same file under its rules, and says where the file is wrong (FR-H2); found in the review of R1.5, where the file was answered as a header sent empty.
      if (inFile === undefined) {
        const refused = await processMarkdownHeader(sent.content, context)
        if (refused.ok) {
          throw new Error(
            `The header module accepted a file of the document ${current.id} whose header the service could not read`,
          )
        }
        throw problems.headerValidation(refused.issues)
      }
      const storedFile = readFile(write.storedBytes)
      // The same bytes, or the same file without the lines of the fields the service stamps. A header in braces has no such lines of its own: there only the bytes say, since the line of those fields holds other fields too.
      const same =
        storedFile !== undefined &&
        (sha256Hex(sent.content) === current.currentSha256 ||
          (inFile.authored !== undefined &&
            storedFile.authored !== undefined &&
            bytesEqual(inFile.authored, storedFile.authored)))
      const result = await processMarkdownHeader(sent.content, context)
      if (!result.ok) throw problems.headerValidation(result.issues)
      // The module has checked the service fields the file carries. Nothing else differs.
      if (same) return { unchanged: true, warnings: result.warnings }
      return {
        unchanged: false,
        header: result.header,
        content: result.content,
        warnings: result.warnings,
      }
    }
    const result = await processObjectHeader(sent.header, context)
    if (!result.ok) throw problems.headerValidation(result.issues)
    if (
      sha256Hex(sent.content) === current.currentSha256 &&
      sameAuthoredHeader(result.header, current.header)
    ) {
      return { unchanged: true, warnings: result.warnings }
    }
    return {
      unchanged: false,
      header: result.header,
      content: sent.content,
      warnings: result.warnings,
    }
  }

  /** The answer of a write that changes nothing: the document as it is. */
  const unchangedAnswer = async (
    write: Writing,
    warnings: readonly HeaderIssue[],
  ): Promise<WrittenDocument> => ({
    document: await viewOf(write.tx, write.current),
    warnings,
  })

  /** What the audit event of a version says: what the write was, the version it made, and what changed in the header. */
  const versionDetail = (
    write: Writing,
    version: NewVersion,
    changeNote: string | undefined,
    what: AuditDetail,
  ): AuditDetail => {
    const { header, content } = version
    return {
      ...what,
      from_revision: write.current.currentRevision,
      revision: header.revision,
      ...(changeNote === undefined ? {} : { change_note: changeNote }),
      // FR-U3: the authors the header declares, beside the account or the client that acted, which is the actor of the event.
      authors: header.authors,
      size_bytes: content.byteLength,
      sha256: sha256Hex(content),
      ...changesBetween(write.current.header, header),
    }
  }

  return {
    async create(input, by, requestId) {
      // The route has refused a path and a file type that break the rules of the domain; these read them again only to know them.
      const file = fileOf(input.path)
      const address = collectionAddressIn(collectionOf(input.path))
      if (file === undefined || address === undefined) {
        throw new Error(`Creating a document at a path the route did not check: ${input.path}`)
      }
      return audited(async () => {
        // Whether the header says approved is read before anything else (FR-U7): a service client that would approve a document is refused whatever else is wrong with the write.
        const sentFile = file.kind === 'markdown' ? readFile(input.content) : undefined
        refuseApprovalBy(by, requestId, {
          status: sentFile === undefined ? record(input.header)?.status : sentFile.status,
          ...(sentFile?.statusAt === undefined ? {} : { at: sentFile.statusAt }),
          stored: undefined,
          kind: 'create',
          path: input.path,
        })
        if (input.content.byteLength > documentBytes) throw tooLarge(input.content.byteLength)
        await refusingFileType(file, input.content)

        try {
          return await db.transaction(async (tx) => {
            const now = new Date()
            // The collection of the document is read under a share lock, held until this transaction ends (architecture.md, section 9.2).
            // An archive under way is waited for, and then seen; an archive that follows waits for this write, and finds the document in the collection it closes.
            const collection = await findCollection(tx, address.kind, address.slug, {
              lock: 'for share',
            })
            const own = collectionOf(input.path)
            // A path that is taken is answered before the header is read and before a blob is written. The unique index decides in the end, whoever else writes in between.
            const taken = await findLiveDocument(tx, { path: input.path })
            if (taken !== undefined) throw pathTaken(input.path)

            const context = contextOf(
              { tx, now, by, path: input.path, collection },
              undefined,
              true,
            )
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
            // The path is the document's from now on, and no longer a former path of any other document.
            const took = await givePath(tx, header.id, input.path, undefined, now)
            const inserted = await insertDocument(tx, {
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
                ...takenFrom(took),
              }),
              documentId: header.id,
              revision: header.revision,
            })
            return { document: toView(inserted, []), warnings: result.warnings }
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
      })
    },

    async get(id) {
      const record = await findLiveDocument(db, { id })
      return record === undefined ? undefined : viewOf(db, record)
    },

    async content(id, options) {
      const mode = options?.links ?? 'original'
      if (mode === 'original') {
        const found = await findLiveDocument(db, { id })
        if (found === undefined) return undefined
        const blob = await blobs.get(blobKey(found.currentSha256))
        if (blob === undefined) throw missingFile(id, found.currentSha256)
        return { view: await viewOf(db, found), body: blob.body, sizeBytes: found.currentSizeBytes }
      }
      // Snapshot the document, its aliases, its current-revision links and the liveness of target documents together so the byte offsets always match `currentSha256`.
      const snapshot = await db.transaction(async (tx) => {
        const found = await findLiveDocument(tx, { id })
        if (found === undefined) return undefined
        const view = await viewOf(tx, found)
        const liveLinks =
          found.indexStatus === 'indexed' && found.indexedRevision === found.currentRevision
            ? await listLiveLinks(tx, id, found.currentRevision)
            : []
        return { found, view, liveLinks }
      }, ONE_READING)
      if (snapshot === undefined) return undefined
      const { found, view, liveLinks } = snapshot
      const hasRewritable = liveLinks.some(
        (link) =>
          link.targetKind !== 'external' &&
          link.targetKind !== 'fragment' &&
          (link.resolvedDocumentId !== null ||
            (link.resolvedAssetId !== null && link.resolvedAssetName !== null)),
      )
      if (!hasRewritable) {
        const blob = await blobs.get(blobKey(found.currentSha256))
        if (blob === undefined) throw missingFile(id, found.currentSha256)
        return { view, body: blob.body, sizeBytes: found.currentSizeBytes }
      }
      const bytes = await bytesOf(id, found.currentSha256)
      // The document's own id, whatever case the caller wrote it in, as `links` below gives it (the review of R1.12).
      const rewritten = rewriteLinks(bytes, liveLinks, publicBaseUrl, found.id)
      return {
        view,
        body: rewritten,
        sizeBytes: rewritten.byteLength,
      }
    },

    async links(id) {
      return db.transaction(async (tx) => {
        const found = await findLiveDocument(tx, { id })
        if (found === undefined) return undefined
        const rows =
          found.indexStatus === 'indexed' && found.indexedRevision === found.currentRevision
            ? await listLiveLinks(tx, id, found.currentRevision)
            : []
        return {
          document_id: found.id,
          current_revision: found.currentRevision,
          index_status: found.indexStatus,
          indexed_revision: found.indexedRevision,
          links: rows.map((row) => ({
            ord: row.ord,
            kind: row.kind,
            raw_target: row.rawTarget,
            target: row.target,
            target_kind: row.targetKind,
            fragment: row.fragment,
            resolved_document_id: row.resolvedDocumentId,
            resolved_document_path: row.resolvedDocumentPath,
            resolved_document_title: row.resolvedDocumentTitle,
            resolved_asset_id: row.resolvedAssetId,
            resolved_asset_name: row.resolvedAssetName,
            resolved_url:
              row.targetKind === 'external' || row.targetKind === 'fragment'
                ? null
                : row.resolvedDocumentId !== null
                  ? resolvedDocumentUrl(publicBaseUrl, row.resolvedDocumentId, row.fragment)
                  : row.resolvedAssetId !== null && row.resolvedAssetName !== null
                    ? resolvedAssetUrl(publicBaseUrl, found.id, row.resolvedAssetName, row.fragment)
                    : null,
            start_offset: row.startOffset,
            end_offset: row.endOffset,
            line: row.line,
            column: row.column,
          })),
        }
      }, ONE_READING)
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
      return { document: await viewOf(db, record), resolved_by }
    },

    async list(query) {
      const sort = sortIn(query.sort) as ListingSort
      // The route has refused a sort it does not know; this reads it again only to know it.
      const position = query.cursor === undefined ? undefined : positionIn(query.cursor, sort)
      if (query.cursor !== undefined && position === undefined) {
        // A cursor is the client's to send back, so it is read as anything a client could write: a value the store could not compare would be a 500.
        throw problems.requestValidation([{ path: 'query.cursor', message: NOT_A_CURSOR }])
      }
      const filter = listingFilterIn(query)
      const limit = query.limit ?? DEFAULT_PAGE_SIZE
      const count = query.count === 'true'
      return db.transaction(async (tx) => {
        const where: ListingWhere = {
          filter,
          collectionIds:
            filter.collections === undefined
              ? undefined
              : await collectionIdsIn(tx, filter.collections),
        }
        // One document more than the page holds says whether a page follows.
        const rows = await listDocuments(tx, { where, sort, position, limit: limit + 1 })
        const shown = rows.slice(0, limit)
        const aliases = await aliasesOf(
          tx,
          shown.map((record) => record.id),
        )
        const last = shown.at(-1)
        return {
          documents: shown.map((record) => toListed(record, aliases.get(record.id) ?? [])),
          next_cursor:
            rows.length > limit && last !== undefined
              ? cursorAfter(sort, sortableOf(last), last.id)
              : null,
          count: count ? await countDocuments(tx, where) : null,
        }
      }, ONE_READING)
    },

    async folders(query) {
      const prefix = folderIn(query)
      // The path of this query names the folder; the documents counted under it are those which meet the other filters.
      const { path: _path, ...filter } = listingFilterIn(query)
      return db.transaction(async (tx) => {
        const where: ListingWhere = {
          filter,
          collectionIds:
            filter.collections === undefined
              ? undefined
              : await collectionIdsIn(tx, filter.collections),
        }
        const rows = await listFolders(tx, prefix, where)
        return {
          path: prefix,
          folders: rows
            .sort(byName)
            .map((row) => ({ path: `${prefix}/${row.name}`, count: row.count })),
        }
      }, ONE_READING)
    },

    async replace(id, replacement, by, requestId, ifMatch) {
      return audited(() =>
        db.transaction(async (tx) => {
          const write = await begin(tx, id, ifMatch, by, requestId)
          const prepared = await prepareFile(
            write,
            await storedOf(tx, write.current),
            replacement,
            'content',
          )
          if (prepared.unchanged) return unchangedAnswer(write, prepared.warnings)
          return storeVersion(write, {
            header: prepared.header,
            content: prepared.content,
            warnings: prepared.warnings,
            changeNote: replacement.changeNote,
            event: {
              action: 'document.updated',
              detail: versionDetail(write, prepared, replacement.changeNote, { kind: 'content' }),
            },
          })
        }),
      )
    },

    async patch(id, changes, by, requestId, ifMatch) {
      return audited(async () => {
        try {
          return await db.transaction(async (tx) => {
            const write = await begin(tx, id, ifMatch, by, requestId)
            const { current, file } = write
            const patch = changes.header ?? {}

            // ---- Where the document goes ----
            const moving = changes.path !== undefined && changes.path !== current.path
            const path = changes.path ?? current.path
            // In another collection the collection of the header follows the path, which makes the move a change of the header too.
            const crossing = collectionOf(path) !== collectionOf(current.path)
            let collection = write.collection
            let collectionLocked = false
            if (moving) {
              // The route has refused a path that breaks the rules of the domain; it is read again only to know its file.
              const faults = faultsOfOtherFile(path, file, 'move')
              if (faults.length > 0) throw problems.requestValidation(faults)
              if (crossing) {
                const address = collectionAddressIn(collectionOf(path))
                if (address === undefined) {
                  throw new Error(`Moving a document to a path the route did not check: ${path}`)
                }
                // The collection the document goes to is read under a share lock, held until this transaction ends, as a creation reads the collection it places a document in (architecture.md, section 9.2): an archive under way is waited for and then seen, and an archive that follows waits for this move.
                collection = await findCollection(tx, address.kind, address.slug, {
                  lock: 'for share',
                })
                if (collection === undefined) throw refusedCollection(path, 'missing')
                if (collection.archivedAt !== null) throw refusedCollection(path, 'archived')
                collectionLocked = true
              }
              // A path that a document that is not deleted has is answered before the header is read. The unique index decides when two writers race.
              if ((await findLiveDocument(tx, { path })) !== undefined) throw pathTaken(path)
            }

            // ---- What the service holds about the document after the move ----
            // A move leaves the path the document had as a former path of it, and takes from it one equal to the path it takes.
            const aliases = moving
              ? [
                  ...(await listDocumentAliases(tx, id)).filter((alias) => alias !== path),
                  current.path,
                ]
              : undefined
            const stored = await storedOf(tx, current, aliases)

            // ---- The header after the move and the change ----
            // The change is merged into the header as the document's source writes it, and what comes of it is validated as a whole (RFC 7396). For a Markdown document the source is the file: what the file leaves out is derived once, here and in the file below, as the file derives it. Until R1.6 the change was merged into the header as it was stored, whose left-out fields an earlier write had filled in: a change by an account not among the authors, or one made after the default classification of the collection changed, then disagreed with the file and failed inside the service (architecture.md, section 14).
            const storedFile = file.kind === 'markdown' ? readFile(write.storedBytes) : undefined
            if (file.kind === 'markdown' && storedFile === undefined) {
              throw new Error(`The stored file of the Markdown document ${id} cannot be read`)
            }
            // A document whose file holds no header keeps the effective one, which holds the fields the service owns: they are left out here, and the module sets them as the document is now.
            const source =
              storedFile === undefined
                ? withoutServiceFields(current.header)
                : storedFile.authoredHeader
            if (source === undefined) {
              throw new Error(
                `The stored file of the Markdown document ${id} has no header of fields`,
              )
            }
            // The collection follows the path and cannot change on its own. A change that names another than the one the document is in, or goes to, is refused, and says how to move the document.
            if (typeof patch.collection === 'string' && patch.collection !== collectionOf(path)) {
              throw collectionDoesNotFollow(patch.collection, path)
            }
            const asked = crossing ? { collection: collectionOf(path), ...patch } : patch
            const merged = mergePatch(source, asked)
            refuseApprovalBy(by, requestId, {
              status: record(merged)?.status,
              stored: stored.status,
              kind: 'header',
              path: current.path,
              document: { id: current.id, path: current.path },
            })
            // The file of a Markdown document is read for the body it has: the summary a header lacks comes from it, as the module reads it there.
            const body = storedFile === undefined ? {} : { body: storedFile.body }
            const context = contextOfWrite(write, stored, {
              path,
              collection,
              ...(collectionLocked ? { locked: true } : {}),
            })
            const sent = await processObjectHeader(merged, context, body)
            if (!sent.ok) throw problems.headerValidation(sent.issues)

            // ---- A change that changes nothing writes nothing (FR-V4): no row, no version, no audit event ----
            if (!crossing) {
              if (!moving && sameAuthoredHeader(sent.header, current.header)) {
                return unchangedAnswer(write, sent.warnings)
              }
              if (moving) {
                // A move inside the collection makes no version: nothing an author wrote changes, and nothing is derived again. A change asked with the move is judged on its own, against the document as its source writes it at the new path.
                const alone =
                  Object.keys(patch).length === 0
                    ? undefined
                    : await processObjectHeader(source, context, body)
                if (
                  alone === undefined ||
                  (alone.ok && sameAuthoredHeader(sent.header, alone.header))
                ) {
                  return movedWithoutVersion(write, {
                    path,
                    aliases: aliases ?? [],
                    warnings: sent.warnings,
                  })
                }
              }
            }

            // ---- A version ----
            // A document whose file holds no header has its new header as it was validated. For a Markdown document the file carries the change.
            let prepared: NewVersion = {
              header: sent.header,
              content: write.storedBytes,
              warnings: sent.warnings,
            }
            if (storedFile !== undefined) {
              // Only the lines of the fields the change touches are written; the rest of the file is as its author left it (FR-D4).
              const fields = new Map<string, unknown | undefined>()
              const before = current.header as unknown as Record<string, unknown>
              const after = sent.header as unknown as Record<string, unknown>
              for (const key of Object.keys(asked)) {
                if ((serviceFields as readonly string[]).includes(key)) continue
                // A field the change takes out leaves the file and takes its default (RFC 7396). The default is the service's, and is never written (D-05): the summary written so would have stopped following the body (found in the review of R1.5).
                if (asked[key] === null) {
                  fields.set(key, undefined)
                  continue
                }
                // A field the change names with the value the document has is not written, and keeps its form.
                if (sameJson(after[key], before[key])) continue
                // The collection follows the path, and is written only where the file writes it: a file that leaves it out takes it from the path, as it did before the move.
                if (key === 'collection' && !Object.hasOwn(source, key)) continue
                fields.set(key, after[key])
              }
              const written = withHeaderFields(write.storedBytes, fields)
              if ('problem' in written) throw refusedWriting(written.problem, id)
              const fromFile = await processMarkdownHeader(written.bytes, context)
              if (!fromFile.ok || !sameJson(fromFile.header, sent.header)) {
                // The header was accepted as it was sent, so a file that does not give it back is a fault of this service.
                logger.error(
                  { documentId: id, issues: fromFile.ok ? undefined : fromFile.issues },
                  'a change of the header was accepted as sent, and not as the file written for it',
                )
                throw new Error(
                  `The header written into the file of the document ${id} is not the header that was asked for`,
                )
              }
              prepared = {
                header: fromFile.header,
                content: fromFile.content,
                warnings: fromFile.warnings,
              }
            }
            if (!moving) {
              return storeVersion(write, {
                ...prepared,
                changeNote: changes.changeNote,
                event: {
                  action: 'document.updated',
                  detail: versionDetail(write, prepared, changes.changeNote, { kind: 'header' }),
                },
              })
            }
            // A move to another collection makes a version, since the collection of the header changes; a move inside the collection makes one only for a change of the header asked with it. The audit trail says the document moved, whatever else the write changed.
            const collectionId = crossing ? collection?.id : current.collectionId
            if (collectionId === undefined) {
              throw new Error(
                `Moving the document ${id} to a collection that is not there: ${path}`,
              )
            }
            return storeVersion(
              write,
              {
                ...prepared,
                changeNote: changes.changeNote,
                event: {
                  action: 'document.moved',
                  detail: versionDetail(write, prepared, changes.changeNote, {
                    kind: 'move',
                    from_path: current.path,
                    path,
                  }),
                },
              },
              { path, collectionId },
            )
          })
        } catch (error) {
          // Another document that is not deleted took the path between the reading and the writing of a move.
          if (isUniqueViolation(error) && changes.path !== undefined) throw pathTaken(changes.path)
          throw error
        }
      })
    },

    async versions(id, page = {}) {
      const limit = page.limit ?? DEFAULT_PAGE_SIZE
      let below: number | undefined
      if (page.cursor !== undefined) {
        const named = valueInCursor(page.cursor)?.revision
        // A cursor is the client's to send back, so it is read as anything a client could write: a revision no version can have would be refused by PostgreSQL, as a 500 (found in the review of R1.5).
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
      // One version more than the page holds says whether a page follows.
      const rows = await listVersions(db, id, { limit: limit + 1, below })
      const current = await findLiveDocument(db, { id })
      if (current === undefined) return undefined
      const shown = rows.slice(0, limit)
      const last = shown.at(-1)
      return {
        current_revision: current.currentRevision,
        versions: shown.map(toVersionView),
        next_cursor:
          rows.length > limit && last !== undefined ? cursorOf({ revision: last.revision }) : null,
      }
    },

    async version(id, revision) {
      const current = await findLiveDocument(db, { id })
      if (current === undefined) return { missing: 'document' }
      const found = await findVersion(db, id, revision)
      return found === undefined ? { missing: 'version' } : { value: toVersionView(found) }
    },

    async versionContent(id, revision) {
      const current = await findLiveDocument(db, { id })
      if (current === undefined) return { missing: 'document' }
      const found = await findVersion(db, id, revision)
      if (found === undefined) return { missing: 'version' }
      const blob = await blobs.get(blobKey(found.sha256))
      if (blob === undefined) throw missingFile(id, found.sha256)
      return { value: { version: toVersionView(found), path: current.path, body: blob.body } }
    },

    async revert(id, reversion, by, requestId, ifMatch) {
      return audited(() =>
        db.transaction(async (tx) => {
          const write = await begin(tx, id, ifMatch, by, requestId)
          const old = await findVersion(tx, id, reversion.revision)
          if (old === undefined) throw problems.notFound('version')
          const stored = await storedOf(tx, write.current)
          // The service fields are those of the document as it is now. The authors the service filled in are those of the version written again: its header is the one that comes back.
          const prepared = await prepareFile(
            write,
            { ...stored, authors: old.header.authors },
            await sentAgain(write, old),
            'revert',
          )
          if (prepared.unchanged) return unchangedAnswer(write, prepared.warnings)
          return storeVersion(write, {
            header: prepared.header,
            content: prepared.content,
            warnings: prepared.warnings,
            changeNote: reversion.changeNote,
            event: {
              action: 'document.reverted',
              detail: versionDetail(write, prepared, reversion.changeNote, {
                reverted_to: old.revision,
              }),
            },
          })
        }),
      )
    },

    async delete(id, by, requestId, ifMatch) {
      return db.transaction(async (tx) => {
        // Deleted or not. A document that is deleted already is answered as gone, which is what the caller asks for, and not as one that never existed.
        const current = await findDocument(tx, { id }, { lock: 'for update' })
        if (current === undefined) throw problems.notFound('document')
        if (current.deletedAt !== null) return 'already-deleted'
        expectRevision(current, ifMatch)
        const now = new Date()
        await deleteDocument(tx, id, now)
        // The row, its file, its versions and its former paths stay, so that the document can be restored. Nothing in it changes, so no version and no job: the listing and the search leave it out from now on (FR-D6), and the worker of the index leaves its jobs alone (architecture.md, section 9.2).
        await recordAuditEvent(tx, {
          ...auditEventFrom(by, requestId, 'document.deleted', {
            document: {
              id: current.id,
              path: current.path,
              collection: collectionOf(current.path),
              type: current.header.type,
              title: current.header.title,
              status: current.header.status,
            },
          }),
          documentId: current.id,
          revision: current.currentRevision,
        })
        return 'deleted'
      })
    },

    async restore(id, restoration, by, requestId, ifMatch) {
      /** Where the document comes back, once the path is checked: what the answer of a lost race names. */
      let target: { path: string; collection: string } | undefined
      return db.transaction(async (tx) => {
        try {
          const current = await findDocument(tx, { id }, { lock: 'for update' })
          if (current === undefined) throw problems.notFound('document')
          // A document that is not deleted is what the caller asks for: it is answered as it is, and nothing is written. A path sent for it is not read.
          if (current.deletedAt === null) {
            expectRevision(current, ifMatch)
            return { document: await viewOf(tx, current) }
          }
          // A deleted document can be restored during the retention, and not after: that is what its deletion promised (FR-D6). The purge (R2.10) removes what is left then.
          const now = new Date()
          const until = current.deletedAt.getTime() + retentionDeletedDays * DAY_MS
          if (now.getTime() >= until) throw pastRetention(current.deletedAt, retentionDeletedDays)
          expectRevision(current, ifMatch)

          const file = fileOf(current.path)
          if (file === undefined) {
            throw new Error(
              `The document ${id} is stored at a path that names no file type: ${current.path}`,
            )
          }
          // Where the document comes back: where it was, or at another path when a document that is not deleted has taken that one. Another path is in the collection the document was deleted from: elsewhere is a move, which is asked for once the document is back.
          const elsewhere = restoration.path !== undefined && restoration.path !== current.path
          const path = restoration.path ?? current.path
          if (elsewhere) {
            const faults = faultsOfOtherFile(path, file, 'restoring')
            if (faults.length > 0) throw problems.requestValidation(faults)
            if (collectionOf(path) !== collectionOf(current.path)) {
              throw problems.requestValidation([
                {
                  path: 'body.path',
                  message: `is in ${collectionOf(path)}, and the document was deleted from ${collectionOf(current.path)}. Bring it back with no path, or with one in that collection, and then move it`,
                },
              ])
            }
          }
          const taken = await findLiveDocument(tx, { path })
          if (taken !== undefined) {
            throw problems.conflict(
              `A document that is not deleted has the path ${path} since this one was deleted: ${taken.id}. Restore this one at another path in ${collectionOf(current.path)}, or move that one first`,
            )
          }
          target = { path, collection: collectionOf(path) }
          // The path is the document's again, and no longer a former path of any other document. Where it comes back at another path, the one it was deleted from does not become a former path of it: that path is somebody's now, or is free.
          const took = await givePath(tx, id, path, undefined, now)
          // Its former paths as they are now: a path of its own that it takes again is no longer one of them.
          const back = await restoreDocument(tx, id, {
            path,
            header: { ...current.header, aliases: await listDocumentAliases(tx, id) },
          })
          if (back === undefined) {
            throw new Error(`Bringing the deleted document ${id} back returned no row`)
          }
          // It waits for the indexer, as a document that was never indexed does.
          await enqueue(tx, {
            type: 'index',
            payload: { document_id: id, revision: current.currentRevision },
          })
          await recordAuditEvent(tx, {
            ...auditEventFrom(by, requestId, 'document.restored', {
              document: {
                id: current.id,
                path,
                collection: collectionOf(path),
                type: current.header.type,
                title: current.header.title,
                status: current.header.status,
              },
              deleted_at: current.deletedAt.toISOString(),
              // The document had another path when it was deleted.
              ...(elsewhere ? { from_path: current.path } : {}),
              ...takenFrom(took),
            }),
            documentId: id,
            revision: current.currentRevision,
          })
          return { document: await viewOf(tx, back) }
        } catch (error) {
          // Another document that is not deleted took the path between the reading above and the writing of the restoring: the unique index decides, as it does for a creation and for a move (architecture.md, section 9.2). Until the review of R1.6 this was not caught here, and the answer was a 500.
          if (isUniqueViolation(error) && target !== undefined) {
            throw problems.conflict(
              `Another document that is not deleted took the path ${target.path} while this one was being brought back. Restore this one at another path in ${target.collection}, or move that one first`,
            )
          }
          throw error
        }
      })
    },
  }
}

function pathTaken(path: string) {
  return problems.conflict(
    `A document that is not deleted has this path already: ${path}. Choose another path`,
  )
}

/** A document cannot go to a collection that is not there, nor to one that is archived: an archived collection takes no document, new or moved (FR-C2). */
function refusedCollection(path: string, state: 'missing' | 'archived'): Problem {
  const address = collectionOf(path)
  return problems.validation([
    {
      path: 'body.path',
      message:
        state === 'missing'
          ? `places the document in ${address}, which is not a collection`
          : `places the document in ${address}, which is archived, and an archived collection takes no document, new or moved. Move the document to a collection that is active`,
    },
  ])
}

/** The collection of a header follows the path of its document, so a change cannot set it on its own (architecture.md, section 9.2). */
function collectionDoesNotFollow(named: string, path: string): Problem {
  return problems.headerValidation([
    {
      path: 'collection',
      // The words of the module for a collection that disagrees with the path, and then how to change it.
      message: `names ${named}, but the path of the document places it in ${collectionOf(path)}. To move the document to another collection, send path instead`,
    },
  ])
}

/** A deleted document can be restored during the retention, and not after (FR-D6). */
function pastRetention(deletedAt: Date, days: number): Problem {
  return problems.conflict(
    `The document was deleted on ${deletedAt.toISOString()}, more than ${days} day${days === 1 ? '' : 's'} ago, and can no longer be restored`,
  )
}

function idTaken(id: string) {
  return problems.conflict(
    `A document has the id ${id} already. Leave the id out of the header, and the service gives the document one`,
  )
}
