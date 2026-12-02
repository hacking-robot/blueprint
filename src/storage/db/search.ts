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
import {
  clauseText,
  eitherOf,
  forbiddenText,
  highlightTermGuards,
  type ParsedTerms,
  parseWebsearchTsquery,
  sameParsedTerms,
  scoredClauseGroups,
  uniqueClauses,
} from './tsquery'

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

/**
 * The terms of a query, as the store reads them for each text-search
 * configuration (`parseWebsearchTsquery`). The configuration of a document
 * decides which one asks about it (D-08).
 */
export interface QueryTerms {
  readonly english: ParsedTerms
  readonly simple: ParsedTerms
}

/** Input to a keyword search page query. */
export interface KeywordSearchPage {
  /** The terms of the query, read once per request by the service. */
  readonly terms: QueryTerms
  readonly where: ListingWhere
  readonly position: SearchPosition | undefined
  /** Maximum rows to return (callers pass `limit + 1` to detect a next page). */
  readonly limit: number
}

/** Which of the two configurations a document is indexed with, as the store names it. */
const CONFIG = sql<string>`lower(split_part(${documents.language}, '-', 1))`

/**
 * The condition of a chunk that matches one configuration of the terms
 * (architecture.md, section 9.4): at least one clause holds of the document
 * through this chunk.
 *
 * Each clause is asked as PostgreSQL reads it. Its positive terms are asked of
 * the chunk, as a tsquery built from its terms and sent as one parameter; its
 * negated terms are not asked of the chunk but of the document: the clause
 * excludes a document when any of its chunks holds a forbidden term, which a
 * chunk that holds none of them cannot say. Before the review of R1.10 the
 * negation was asked of each chunk alone, and `reconciliation -fraud` returned
 * a document whose second chunk said `fraud`. Before the second review every
 * exclusion of the query was asked of every clause, so `a -x or b` found no
 * document that said `b` and `x`, although its second clause forbids nothing:
 * PostgreSQL finds it.
 *
 * A clause of exclusions alone asks for nothing: then every chunk of a
 * document that holds none of its forbidden terms matches, at the score 0
 * that `ts_rank_cd` gives a negation. A query that neither asks for nor
 * forbids anything, as a stopword of English alone (`before`), matches
 * nothing: before this was told apart, it matched every chunk (found by the
 * integration tests of R1.10 in its review).
 */
/**
 * Anti-join asking whether no current chunk of a document holds any term of
 * `forbidden`. Written out with `as "excluded"`: Drizzle's `alias()` renders
 * as the bare name in a `from` written with `sql`, which names a table that
 * does not exist (found by the review of R1.10).
 */
function notExcluded(forbidden: string, docId: SQL, revision: SQL): SQL {
  return sql`not exists (
    select 1 from "document_chunks" as "excluded"
    where "excluded"."document_id" = ${docId}
      and "excluded"."revision" = ${revision}
      and "excluded"."search_vector" @@ ${forbidden}::tsquery
  )`
}

/** At least one exclusion list of a group does not match any chunk of the document. */
function anyNotExcluded(
  [first, ...rest]: readonly [string, ...string[]],
  docId: SQL,
  revision: SQL,
): SQL {
  const head = notExcluded(first, docId, revision)
  if (rest.length === 0) return head
  return sql`(${sql.join([head, ...rest.map((f) => notExcluded(f, docId, revision))], sql.raw(' or '))})`
}

function matchesOf(terms: ParsedTerms): SQL {
  const ofClause = uniqueClauses(terms).map((clause) => {
    const positive = clauseText(clause)
    const forbidden = forbiddenText(clause)
    const asks =
      positive === '' ? sql`true` : sql`(${documentChunks.searchVector} @@ ${positive}::tsquery)`
    if (forbidden === '') return asks
    return sql`(${asks} and ${notExcluded(forbidden, sql`${documents.id}`, sql`${documents.currentRevision}`)})`
  })
  const [first, ...rest] = ofClause
  if (first === undefined) return sql`false`
  return rest.length === 0 ? first : sql`(${sql.join([first, ...rest], sql.raw(' or '))})`
}

/**
 * The shared CTE of matching chunks of current, live documents across both
 * text-search configurations (`english` and `simple`).
 *
 * Every filter of `listingConditions` applies to `documents`, and deleted
 * documents or stale revisions (`document_chunks.revision <> current_revision`
 * or `indexed_revision <> current_revision`) are never matched (FR-S4, FR-I4).
 *
 * When `includeScore` is `false` (for `countSearchStatement`), `chunk_score`
 * is omitted altogether so the count query computes no `ts_rank_cd` and emits
 * no scoring exclusion subplans.
 */
function matchedChunksCte(terms: QueryTerms, where: ListingWhere, includeScore: boolean): SQL {
  const conditions = listingConditions(where)
  const branch = (parsed: ParsedTerms, test?: SQL) => {
    const projection = includeScore
      ? sql`${documentChunks.documentId} as document_id,
      ${documents.updatedAt} as updated_at,
      ${chunkScoreOf(parsed)}::double precision AS chunk_score`
      : sql`${documentChunks.documentId} as document_id`
    const configCheck = test === undefined ? sql`` : sql`AND ${test}`
    return sql`
    SELECT
      ${projection}
    FROM ${documentChunks}
    INNER JOIN ${documents} ON ${documents.id} = ${documentChunks.documentId}
    WHERE ${documents.deletedAt} IS NULL
      AND ${documentChunks.revision} = ${documents.currentRevision}
      AND ${documents.indexedRevision} = ${documents.currentRevision}
      ${configCheck}
      AND (${conditions})
      AND ${matchesOf(parsed)}`
  }
  // When `english` and `simple` parse to identical predicates (for example `postgresql -rollback`),
  // both language partitions run the exact same match and score expressions. Collapsing to one
  // branch avoids scanning twice and drops `lower(split_part(language, '-', 1))`, which PostgreSQL
  // otherwise underestimates at ~0.5% selectivity. `OFFSET 0` on scored queries preserves the
  // projection barrier that `UNION ALL` gave so `ts_rank_cd` is evaluated before `Sort` (sorting
  // 32-byte rows in memory instead of 400-byte tsvectors on disk).
  if (sameParsedTerms(terms.english, terms.simple)) {
    return sql`matched_chunks AS (
      ${branch(terms.english)}
      ${includeScore ? sql`OFFSET 0` : sql``}
    )`
  }
  return sql`matched_chunks AS (
    ${branch(terms.english, sql`${CONFIG} = 'en'`)}
    UNION ALL
    ${branch(terms.simple, sql`${CONFIG} <> 'en'`)}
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
  return sql`WITH ${matchedChunksCte(page.terms, page.where, true)},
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

/**
 * The SQL statement for the total number of distinct documents matching a
 * keyword query. It asks for the same chunks and scores nothing, since only
 * the documents are counted.
 */
export function countSearchStatement(terms: QueryTerms, where: ListingWhere): SQL {
  return sql`WITH ${matchedChunksCte(terms, where, false)}
    SELECT count(DISTINCT document_id)::int AS count
    FROM matched_chunks`
}

/** Runs one ranked page of keyword search, returning up to `page.limit` document hits. */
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
  terms: QueryTerms,
  where: ListingWhere,
): Promise<number> {
  const result = await db.execute(countSearchStatement(terms, where))
  const row = result.rows[0] as { count: number | string } | undefined
  return row === undefined ? 0 : Number(row.count)
}

/** Reads the terms of a query as the store sees them under each configuration. */
export async function readQueryTerms(db: Executor, query: string): Promise<QueryTerms> {
  const result = await db.execute(sql`select
    websearch_to_tsquery('english', ${query})::text as english,
    websearch_to_tsquery('simple', ${query})::text as simple`)
  const row = result.rows[0] as { english: string; simple: string } | undefined
  if (row === undefined) throw new Error('Reading the terms of a query returned no row')
  const english = parseWebsearchTsquery(row.english)
  const simple = parseWebsearchTsquery(row.simple)
  if (english === undefined || simple === undefined) {
    throw new Error('A tsquery the store printed could not be read')
  }
  return { english, simple }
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
 * The tsquery expression that `ts_headline` highlights a chunk with under one
 * configuration: a flat disjunction of the positive terms (bounded by
 * `MAX_QUERY_TERMS`, so `ts_headline` stays under a millisecond instead of
 * growing with the clauses, as found in the second review of R1.10).
 *
 * When a multi-clause query has positive terms that appear only inside
 * excluded clauses (for example `alpha -xeno OR beta` or `alpha -xeno OR
 * -zeta`), each such term is included only when at least one of its clauses'
 * exclusions holds on the document (`top_chunks.document_id` /
 * `top_chunks.current_revision`). Otherwise — for every single-clause query
 * and every query without exclusions — the expression is a single static
 * `::tsquery` parameter with no extra subqueries.
 */
function highlightQueryOf(parsed: ParsedTerms): SQL {
  const guards = highlightTermGuards(parsed)
  if (guards.every((guard) => guard.forbidden === undefined)) {
    return sql`${eitherOf(parsed.positive)}::tsquery`
  }
  const docId = sql`top_chunks.document_id`
  const revision = sql`top_chunks.current_revision`
  const entries = guards.map((guard) =>
    guard.forbidden === undefined
      ? sql`${guard.text}::text`
      : sql`case when ${anyNotExcluded(guard.forbidden, docId, revision)} then ${guard.text}::text end`,
  )
  return sql`coalesce(array_to_string(array_remove(ARRAY[${sql.join(entries, sql.raw(', '))}], NULL), ' | '), '')::tsquery`
}

/**
 * The clauses a chunk is scored by, each distinct positive conjunction once:
 * one `ts_rank_cd` for each, the best winning. When a clause carries
 * exclusions in a multi-clause query (for example `alpha -xeno OR beta` or
 * `alpha -xeno OR -zeta`), its `ts_rank_cd` contributes only when its own
 * exclusion holds on the document, so an excluded clause never outranks or
 * scores a document that matched only through another clause.
 */
function chunkScoreOf(parsed: ParsedTerms): SQL {
  const docId = sql`${documents.id}`
  const revision = sql`${documents.currentRevision}`
  const scored = scoredClauseGroups(parsed).map((group) =>
    group.forbidden === undefined
      ? sql`ts_rank_cd(${documentChunks.searchVector}, ${group.text}::tsquery)`
      : sql`case when (${documentChunks.searchVector} @@ ${group.text}::tsquery) and ${anyNotExcluded(group.forbidden, docId, revision)} then ts_rank_cd(${documentChunks.searchVector}, ${group.text}::tsquery) else 0::double precision end`,
  )
  return scored.length === 0
    ? sql`0::double precision`
    : sql`greatest(${sql.join(scored, sql.raw(', '))})`
}

/**
 * Loads the top matching chunks (up to `MAX_SNIPPETS_PER_DOCUMENT` per
 * document) for the documents on the current page, with `ts_headline`
 * computed using per-request sentinels.
 *
 * It asks for the same chunks the page asked for: the positive clauses of the
 * chunk, and the forbidden terms of the document. `ts_headline` runs only on
 * the returned page (at most `3 * limit` chunks), never across the full match
 * set.
 *
 * `ts_headline` is given the text with each `<` followed by a marker of its
 * own (the shield, below): the parser of PostgreSQL reads what stands between
 * two `<...>` as a tag of HTML or SGML and drops it from a headline, so
 * `Promise<Document>` came back as `Promise` and `Bearer <token>` as `Bearer`
 * (found in the review of R1.10). With the marker the `<` is read as the
 * punctuation it is in a file of Markdown, and the text comes back whole. The
 * markers are taken off afterwards, outside the store, by the service.
 */
export async function loadSearchSnippets(
  db: Executor,
  documentIds: readonly string[],
  terms: QueryTerms,
  sentinels: HeadlineSentinels,
): Promise<Map<string, SnippetCandidate[]>> {
  const byDocument = new Map<string, SnippetCandidate[]>()
  if (documentIds.length === 0) return byDocument

  const textOptions = `StartSel=${sentinels.start}, StopSel=${sentinels.stop}, MaxFragments=2, MaxWords=30, MinWords=15, ShortWord=0, FragmentDelimiter=" … "`
  const shortOptions = `StartSel=${sentinels.start}, StopSel=${sentinels.stop}, HighlightAll=true`
  // The configuration of a row decides its tsquery, so both are sent and the store picks per row. Read from the `cfg` the CTE computed: the last select reads the CTE, where `documents` is no longer in scope, and asking it for the language again was `missing FROM-clause entry for table "documents"` (the review of R1.10).
  const queryOfRow = sql`case when cfg = 'english' then ${highlightQueryOf(terms.english)} else ${highlightQueryOf(terms.simple)} end`
  const score = sql`case when ${CONFIG} = 'en' then ${chunkScoreOf(
    terms.english,
  )} else ${chunkScoreOf(terms.simple)} end`
  // The shield. A `<` that the file holds is followed by a marker, a control character the parser reads as a word, so the `<` is punctuation and not the start of a tag. A control character the file itself holds is given a marker of its own first, so that taking the markers off afterwards cannot take a `<` of the file with it or leave a marker behind.
  const shielded = (column: SQL) =>
    sql`replace(replace(${column}, chr(1), chr(1) || chr(2)), '<', '<' || chr(1) || chr(3))`
  // The options of a headline are a string literal in the statement and not a parameter: PostgreSQL reads the fourth argument of `ts_headline` as a literal only. It is written here from the service's own words and the sentinels of the request, which are alphanumeric and made by the service, so nothing a client sends reaches the statement as text.
  const literal = (text: string) => sql.raw(`'${text.replaceAll("'", "''")}'`)
  const headline = (column: SQL, options: string) =>
    sql`ts_headline(cfg::regconfig, ${shielded(column)}, ${queryOfRow}, ${literal(options)})`

  const statement = sql`WITH page_chunks AS (
    SELECT
      document_chunks.document_id,
      documents.current_revision,
      document_chunks.ord,
      document_chunks.section_ord,
      document_chunks.heading_path,
      document_chunks.text,
      document_chunks.source,
      documents.title,
      documents.summary,
      CASE WHEN ${CONFIG} = 'en' THEN 'english' ELSE 'simple' END AS cfg,
      ${score}::double precision AS chunk_score
    FROM document_chunks
    INNER JOIN documents ON documents.id = document_chunks.document_id
    WHERE ${inArray(documentChunks.documentId, [...documentIds])}
      AND document_chunks.revision = documents.current_revision
      AND documents.indexed_revision = documents.current_revision
      AND documents.deleted_at IS NULL
      AND (
        (${CONFIG} = 'en' AND ${matchesOf(terms.english)})
        OR (${CONFIG} <> 'en' AND ${matchesOf(terms.simple)})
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
    CASE WHEN text <> '' THEN ${headline(sql`text`, textOptions)} ELSE '' END AS text_hl,
    CASE
      WHEN heading_path <> '' THEN ${headline(sql`heading_path`, shortOptions)}
      ELSE ''
    END AS heading_hl,
    CASE
      WHEN rn = 1 AND coalesce(summary, '') <> '' THEN ${headline(sql`summary`, shortOptions)}
      ELSE ''
    END AS summary_hl,
    CASE WHEN rn = 1 THEN ${headline(sql`title`, shortOptions)} ELSE '' END AS title_hl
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
