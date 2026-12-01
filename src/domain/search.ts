import { z } from 'zod'
import type { Status } from '../markdown/header/schema'
import { cursorOf, valueInCursor } from './cursor'
import { type ChunkSource, chunkSources } from './derived'
import { type DocumentView, documentSchema } from './documents'
import {
  filtersAgree,
  flag,
  type ListingFilter,
  listingFilterIn,
  listingParameters,
  MAX_CURSOR_LENGTH,
  repeatedIn,
  showing,
  timeOfACursor,
} from './listing'
import { storable } from './text'

/**
 * Keyword search (prd.md, FR-S1, FR-S4, FR-S7, FR-I4; architecture.md, D-08,
 * section 7 and section 9.4): what `GET /v1/search` is asked, how the answers
 * look, how a page cursor is checked, and how `ts_headline` output becomes
 * HTML-safe `<mark>` snippets.
 *
 * Like the schemas of a document and of listing, this module depends on nothing
 * but Zod and the other domain modules, so the portal can share it.
 */

// ---- Constants ----

/** Search modes supported in this release. R2 widens this list with `semantic` and `hybrid`. */
export const searchModes = ['keyword'] as const
export type SearchMode = (typeof searchModes)[number]

/** Convenience lifecycle filter values (prd.md, section 7.5; architecture.md, section 7). */
export const lifecycles = ['active', 'all'] as const
export type LifecycleFilter = (typeof lifecycles)[number]

/** Statuses selected by `lifecycle=active`: excludes rejected, withdrawn, superseded and deprecated. */
export const activeStatuses = [
  'draft',
  'in-review',
  'approved',
] as const satisfies readonly Status[]

/** The most characters a search query may have. Bounds PostgreSQL query and headline work. */
export const MAX_QUERY_LENGTH = 500

/**
 * The most terms a query may hold, as the store reads it under one
 * text-search configuration, a phrase counted by its words (architecture.md,
 * section 9.4). PostgreSQL's `ts_rank_cd` takes a time that grows with the
 * square of the width of the tsquery, so a query of 500 characters packed
 * with distinct words burned the CPU of the store: 2.2 s for one of 243 terms
 * against a single document of 50 KB, in the ranking and again in the
 * highlighting (the review of R1.10).
 */
export const MAX_QUERY_TERMS = 40

export const TOO_MANY_QUERY_TERMS = `has more than ${MAX_QUERY_TERMS} terms, a phrase counted by its words. Send fewer`

/**
 * The most terms a query may ask the store to rank: the terms of every clause
 * that asks for something, added over the clauses, a clause that repeats
 * counted once. A chunk is scored by one `ts_rank_cd` for each clause, and the
 * time of each grows with the square of the width of its tsquery, so a query
 * within `MAX_QUERY_TERMS` over all was still more work than one at it: 66
 * clauses of two words made of 12 words were 132 terms to rank (the second
 * review of R1.10).
 */
export const MAX_RANKED_QUERY_TERMS = 60

export const TOO_MANY_RANKED_QUERY_TERMS = `asks for its terms in more combinations than the store ranks: more than ${MAX_RANKED_QUERY_TERMS} terms over all its or-clauses. Send fewer`

/** How many matching documents a search page holds by default, and at most. */
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 100

/** How many matching excerpts are returned per document, at most. */
export const MAX_SNIPPETS_PER_DOCUMENT = 3

/** Maximum length of a fallback snippet when no highlight was produced (for example, a negation-only query). */
export const MAX_FALLBACK_SNIPPET_LENGTH = 240

// ---- Query parameters ----

/** Web search query: plain words, quoted phrases, `or`, and `-excluded`. */
export const searchQueryParameter = storable(
  z
    .string()
    .max(MAX_QUERY_LENGTH, `is longer than ${MAX_QUERY_LENGTH} characters`)
    .check((ctx) => {
      if (ctx.value.trim() === '') {
        ctx.issues.push({ code: 'custom', input: ctx.value, message: 'is empty' })
      }
    }),
).describe('The search query, in web search syntax: words, "quoted phrases", or, and -excluded.')

export const searchModeParameter = z
  .enum(searchModes, {
    error: () => 'is not a search mode this release supports. Send keyword, or leave it out',
  })
  .optional()
  .describe('The search mode. Only keyword is available in R1, and is the default.')

export const lifecycleParameter = z
  .enum(lifecycles)
  .optional()
  .describe(
    'Convenience filter on document status: active selects draft, in-review and approved; all searches every status. Defaults to active when status is not sent.',
  )

export const searchLimitParameter = z.coerce
  .number()
  .int('must be a whole number')
  .min(1, 'must be 1 or more')
  .max(MAX_SEARCH_LIMIT, `may be at most ${MAX_SEARCH_LIMIT}`)
  .optional()
  .describe(
    `How many matching documents to return. ${DEFAULT_SEARCH_LIMIT} when left out; ${MAX_SEARCH_LIMIT} at most.`,
  )

export const searchCursorParameter = z
  .string()
  .min(1, 'is empty')
  .max(MAX_CURSOR_LENGTH, `is longer than ${MAX_CURSOR_LENGTH} characters`)
  .optional()
  .describe(
    'Where a page ended, as the answer gave it in next_cursor. Send it with the same q and mode. A first page sends none.',
  )

/**
 * Everything `GET /v1/search` reads: the search query, mode, lifecycle, the
 * listing filters (without `include_deleted` or `only_deleted`, since search
 * never returns deleted documents: FR-S4), and pagination.
 */
export const searchQuery = z
  .strictObject({
    q: searchQueryParameter,
    mode: searchModeParameter,
    lifecycle: lifecycleParameter,
    collection: listingParameters.collection,
    path: listingParameters.path,
    type: listingParameters.type,
    status: listingParameters.status,
    stage: listingParameters.stage,
    owner: listingParameters.owner,
    tag: listingParameters.tag,
    label: listingParameters.label,
    classification: listingParameters.classification,
    milestone: listingParameters.milestone,
    updated_after: listingParameters.updated_after,
    updated_before: listingParameters.updated_before,
    limit: searchLimitParameter,
    cursor: searchCursorParameter,
    count: flag
      .optional()
      .describe(
        'true for the answer to say how many documents match the query and filters, across all pages.',
      ),
  })
  .check(filtersAgree)
  .meta({ ref: 'SearchQuery' })

export type SearchQuery = z.output<typeof searchQuery>

/** The parameters of `GET /v1/search` a client may send more than once; every other one is read once. */
export const searchMayRepeat: readonly string[] = repeatedIn(searchQuery)

/** The examples of the parameters of `GET /v1/search`, one for each parameter the reference shows. */
export type SearchExamples = Partial<Record<keyof typeof searchQuery.shape, unknown>>

/** `GET /v1/search` as a route validates it, with an example on each parameter. */
export const searchQueryShowing = (examples: SearchExamples) =>
  showing(searchQuery, examples, [filtersAgree])

const ACTIVE_SET: ReadonlySet<Status> = new Set(activeStatuses)

/**
 * Converts a validated search query into the listing filter that the store
 * applies (FR-S4). Deleted documents are always excluded, and `text` is left
 * unset because `q` drives full-text search rather than a substring filter.
 *
 * When neither `lifecycle` nor `status` is sent, `lifecycle=active` applies
 * (`draft`, `in-review`, `approved`). Sending `status` explicitly overrides
 * the default unless `lifecycle=active` was also sent explicitly, in which
 * case both filters apply (intersection).
 */
export function searchFilterIn(query: SearchQuery): ListingFilter {
  const base = listingFilterIn({
    collection: query.collection,
    path: query.path,
    type: query.type,
    status: query.status,
    stage: query.stage,
    owner: query.owner,
    tag: query.tag,
    label: query.label,
    classification: query.classification,
    milestone: query.milestone,
    updated_after: query.updated_after,
    updated_before: query.updated_before,
  })
  const applyActive =
    query.lifecycle === 'active' || (query.lifecycle === undefined && base.statuses === undefined)
  if (!applyActive) return base
  const statuses =
    base.statuses === undefined
      ? [...activeStatuses]
      : base.statuses.filter((status) => ACTIVE_SET.has(status))
  return { ...base, statuses }
}

// ---- The cursor ----

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Where a search page ended: score, update time and id of its last document (all descending). */
export interface SearchPosition {
  readonly score: number
  readonly updatedAt: string
  readonly id: string
}

export const NOT_A_SEARCH_CURSOR =
  'is not a cursor this service gave for this query. Send the next_cursor of an answer as it is, with the same q and mode'

/**
 * The digest a cursor is bound to: the mode and the query as searched, as the
 * store reads them both. A cursor is checked against the query of the request,
 * and binds nothing else.
 *
 * The digest and not the query itself: a query of 500 characters that JSON
 * writes with six characters per control character made a cursor of 4,126,
 * over the 4,096 the route reads, and the next page refused the cursor its own
 * service gave (found in the review of R1.10). A digest is 43 characters
 * whatever the query.
 *
 * The hash of the web platform (`crypto.subtle`), and not of `node:crypto`:
 * the domain modules depend on nothing that a browser lacks, since the portal
 * shares them. It answers a promise, as the web's hash does, so a cursor is
 * made and read by the two functions below, which are given the digest.
 */
export async function searchBinding(mode: SearchMode, query: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${mode}\u0000${query}`)),
  )
  return btoa(String.fromCharCode(...digest))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

/** What a cursor that was made for a request names: its mode, and the digest of its query. */
export interface SearchBinding {
  readonly mode: SearchMode
  readonly q: string
}

/** The binding of a request, to make or to read a cursor with. */
export const searchBindingOf = async (mode: SearchMode, query: string): Promise<SearchBinding> => ({
  mode,
  q: await searchBinding(mode, query),
})

/** Encodes the position of the last document of a search page for the next page. */
export function searchCursorAfter(binding: SearchBinding, last: SearchPosition): string {
  return cursorOf({
    ...binding,
    score: last.score === 0 ? 0 : last.score,
    updated_at: last.updatedAt,
    id: last.id,
  })
}

/**
 * Reads a search cursor against the binding of the request. Returns
 * `undefined` if the cursor is malformed, was made for another query or mode,
 * or carries a value that PostgreSQL cannot safely compare.
 */
export function searchPositionIn(
  cursor: string,
  binding: SearchBinding,
): SearchPosition | undefined {
  const value = valueInCursor(cursor)
  if (value === undefined || value.mode !== binding.mode || value.q !== binding.q) {
    return undefined
  }
  const { score, updated_at: updatedAt, id } = value
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) return undefined
  if (typeof updatedAt !== 'string' || !timeOfACursor(updatedAt)) return undefined
  if (typeof id !== 'string' || !UUID.test(id)) return undefined
  return { score: score === 0 ? 0 : score, updatedAt, id: id.toLowerCase() }
}

// ---- The answers ----

/** One highlighted excerpt from a matching document. */
export const searchSnippetSchema = z
  .object({
    heading_path: z
      .string()
      .describe(
        'The headings above the matching section, outermost first, as Goals › Non-goals. Empty before the first heading or when the excerpt came from the header.',
      ),
    text: z
      .string()
      .describe(
        'An excerpt with matching terms wrapped in `<mark>` and `</mark>`. Literal `&`, `<` and `>` from the document are HTML-escaped.',
      ),
    source: z
      .enum(chunkSources)
      .describe(
        'Where the excerpt came from: document for a section of the file, or header for the title or summary.',
      ),
    section_ord: z
      .number()
      .int()
      .nullable()
      .describe(
        'The section in the document outline that holds this excerpt, from 1. Null before the first heading or when the excerpt came from the header.',
      ),
    chunk_ord: z
      .number()
      .int()
      .describe('The position of the matching chunk in the document, from 1.'),
  })
  .meta({ ref: 'SearchSnippet' })

export type SearchSnippet = z.output<typeof searchSnippetSchema>

/** One matching document with its relevance score and highlighted excerpts. */
export const searchResultSchema = z
  .object({
    document: documentSchema,
    score: z
      .number()
      .describe(
        'Relevance score of the best matching chunk of this document. Higher is closer; compare scores only within one query and mode.',
      ),
    snippets: z
      .array(searchSnippetSchema)
      .min(1)
      .describe(
        'Up to three matching excerpts from the document, best first, each with its heading path and `<mark>` highlights.',
      ),
  })
  .meta({ ref: 'SearchResult' })

export type SearchResult = Omit<z.output<typeof searchResultSchema>, 'document'> & {
  readonly document: DocumentView
}

/** One page of search results. */
export const searchResponseSchema = z
  .object({
    query: z.string().describe('The query as searched, without spaces at its ends.'),
    mode: z.enum(searchModes).describe('The search mode that ran.'),
    results: z
      .array(searchResultSchema)
      .describe(
        'One result per matching document, ordered by score descending, then updated_at descending, then id descending.',
      ),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        'What to send as cursor for the page after, when more results follow. Null after the last.',
      ),
    count: z
      .number()
      .int()
      .nullable()
      .describe(
        'How many documents match the query and filters, across all pages. Null unless count=true was sent.',
      ),
  })
  .meta({ ref: 'SearchResponse' })

export interface SearchResponse {
  readonly query: string
  readonly mode: SearchMode
  readonly results: readonly SearchResult[]
  readonly next_cursor: string | null
  readonly count: number | null
}

// ---- Highlight formatting & snippet selection ----

/** Per-request alphanumeric sentinels passed to PostgreSQL `ts_headline`. */
export interface HeadlineSentinels {
  readonly start: string
  readonly stop: string
}

/**
 * The markers a headline is shielded with, and how they are taken off.
 *
 * The parser of PostgreSQL reads what stands between two `<...>` as a tag of
 * HTML or SGML and drops it from a headline: `Promise<Document>` came back as
 * `Promise` and `Bearer <token>` as `Bearer` (found in the review of R1.10).
 * The store gives `ts_headline` the text with a marker after each `<`, which
 * makes the `<` the punctuation it is in a file of Markdown, and the text
 * comes back whole (`loadSearchSnippets`). The markers are taken off here.
 *
 * Two markers, so that the shield is undone exactly: one follows a `<` of the
 * file and goes with it, and the other stands for a control character the file
 * itself holds (chr(1)), which the store escaped before it shielded, so that
 * taking a marker off cannot take a `<` of the file with it.
 */
/** The marker the store puts after each `<` of the file, so that the parser reads the `<` as punctuation. */
export const MARK_AFTER_LT = '\u0001\u0003'
/** The marker the store puts after each control character the file holds, which stands for it. */
export const MARK_FOR_CONTROL = '\u0001\u0002'

/** Takes the markers off a headline the store shielded, giving the text as the file holds it. */
export function unshield(text: string): string {
  return text.replaceAll(MARK_AFTER_LT, '').replaceAll(MARK_FOR_CONTROL, '\u0001')
}

/** Escapes `&`, `<` and `>` so `<mark>` tags inserted by the service are unambiguous in HTML. */
export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/**
 * Converts a `ts_headline` string carrying per-request sentinels into an
 * HTML-escaped single-line excerpt with `<mark>…</mark>` highlights.
 *
 * The markers of the shield are taken off first: they are control characters,
 * which the collapse of the whitespace below would otherwise read as spaces,
 * and `Promise<Document>` would come back as `Promise Document>` with one
 * gone and the other left.
 */
export function formatHeadline(
  raw: string,
  sentinels: HeadlineSentinels,
): { readonly text: string; readonly matched: boolean } {
  const matched = raw.includes(sentinels.start)
  const collapsed = unshield(raw).replaceAll(/\s+/g, ' ').trim()
  const escaped = escapeHtml(collapsed)
    .replaceAll(sentinels.start, '<mark>')
    .replaceAll(sentinels.stop, '</mark>')
  return { text: escaped, matched }
}

/**
 * Produces a bounded, HTML-escaped excerpt when `ts_headline` matched no term
 * (for example, on a negation-only query such as `-payment`).
 */
export function fallbackSnippet(text: string): string {
  const collapsed = text.replaceAll(/\s+/g, ' ').trim()
  if (collapsed.length <= MAX_FALLBACK_SNIPPET_LENGTH) return escapeHtml(collapsed)
  let end = MAX_FALLBACK_SNIPPET_LENGTH - 1
  // Never cut inside a surrogate pair (an emoji or other supplementary character).
  const code = collapsed.charCodeAt(end)
  if (code >= 0xdc00 && code <= 0xdfff) end -= 1
  const space = collapsed.lastIndexOf(' ', end)
  const cut = space > end - 40 ? space : end
  return `${escapeHtml(collapsed.slice(0, cut).trimEnd())}…`
}

/** One top matching chunk row returned by the database for snippet assembly. */
export interface SnippetCandidate {
  readonly ord: number
  readonly sectionOrd: number | null
  readonly headingPath: string
  readonly text: string
  readonly source: ChunkSource
  readonly title: string
  readonly summary: string | null
  readonly textHl: string
  readonly headingHl: string
  readonly summaryHl: string
  readonly titleHl: string
}

/**
 * Selects up to `MAX_SNIPPETS_PER_DOCUMENT` snippets for one matching document
 * from its top-ranked chunks.
 *
 * For the best chunk, tries the body text first, then its heading path, then
 * the document's summary, then its title, and falls back to an unhighlighted
 * excerpt (needed for negation-only queries like `-word`). Additional chunks
 * are kept only when their own body text or heading path carries a highlight,
 * so a title-only or summary-only match never duplicates header snippets.
 */
export function pickSnippets(
  candidates: readonly SnippetCandidate[],
  sentinels: HeadlineSentinels,
): SearchSnippet[] {
  const first = candidates[0]
  if (first === undefined) return []
  const snippets: SearchSnippet[] = []
  const seen = new Set<string>()
  const add = (snippet: SearchSnippet): void => {
    const key = `${snippet.heading_path}\u0000${snippet.text}`
    if (seen.has(key)) return
    seen.add(key)
    snippets.push(snippet)
  }

  const fromBodyOrHeading = (candidate: SnippetCandidate): SearchSnippet | undefined => {
    if (candidate.textHl !== '') {
      const formatted = formatHeadline(candidate.textHl, sentinels)
      if (formatted.matched) {
        return {
          heading_path: candidate.headingPath,
          text: formatted.text,
          source: candidate.source,
          section_ord: candidate.sectionOrd,
          chunk_ord: candidate.ord,
        }
      }
    }
    if (candidate.headingHl !== '') {
      const formatted = formatHeadline(candidate.headingHl, sentinels)
      if (formatted.matched) {
        return {
          heading_path: candidate.headingPath,
          text: formatted.text,
          source: candidate.source,
          section_ord: candidate.sectionOrd,
          chunk_ord: candidate.ord,
        }
      }
    }
    return undefined
  }

  const primary = fromBodyOrHeading(first)
  if (primary !== undefined) {
    add(primary)
  } else {
    const summary = first.summaryHl !== '' ? formatHeadline(first.summaryHl, sentinels) : undefined
    const title = first.titleHl !== '' ? formatHeadline(first.titleHl, sentinels) : undefined
    if (summary?.matched) {
      add({
        heading_path: '',
        text: summary.text,
        source: 'header',
        section_ord: null,
        chunk_ord: first.ord,
      })
    } else if (title?.matched) {
      add({
        heading_path: '',
        text: title.text,
        source: 'header',
        section_ord: null,
        chunk_ord: first.ord,
      })
    } else if (first.text.trim() !== '') {
      add({
        heading_path: first.headingPath,
        text: fallbackSnippet(first.text),
        source: first.source,
        section_ord: first.sectionOrd,
        chunk_ord: first.ord,
      })
    } else if (first.summary !== null && first.summary.trim() !== '') {
      add({
        heading_path: '',
        text: fallbackSnippet(first.summary),
        source: 'header',
        section_ord: null,
        chunk_ord: first.ord,
      })
    } else {
      add({
        heading_path: '',
        text: fallbackSnippet(first.title),
        source: 'header',
        section_ord: null,
        chunk_ord: first.ord,
      })
    }
  }

  for (const candidate of candidates.slice(1)) {
    if (snippets.length >= MAX_SNIPPETS_PER_DOCUMENT) break
    const extra = fromBodyOrHeading(candidate)
    if (extra !== undefined) add(extra)
  }

  return snippets
}
