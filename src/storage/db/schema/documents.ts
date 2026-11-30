import { sql } from 'drizzle-orm'
import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { indexStatuses } from '../../../domain/documents'
import {
  classifications,
  documentTypes,
  type EffectiveHeader,
  stages,
  statuses,
} from '../../../markdown/header/schema'
import { clients } from './clients'
import { collections } from './collections'

/**
 * A document: a file with a header, at a path inside a collection (prd.md,
 * section 6; architecture.md, section 5.1).
 *
 * `header` holds the effective header, with its type block. The columns
 * beside it are the fields a list filters on, copied from it on every write,
 * so that a filter is an ordinary indexed column.
 *
 * A row is never deleted. A deleted document keeps its row and its
 * versions, so that it can be restored (R1.6); it is deleted exactly when
 * `deleted_at` is set. Its path is free while it is deleted, and another
 * document may take it: restoring one whose path was taken is refused, as it
 * is for an asset (FR-A5), unless the restoring names another path.
 */
export const documents = pgTable(
  'documents',
  {
    id: uuid('id').primaryKey(),
    collectionId: uuid('collection_id')
      .notNull()
      .references(() => collections.id),
    /** Without a leading slash, as a header names it: applications/checkout/architecture.md. */
    path: text('path').notNull(),
    title: text('title').notNull(),
    type: text('type', { enum: documentTypes }).notNull(),
    status: text('status', { enum: statuses }).notNull(),
    stage: text('stage', { enum: stages }),
    summary: text('summary'),
    /** The milestone of the header, which a list filters on and sorts by (FR-L1, FR-L3). Copied from the header like the columns above, since R1.7. Null when the header names none. */
    milestone: text('milestone'),
    owners: text('owners').array().notNull(),
    tags: text('tags').array().notNull(),
    labels: jsonb('labels').$type<Record<string, string>>().notNull(),
    classification: text('classification', { enum: classifications }).notNull(),
    language: text('language').notNull(),
    /** The account that most recently set the status to approved, and when. Both null while the document was never approved. */
    approvedBy: text('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    header: jsonb('header').$type<EffectiveHeader>().notNull(),
    /** The type of the file, as the service names it. text/markdown for a Markdown document. */
    mediaType: text('media_type').notNull(),
    currentRevision: integer('current_revision').notNull(),
    /** SHA-256 of the file of the current revision, as 64 hex characters. */
    currentSha256: text('current_sha256').notNull(),
    currentSizeBytes: bigint('current_size_bytes', { mode: 'number' }).notNull(),
    indexStatus: text('index_status', { enum: indexStatuses }).notNull().default('pending'),
    /** The revision the search index holds. Null while none is indexed. */
    indexedRevision: integer('indexed_revision'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    // Among the documents that are not deleted: a deleted one keeps its path until it is purged, and nothing takes it meanwhile.
    uniqueIndex('documents_live_path_key').on(table.path).where(sql`${table.deletedAt} is null`),
    index('documents_collection_idx').on(table.collectionId),
    // The listing (R1.7; architecture.md, section 5.1). A folder is a range of paths compared by bytes, which needs a collation of "C": under another collation the same range matched nothing (measured on 100,000 documents, section 14). The id behind each field keeps the order stable, and makes the cursor of a page an index condition.
    index('documents_path_idx').on(sql`${table.path} collate "C"`, table.id),
    index('documents_updated_idx').on(table.updatedAt, table.id),
    index('documents_collection_updated_idx').on(table.collectionId, table.updatedAt, table.id),
    index('documents_tags_idx').using('gin', table.tags),
    index('documents_owners_idx').using('gin', table.owners),
    index('documents_labels_idx').using('gin', sql`${table.labels} jsonb_path_ops`),
  ],
)

/**
 * One version of a document: an immutable snapshot of its file and of its
 * header (FR-V1). The file itself is in the object store, under `sha256`.
 *
 * Rows are only ever inserted. Nothing updates or deletes them: a revert
 * adds a version, and purging one past retention is the work of R2.10.
 */
export const documentVersions = pgTable(
  'document_versions',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id),
    /** From 1, and never twice for one document. */
    revision: integer('revision').notNull(),
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    header: jsonb('header').$type<EffectiveHeader>().notNull(),
    changeNote: text('change_note'),
    /** The name of the account or of the client that wrote the version. */
    author: text('author').notNull(),
    /** The service client that wrote it. Null for a human account, which is a name and no client. */
    authorClientId: uuid('author_client_id').references(() => clients.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.documentId, table.revision] })],
)

/**
 * A former path of a document, which still resolves to it after a move or a
 * rename (FR-D5). Written and read since R1.6; read since R1.4, when a
 * reference is resolved (FR-D8).
 *
 * A path is the former path of one document, and of none while a document
 * that is not deleted has it: every write that gives a document a path, a
 * creation, a move or a restoring, takes the path from whoever had it as a
 * former path. So a path leads to the document that has it, or else to the
 * one that had it last.
 *
 * The document is indexed: every read of a document asks for its former paths
 * by its id, and without the index that read scanned the whole table, however
 * few aliases the document had (found in the review of R1.4).
 */
export const documentAliases = pgTable(
  'document_aliases',
  {
    alias: text('alias').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('document_aliases_document_idx').on(table.documentId)],
)
