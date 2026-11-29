import { sql } from 'drizzle-orm'
import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { classifications, collectionKinds } from '../../../markdown/header/schema'

/**
 * A collection: the context a document lives in (prd.md, section 6; architecture.md, section 5.1).
 *
 * A row is never deleted. An archived collection keeps its row, so that the
 * documents in it keep their collection, and its slug is never given to another.
 * It is archived exactly when `archived_at` is set.
 */
export const collections = pgTable(
  'collections',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind', { enum: collectionKinds }).notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    owners: text('owners').array().notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** What a document of the collection takes when its header names no classification. Null when the collection sets none. */
    defaultClassification: text('default_classification', { enum: classifications }),
    labels: jsonb('labels').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // For good, an archived collection included: the slug of a collection is never reused.
    uniqueIndex('collections_kind_slug_key').on(table.kind, table.slug),
  ],
)
