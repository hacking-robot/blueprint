import { sql } from 'drizzle-orm'
import {
  bigint,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { clients } from './clients'
import { documents } from './documents'

/**
 * An asset attached to a document: an image, diagram, PDF or other supporting
 * file addressed by basename inside its document (prd.md, FR-A1 to FR-A6;
 * architecture.md, section 5.1).
 *
 * Rows are soft-deleted by setting `deleted_at`. A live asset's name is unique
 * within its document (`unique (document_id, name) where deleted_at is null`),
 * so deleting an asset frees its name for a new upload while its row and
 * versions stay restorable during retention by `id`.
 */
export const assets = pgTable(
  'assets',
  {
    id: uuid('id').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id),
    /** Basename unique among live assets of this document, e.g. `checkout-flow.png`. */
    name: text('name').notNull(),
    /** Media type detected from the stored bytes, without parameters (e.g. `image/png`). */
    contentType: text('content_type').notNull(),
    /** Latest version number, starting at 1. */
    currentVersion: integer('current_version').notNull(),
    /** SHA-256 of the current version's bytes, as 64 hex characters. */
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    /** When the asset was soft-deleted. Null while live. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('assets_live_name_key')
      .on(table.documentId, table.name)
      .where(sql`${table.deletedAt} is null`),
    index('assets_document_idx').on(table.documentId),
  ],
)

/**
 * One immutable version of an asset (FR-A4). Replacing an asset creates a new
 * version while older versions stay addressable and downloadable.
 */
export const assetVersions = pgTable(
  'asset_versions',
  {
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id),
    /** From 1, incrementing without gaps per asset. */
    version: integer('version').notNull(),
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    contentType: text('content_type').notNull(),
    /** Name of the human account or service client that uploaded this version. */
    author: text('author').notNull(),
    /** Service client that uploaded this version, or null for a human account. */
    authorClientId: uuid('author_client_id').references(() => clients.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.assetId, table.version] })],
)

export type AssetRow = typeof assets.$inferSelect
export type AssetVersionRow = typeof assetVersions.$inferSelect
