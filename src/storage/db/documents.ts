import { and, asc, desc, eq, exists, isNull, lt, or } from 'drizzle-orm'
import type { IndexStatus } from '../../domain/documents'
import type {
  Classification,
  DocumentType,
  EffectiveHeader,
  Stage,
  Status,
} from '../../markdown/header/schema'
import type { Executor } from './index'
import { documentAliases, documents, documentVersions } from './schema'

/** A document as the service reads it. */
export interface DocumentRecord {
  id: string
  collectionId: string
  path: string
  title: string
  type: DocumentType
  status: Status
  stage: Stage | null
  summary: string | null
  owners: string[]
  tags: string[]
  labels: Record<string, string>
  classification: Classification
  language: string
  approvedBy: string | null
  approvedAt: Date | null
  /** The effective header, with its type block. */
  header: EffectiveHeader
  mediaType: string
  currentRevision: number
  currentSha256: string
  currentSizeBytes: number
  indexStatus: IndexStatus
  indexedRevision: number | null
  /** When the document was deleted. Null while it is live. */
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

type DocumentRow = typeof documents.$inferSelect

/** The columns of a document that a write sets. The index columns and `deleted_at` have their defaults. */
export type NewDocumentRecord = Omit<
  DocumentRecord,
  'indexStatus' | 'indexedRevision' | 'deletedAt'
>

function toRecord(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    collectionId: row.collectionId,
    path: row.path,
    title: row.title,
    type: row.type,
    status: row.status,
    stage: row.stage,
    summary: row.summary,
    owners: row.owners,
    tags: row.tags,
    labels: row.labels,
    classification: row.classification,
    language: row.language,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt,
    header: row.header,
    mediaType: row.mediaType,
    currentRevision: row.currentRevision,
    currentSha256: row.currentSha256,
    currentSizeBytes: row.currentSizeBytes,
    indexStatus: row.indexStatus,
    indexedRevision: row.indexedRevision,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** What a lookup names: the id of a document, or its path. */
export type DocumentWhere = { id: string } | { path: string }

/** The columns of a version that a write sets. */
export interface NewVersionRecord {
  documentId: string
  revision: number
  sha256: string
  sizeBytes: number
  header: EffectiveHeader
  author: string
  /** The service client that wrote it. Null for a human account. */
  authorClientId: string | null
  createdAt: Date
  /** Why the version was made, as its writer gave it (FR-V1). Null when none was given. */
  changeNote?: string | null
}

/** One version of a document, as the service reads it. */
export interface DocumentVersionRecord {
  documentId: string
  revision: number
  sha256: string
  sizeBytes: number
  /** The effective header of the document at this version. */
  header: EffectiveHeader
  changeNote: string | null
  /** The name of the account or of the client that wrote the version. */
  author: string
  /** The service client that wrote it. Null when an account of a person did. */
  authorClientId: string | null
  createdAt: Date
}

type VersionRow = typeof documentVersions.$inferSelect

function toVersion(row: VersionRow): DocumentVersionRecord {
  return {
    documentId: row.documentId,
    revision: row.revision,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    header: row.header,
    changeNote: row.changeNote,
    author: row.author,
    authorClientId: row.authorClientId,
    createdAt: row.createdAt,
  }
}

/** Adds a version. Rows are only ever added: a version is never changed (FR-V1). */
export async function insertDocumentVersion(db: Executor, record: NewVersionRecord): Promise<void> {
  await db.insert(documentVersions).values({ ...record, changeNote: record.changeNote ?? null })
}

/** The version of a document with a number. */
export async function findVersion(
  db: Executor,
  documentId: string,
  revision: number,
): Promise<DocumentVersionRecord | undefined> {
  const rows = await db
    .select()
    .from(documentVersions)
    .where(
      and(eq(documentVersions.documentId, documentId), eq(documentVersions.revision, revision)),
    )
    .limit(1)
  return rows[0] === undefined ? undefined : toVersion(rows[0])
}

/**
 * The versions of a document, the newest first, at most `limit` of them, and
 * only those with a number below `below` when it is given. A page ends where
 * the next one starts: with the number of its last version.
 */
export async function listVersions(
  db: Executor,
  documentId: string,
  page: { limit: number; below?: number },
): Promise<DocumentVersionRecord[]> {
  const rows = await db
    .select()
    .from(documentVersions)
    .where(
      page.below === undefined
        ? eq(documentVersions.documentId, documentId)
        : and(
            eq(documentVersions.documentId, documentId),
            lt(documentVersions.revision, page.below),
          ),
    )
    .orderBy(desc(documentVersions.revision))
    .limit(page.limit)
  return rows.map(toVersion)
}

/**
 * What a new version sets on a document: the columns it copies from its
 * header, and the version it is at.
 */
export type DocumentRecordChanges = Pick<
  DocumentRecord,
  | 'title'
  | 'type'
  | 'status'
  | 'stage'
  | 'summary'
  | 'owners'
  | 'tags'
  | 'labels'
  | 'classification'
  | 'language'
  | 'approvedBy'
  | 'approvedAt'
  | 'header'
> & {
  currentRevision: number
  currentSha256: string
  currentSizeBytes: number
  updatedAt: Date
}

/**
 * Writes what a new version sets. The row is read under a lock before this, in
 * the transaction of the write, so two writes of one document are one after
 * the other. The document waits for the indexer from this version on, while
 * `indexed_revision` keeps saying what the index holds.
 */
export async function updateDocument(
  db: Executor,
  id: string,
  changes: DocumentRecordChanges,
): Promise<DocumentRecord> {
  const rows = await db
    .update(documents)
    .set({ ...changes, indexStatus: 'pending' })
    .where(eq(documents.id, id))
    .returning()
  const updated = rows[0]
  if (updated === undefined) throw new Error(`Updating the document ${id} returned no row`)
  return toRecord(updated)
}

/** Inserts a document. A document that is not deleted and has the path makes PostgreSQL raise its unique-violation error. */
export async function insertDocument(
  db: Executor,
  record: NewDocumentRecord,
): Promise<DocumentRecord> {
  const rows = await db.insert(documents).values(record).returning()
  const inserted = rows[0]
  if (inserted === undefined) throw new Error('Inserting a document returned no row')
  return toRecord(inserted)
}

/** The document that has the id or the path, deleted or not. */
export async function findDocument(
  db: Executor,
  where: DocumentWhere,
): Promise<DocumentRecord | undefined> {
  const rows = await db
    .select()
    .from(documents)
    .where('id' in where ? eq(documents.id, where.id) : eq(documents.path, where.path))
    .limit(1)
  return rows[0] === undefined ? undefined : toRecord(rows[0])
}

/**
 * The document that has the id or the path, when it is not deleted. With
 * `lock`, the row is locked for the rest of the transaction, so that a write
 * reads a document that no other write can change until it ends.
 */
export async function findLiveDocument(
  db: Executor,
  where: DocumentWhere,
  options: { lock?: 'for update' } = {},
): Promise<DocumentRecord | undefined> {
  const found = db
    .select()
    .from(documents)
    .where(
      and(
        isNull(documents.deletedAt),
        'id' in where ? eq(documents.id, where.id) : eq(documents.path, where.path),
      ),
    )
    .limit(1)
  const rows = await (options.lock === undefined ? found : found.for('update'))
  return rows[0] === undefined ? undefined : toRecord(rows[0])
}

/** The document that is not deleted and had the path. It does not have it any more, since a path is unique among the documents that are not deleted. */
export async function findDocumentByAlias(
  db: Executor,
  alias: string,
): Promise<DocumentRecord | undefined> {
  const rows = await db
    .select({ document: documents })
    .from(documentAliases)
    .innerJoin(documents, eq(documentAliases.documentId, documents.id))
    .where(and(eq(documentAliases.alias, alias), isNull(documents.deletedAt)))
    .limit(1)
  const found = rows[0]?.document
  return found === undefined ? undefined : toRecord(found)
}

/** The former paths of a document, in the order in which it left them. */
export async function listDocumentAliases(db: Executor, id: string): Promise<string[]> {
  const rows = await db
    .select({ alias: documentAliases.alias })
    .from(documentAliases)
    .where(eq(documentAliases.documentId, id))
    .orderBy(asc(documentAliases.createdAt), asc(documentAliases.alias))
  return rows.map((row) => row.alias)
}

/**
 * Whether a document that is not deleted is the one a reference names: it
 * has that id, or has that path, or had it. Asked for each reference a
 * header makes, inside the transaction of the write (FR-H8).
 */
export async function liveDocumentExists(db: Executor, where: DocumentWhere): Promise<boolean> {
  if ('id' in where) {
    const rows = await db
      .select({ id: documents.id })
      .from(documents)
      .where(and(isNull(documents.deletedAt), eq(documents.id, where.id)))
      .limit(1)
    return rows[0] !== undefined
  }
  // A live document has the path, or a live document had it. The sub-query names a document through the outer one.
  const hadThePath = exists(
    db
      .select({ documentId: documentAliases.documentId })
      .from(documentAliases)
      .where(
        and(eq(documentAliases.alias, where.path), eq(documentAliases.documentId, documents.id)),
      ),
  )
  const rows = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(isNull(documents.deletedAt), or(eq(documents.path, where.path), hadThePath)))
    .limit(1)
  return rows[0] !== undefined
}
