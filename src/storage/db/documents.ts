import { and, asc, desc, eq, exists, isNotNull, isNull, lt, or } from 'drizzle-orm'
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
  /** The milestone of the header. Null when it names none. */
  milestone: string | null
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

/** A row as the service reads it. The listing reads its rows through it too. */
export function toDocumentRecord(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    collectionId: row.collectionId,
    path: row.path,
    title: row.title,
    type: row.type,
    status: row.status,
    stage: row.stage,
    summary: row.summary,
    milestone: row.milestone,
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
 * What a new version sets, and where the document is after the write when
 * that write moves it. The columns it copies from its header, and the version
 * it is at.
 */
export type DocumentRecordChanges = Pick<
  DocumentRecord,
  | 'title'
  | 'type'
  | 'status'
  | 'stage'
  | 'summary'
  | 'milestone'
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
} & Partial<Pick<DocumentRecord, 'path' | 'collectionId'>>

/**
 * Writes what a new version sets. The row is read under a lock before this, in
 * the transaction of the write, so two writes of one document are one after
 * the other. The document waits for the indexer from this version on, while
 * `indexed_revision` keeps saying what the index holds. A write that moves the
 * document names its path and its collection here; the unique index decides
 * when two documents are moved to one path at once.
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
  return toDocumentRecord(updated)
}

/**
 * Moves a document that makes no version: where it lives changes and nothing
 * its author wrote does (architecture.md, section 9.2). The header it is given
 * is the one it had, with its former paths as they are now. The time of its
 * last change stays, since nothing in it changed.
 *
 * The document waits for the indexer again: a link written relative to the
 * document resolves from the folder the document is in now.
 */
export async function moveDocument(
  db: Executor,
  id: string,
  changes: { path: string; collectionId: string; header: EffectiveHeader },
): Promise<DocumentRecord> {
  const rows = await db
    .update(documents)
    .set({ ...changes, indexStatus: 'pending' })
    .where(and(eq(documents.id, id), isNull(documents.deletedAt)))
    .returning()
  const moved = rows[0]
  if (moved === undefined) throw new Error(`Moving the document ${id} returned no row`)
  return toDocumentRecord(moved)
}

/** Deletes a document that is live: its row stays, with the time of the deletion. One deleted before is left as it is. */
export async function deleteDocument(db: Executor, id: string, at: Date): Promise<boolean> {
  const rows = await db
    .update(documents)
    .set({ deletedAt: at })
    .where(and(eq(documents.id, id), isNull(documents.deletedAt)))
    .returning({ id: documents.id })
  return rows.length === 1
}

/**
 * Brings a deleted document back, where it was or at another path in the
 * collection it was deleted from, and answers it as it is then. The header it
 * is given is the one it had, with its former paths as they are now. It waits
 * for the indexer again, as a document that was never indexed does: whatever
 * the index held is not asked for. `undefined` when no deleted document has
 * the id.
 */
export async function restoreDocument(
  db: Executor,
  id: string,
  changes: { path: string; header: EffectiveHeader },
): Promise<DocumentRecord | undefined> {
  const rows = await db
    .update(documents)
    .set({ ...changes, deletedAt: null, indexStatus: 'pending' })
    .where(and(eq(documents.id, id), isNotNull(documents.deletedAt)))
    .returning()
  return rows[0] === undefined ? undefined : toDocumentRecord(rows[0])
}

/** Inserts a document. A document that is not deleted and has the path makes PostgreSQL raise its unique-violation error. */
export async function insertDocument(
  db: Executor,
  record: NewDocumentRecord,
): Promise<DocumentRecord> {
  const rows = await db.insert(documents).values(record).returning()
  const inserted = rows[0]
  if (inserted === undefined) throw new Error('Inserting a document returned no row')
  return toDocumentRecord(inserted)
}

/**
 * The document that has the id or the path, deleted or not. With `lock`, the
 * row is locked for the rest of the transaction, so that a write reads a
 * document that no other write can change until it ends.
 */
export async function findDocument(
  db: Executor,
  where: DocumentWhere,
  options: { lock?: 'for update' } = {},
): Promise<DocumentRecord | undefined> {
  const found = db
    .select()
    .from(documents)
    .where('id' in where ? eq(documents.id, where.id) : eq(documents.path, where.path))
    .limit(1)
  const rows = await (options.lock === undefined ? found : found.for('update'))
  return rows[0] === undefined ? undefined : toDocumentRecord(rows[0])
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
  return rows[0] === undefined ? undefined : toDocumentRecord(rows[0])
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
  return found === undefined ? undefined : toDocumentRecord(found)
}

/**
 * Gives a document a former path, which still resolves to it (FR-D5). A path
 * is the former path of one document: when another had it, it is this
 * document's from now on.
 */
export async function addDocumentAlias(
  db: Executor,
  alias: { alias: string; documentId: string; createdAt: Date },
): Promise<void> {
  await db
    .insert(documentAliases)
    .values(alias)
    .onConflictDoUpdate({
      target: documentAliases.alias,
      set: { documentId: alias.documentId, createdAt: alias.createdAt },
    })
}

/**
 * Takes a path out of the former paths: a document that is not deleted has it
 * now, so it leads to that document and to no other. Answers the documents
 * that had it as a former path, for the audit trail of the write.
 *
 * Called by every write that gives a document that is not deleted a path: a
 * creation, a move and a restoring (architecture.md, section 9.2).
 */
export async function forgetDocumentAlias(db: Executor, alias: string): Promise<string[]> {
  const rows = await db
    .delete(documentAliases)
    .where(eq(documentAliases.alias, alias))
    .returning({ documentId: documentAliases.documentId })
  return rows.map((row) => row.documentId)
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
