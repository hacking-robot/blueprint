import { sql } from 'drizzle-orm'
import {
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { chunkSources, linkKinds, targetKinds } from '../../../domain/derived'
import { assets } from './assets'
import { documents } from './documents'

/**
 * What the indexer derives from a document (architecture.md, section 5.1 and
 * 6.3): its outline, its links and its chunks. The tables hold the revision
 * that was indexed last, and every indexing replaces all the rows of the
 * document in one transaction.
 *
 * A reader never takes a row of a revision the document has left: search
 * asks that `revision` equals `documents.current_revision` (FR-I4). The rows
 * of the revision before stay in the tables only until the next indexing
 * replaces them.
 *
 * The rows exist only because the document does: when a purge removes a
 * document (R2.10), its derived rows go with it.
 */

/** A `tsvector` column: PostgreSQL's own index of the words of a text, with a weight for each. It comes back as the text PostgreSQL prints it as. */
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' })

/** The reference to a document that the row is derived from. */
const ofDocument = () =>
  uuid('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' })

export const documentSections = pgTable(
  'document_sections',
  {
    documentId: ofDocument(),
    /** The revision of the document the outline was read from. */
    revision: integer('revision').notNull(),
    /** The place of the heading in the document, from 1. */
    ord: integer('ord').notNull(),
    depth: integer('depth').notNull(),
    headingText: text('heading_text').notNull(),
    /** The anchor GitHub gives the heading. A heading that repeats an earlier one gets a number after it. */
    slug: text('slug').notNull(),
    /** Byte offsets in the stored file: the start of the heading, and the start of the next heading of its level or above, or the end of the file. */
    startOffset: integer('start_offset').notNull(),
    endOffset: integer('end_offset').notNull(),
  },
  (table) => [primaryKey({ columns: [table.documentId, table.ord] })],
)

export const documentChunks = pgTable(
  'document_chunks',
  {
    /** `<document id>:<revision>:<ord>` (architecture.md, section 5.2). */
    id: text('id').notNull(),
    documentId: ofDocument(),
    revision: integer('revision').notNull(),
    /** The place of the chunk in the document, from 1. */
    ord: integer('ord').notNull(),
    /** The section the chunk stands in: `document_sections.ord` of the same document. Null before the first heading. */
    sectionOrd: integer('section_ord'),
    /** The headings above the chunk, outermost first. Empty before the first heading. */
    headingPath: text('heading_path').notNull(),
    /** The text without the markup. Empty for a chunk that holds the title and the summary alone. */
    text: text('text').notNull(),
    tokenCount: integer('token_count').notNull(),
    source: text('source', { enum: chunkSources }).notNull(),
    /**
     * The words of the chunk with a weight for each (D-08): the title of the
     * document as A, its summary and the heading path as B, and the text as
     * C. It is computed by PostgreSQL when the row is written, with the
     * text-search configuration of the document's language, and it is never
     * updated afterwards.
     */
    searchVector: tsvector('search_vector').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.ord] }),
    uniqueIndex('document_chunks_id_key').on(table.id),
    // Keyword search asks for the chunks whose vector matches a query (R1.10).
    index('document_chunks_search_idx').using('gin', table.searchVector),
  ],
)

export const documentLinks = pgTable(
  'document_links',
  {
    documentId: ofDocument(),
    revision: integer('revision').notNull(),
    /** The place of the reference in the document, from 1. */
    ord: integer('ord').notNull(),
    kind: text('kind', { enum: linkKinds }).notNull(),
    /** The target as the file writes it. */
    rawTarget: text('raw_target').notNull(),
    /** The target as the parser reads it: character references and backslash escapes decoded. */
    target: text('target').notNull(),
    targetKind: text('target_kind', { enum: targetKinds }).notNull(),
    /** What follows the first `#` of the target. Null when it has none. */
    fragment: text('fragment'),
    /**
     * The document the target named when the row was written: it is looked up
     * once, at indexing, by its id, by its path or by a path it had before.
     * When that document is purged the reference becomes one that resolves to
     * nothing (R2.10); a document that is only deleted keeps its row, and a
     * reader of the links asks whether it is live.
     */
    resolvedDocumentId: uuid('resolved_document_id').references(() => documents.id, {
      onDelete: 'set null',
    }),
    /**
     * The live asset of this document that the target named, looked up before
     * document paths when indexing and kept in sync when the document's assets
     * change (R1.12; architecture.md, section 6.4). Soft-deleted assets keep
     * their row and readers check liveness; purged assets clear this column.
     */
    resolvedAssetId: uuid('resolved_asset_id').references(() => assets.id, {
      onDelete: 'set null',
    }),
    /** Byte offsets of the target in the stored file: where it starts, and one past where it ends. */
    startOffset: integer('start_offset').notNull(),
    endOffset: integer('end_offset').notNull(),
    /** The line and the column of the target in the file, from 1. */
    line: integer('line').notNull(),
    column: integer('column').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.ord] }),
    index('document_links_resolved_asset_idx')
      .on(table.resolvedAssetId)
      .where(sql`${table.resolvedAssetId} is not null`),
  ],
)

export type DocumentSectionRow = typeof documentSections.$inferSelect
export type DocumentChunkRow = typeof documentChunks.$inferSelect
export type DocumentLinkRow = typeof documentLinks.$inferSelect
