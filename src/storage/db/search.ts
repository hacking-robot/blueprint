import { inArray, type SQL, sql } from 'drizzle-orm'
import type { ChunkSource } from '../../domain/derived'
import {
  type HeadlineSentinels,
  MAX_SNIPPETS_PER_DOCUMENT,
  type SearchPosition,
  type SnippetCandidate,
} from '../../domain/search'
import { type DocumentRecord, toDocumentRecord } from './documents'
import type { Executor } from './index'
import { type ListingWhere, listingConditions } from './listing'
import { documentChunks, documents } from './schema'

/**
 * Keyword search queries in PostgreSQL (prd.md, FR-S1, FR-S4, FR-I4;
 * architecture.md, D-08, section 7 and section 9.4).
 *
 * Each document's `document_chunks.search_vector` was built with `'english'`
 * when its `language` begins with `en` and `'simple'` otherwise
 * (`textSearchConfig` in `src/domain/derived.ts`). The CTE runs one branch per
 * configuration via `UNION ALL`, so PostgreSQL uses the GIN index
 * (`document_chunks_search_idx`) on each branch directly.
 *
 * Statements are built apart from execution so tests can inspect their plans
 * with `EXPLAIN`.
 */

/** One document that matched a keyword query, with its best chunk score and update time. */
export interface RankedDocumentHit {
  readonly documentId: string
  readonly score: number
  readonly updatedAt: Date
}

/** Input to a keyword search page query. */
export interface KeywordSearchPage {
  /** Trimmed web-search query. */
  readonly query: string
  readonly where: ListingWhere
  readonly position: SearchPosition | undefined
  /** Maximum rows to return (callers pass `limit + 1` to detect a next page). */
  readonly limit: number
}

/**
 * The shared CTE of matching chunks of current, live documents across both
 * text-search configurations (`english` and `simple`).
 *
 * Every filter of `listingConditions` applies to `documents`, and deleted
 * documents or stale revisions (`document_chunks.revision <> current_revision`
 * or `indexed_revision <> current_revision`) are never matched (FR-S4, FR-I4).
 */
function matchedChunksCte(query: string, where: ListingWhere): SQL {
  const conditions = listingConditions(where)
  return sql`matched_chunks AS (
    SELECT
      document_chunks.document_id,
      documents.updated_at,
      ts_rank_cd(
        document_chunks.search_vector,
        websearch_to_tsquery('english', ${query})
      )::double precision AS chunk_score
    FROM document_chunks
    INNER JOIN documents ON documents.id = document_chunks.document_id
    WHERE documents.deleted_at IS NULL
      AND document_chunks.revision = documents.current_revision
      AND documents.indexed_revision = documents.current_revision
      AND lower(split_part(documents.language, '-', 1)) = 'en'
      AND document_chunks.search_vector @@ websearch_to_tsquery('english', ${query})
      AND (${conditions})
    UNION ALL
    SELECT
      document_chunks.document_id,
      documents.updated_at,
      ts_rank_cd(
        document_chunks.search_vector,
        websearch_to_tsquery('simple', ${query})
      )::double precision AS chunk_score
    FROM document_chunks
    INNER JOIN documents ON documents.id = document_chunks.document_id
    WHERE documents.deleted_at IS NULL
      AND document_chunks.revision = documents.current_revision
      AND documents.indexed_revision = documents.current_revision
      AND lower(split_part(documents.language, '-', 1)) <> 'en'
      AND document_chunks.search_vector @@ websearch_to_tsquery('simple', ${query})
      AND (${conditions})
  )`
}

/**
 * The SQL statement for one ranked page of matching documents, ordered by
 * `score DESC, updated_at DESC, document_id DESC`. Exported so tests can run
 * `EXPLAIN` on the exact statement the service executes.
 */
export function searchDocumentsStatement(page: KeywordSearchPage): SQL {
  const after =
    page.position === undefined
      ? sql`true`
      : sql`row(score, updated_at, document_id) < row(${page.position.score}::double precision, ${page.position.updatedAt}::timestamptz, ${page.position.id}::uuid)`
  return sql`WITH ${matchedChunksCte(page.query, page.where)},
    ranked_docs AS (
      SELECT
        document_id,
        max(chunk_score) AS score,
        updated_at
      FROM matched_chunks
      GROUP BY document_id, updated_at
    )
    SELECT document_id, score, updated_at
    FROM ranked_docs
    WHERE ${after}
    ORDER BY score DESC, updated_at DESC, document_id DESC
    LIMIT ${page.limit}`
}

/** The SQL statement for the total number of distinct documents matching a keyword query. */
export function countSearchStatement(query: string, where: ListingWhere): SQL {
  return sql`WITH ${matchedChunksCte(query, where)}
    SELECT count(DISTINCT document_id)::int AS count
    FROM matched_chunks`
}

/** Runs one page of ranked keyword search, returning up to `page.limit` document hits. */
export async function searchDocuments(
  db: Executor,
  page: KeywordSearchPage,
): Promise<RankedDocumentHit[]> {
  const result = await db.execute(searchDocumentsStatement(page))
  return result.rows.map((row) => {
    const r = row as { document_id: string; score: number | string; updated_at: Date | string }
    return {
      documentId: r.document_id,
      score: Number(r.score),
      updatedAt: r.updated_at instanceof Date ? r.updated_at : new Date(r.updated_at),
    }
  })
}

/** Counts how many distinct documents match a keyword query and filters. */
export async function countSearchDocuments(
  db: Executor,
  query: string,
  where: ListingWhere,
): Promise<number> {
  const result = await db.execute(countSearchStatement(query, where))
  const row = result.rows[0] as { count: number | string } | undefined
  return row === undefined ? 0 : Number(row.count)
}

/** Loads full document records for the winning ids of a search page. */
export async function loadDocumentsByIds(
  db: Executor,
  ids: readonly string[],
): Promise<Map<string, DocumentRecord>> {
  const byId = new Map<string, DocumentRecord>()
  if (ids.length === 0) return byId
  const rows = await db
    .select()
    .from(documents)
    .where(inArray(documents.id, [...ids]))
  for (const row of rows) byId.set(row.id, toDocumentRecord(row))
  return byId
}

/**
 * Loads the top matching chunks (up to `MAX_SNIPPETS_PER_DOCUMENT` per
 * document) for the documents on the current page, with `ts_headline` computed
 * using per-request alphanumeric sentinels.
 *
 * `ts_headline` runs only on the returned page (at most `3 * limit` chunks),
 * never across the full match set.
 */
export async function loadSearchSnippets(
  db: Executor,
  documentIds: readonly string[],
  query: string,
  sentinels: HeadlineSentinels,
): Promise<Map<string, SnippetCandidate[]>> {
  const byDocument = new Map<string, SnippetCandidate[]>()
  if (documentIds.length === 0) return byDocument

  const textOptions = `StartSel=${sentinels.start}, StopSel=${sentinels.stop}, MaxFragments=2, MaxWords=30, MinWords=15, ShortWord=0, FragmentDelimiter=" … "`
  const shortOptions = `StartSel=${sentinels.start}, StopSel=${sentinels.stop}, HighlightAll=true`

  const statement = sql`WITH page_chunks AS (
    SELECT
      document_chunks.document_id,
      document_chunks.ord,
      document_chunks.section_ord,
      document_chunks.heading_path,
      document_chunks.text,
      document_chunks.source,
      documents.title,
      documents.summary,
      CASE
        WHEN lower(split_part(documents.language, '-', 1)) = 'en' THEN 'english'
        ELSE 'simple'
      END AS cfg,
      CASE
        WHEN lower(split_part(documents.language, '-', 1)) = 'en'
        THEN ts_rank_cd(
          document_chunks.search_vector,
          websearch_to_tsquery('english', ${query})
        )::double precision
        ELSE ts_rank_cd(
          document_chunks.search_vector,
          websearch_to_tsquery('simple', ${query})
        )::double precision
      END AS chunk_score
    FROM document_chunks
    INNER JOIN documents ON documents.id = document_chunks.document_id
    WHERE ${inArray(documentChunks.documentId, [...documentIds])}
      AND document_chunks.revision = documents.current_revision
      AND documents.indexed_revision = documents.current_revision
      AND documents.deleted_at IS NULL
      AND (
        (
          lower(split_part(documents.language, '-', 1)) = 'en'
          AND document_chunks.search_vector @@ websearch_to_tsquery('english', ${query})
        )
        OR (
          lower(split_part(documents.language, '-', 1)) <> 'en'
          AND document_chunks.search_vector @@ websearch_to_tsquery('simple', ${query})
        )
      )
  ),
  top_chunks AS (
    SELECT
      *,
      row_number() OVER (PARTITION BY document_id ORDER BY chunk_score DESC, ord ASC) AS rn
    FROM page_chunks
  )
  SELECT
    document_id,
    ord,
    section_ord,
    heading_path,
    text,
    source,
    title,
    summary,
    CASE
      WHEN text <> ''
      THEN ts_headline(cfg::regconfig, text, websearch_to_tsquery(cfg::regconfig, ${query}), ${textOptions})
      ELSE ''
    END AS text_hl,
    CASE
      WHEN heading_path <> ''
      THEN ts_headline(cfg::regconfig, heading_path, websearch_to_tsquery(cfg::regconfig, ${query}), ${shortOptions})
      ELSE ''
    END AS heading_hl,
    CASE
      WHEN rn = 1 AND coalesce(summary, '') <> ''
      THEN ts_headline(cfg::regconfig, summary, websearch_to_tsquery(cfg::regconfig, ${query}), ${shortOptions})
      ELSE ''
    END AS summary_hl,
    CASE
      WHEN rn = 1
      THEN ts_headline(cfg::regconfig, title, websearch_to_tsquery(cfg::regconfig, ${query}), ${shortOptions})
      ELSE ''
    END AS title_hl
  FROM top_chunks
  WHERE rn <= ${MAX_SNIPPETS_PER_DOCUMENT}
  ORDER BY document_id, rn`

  const result = await db.execute(statement)
  for (const row of result.rows) {
    const r = row as {
      document_id: string
      ord: number | string
      section_ord: number | string | null
      heading_path: string
      text: string
      source: ChunkSource
      title: string
      summary: string | null
      text_hl: string
      heading_hl: string
      summary_hl: string
      title_hl: string
    }
    const candidate: SnippetCandidate = {
      ord: Number(r.ord),
      sectionOrd: r.section_ord === null ? null : Number(r.section_ord),
      headingPath: r.heading_path,
      text: r.text,
      source: r.source,
      title: r.title,
      summary: r.summary,
      textHl: r.text_hl,
      headingHl: r.heading_hl,
      summaryHl: r.summary_hl,
      titleHl: r.title_hl,
    }
    const list = byDocument.get(r.document_id) ?? []
    list.push(candidate)
    byDocument.set(r.document_id, list)
  }
  return byDocument
}
