import { and, asc, eq, exists, isNull, or } from 'drizzle-orm'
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
}

/** Adds a version. Rows are only ever added: a version is never changed (FR-V1). */
export async function insertDocumentVersion(db: Executor, record: NewVersionRecord): Promise<void> {
  await db.insert(documentVersions).values(record)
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

/** The document that has the id or the path, when it is not deleted. */
export async function findLiveDocument(
  db: Executor,
  where: DocumentWhere,
): Promise<DocumentRecord | undefined> {
  const rows = await db
    .select()
    .from(documents)
    .where(
      and(
        isNull(documents.deletedAt),
        'id' in where ? eq(documents.id, where.id) : eq(documents.path, where.path),
      ),
    )
    .limit(1)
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
