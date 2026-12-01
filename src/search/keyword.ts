import {
  type HeadlineSentinels,
  pickSnippets,
  type SearchBinding,
  type SearchPosition,
  type SearchResponse,
  type SearchResult,
  searchCursorAfter,
} from '../domain/search'
import { toDocumentView } from '../services/document/service'
import type { Executor } from '../storage/db/index'
import { aliasesOf, type ListingWhere } from '../storage/db/listing'
import {
  countSearchDocuments,
  loadDocumentsByIds,
  loadSearchSnippets,
  type QueryTerms,
  searchDocuments,
} from '../storage/db/search'

/**
 * The keyword search branch (architecture.md, D-08 and section 12.2).
 *
 * Runs inside the caller's read-only snapshot transaction so the page, its
 * snippets, its former paths and the optional count all reflect one consistent
 * reading of the store. R2 adds `semantic.ts` and `fusion.ts` beside this
 * module.
 */

export interface KeywordSearchRequest {
  /** The query as searched, without the spaces at its ends: the answer echoes it. */
  readonly query: string
  /** The mode and the digest of the query, which the cursor of the page is made with. */
  readonly binding: SearchBinding
  /** The terms of the query as the store reads them (read once, by the service). */
  readonly terms: QueryTerms
  readonly where: ListingWhere
  readonly position: SearchPosition | undefined
  readonly limit: number
  readonly count: boolean
}

/** Generates fresh per-request alphanumeric sentinels for `ts_headline` (128 bits of entropy). */
function freshSentinels(): HeadlineSentinels {
  const nonce = crypto.randomUUID().replaceAll('-', '')
  return { start: `BPHS${nonce}E`, stop: `BPHE${nonce}E` }
}

/** Executes one page of keyword search and returns the complete API response. */
export async function keywordSearch(
  tx: Executor,
  request: KeywordSearchRequest,
): Promise<SearchResponse> {
  const { query, binding, terms, where, position, limit } = request
  const hits = await searchDocuments(tx, { terms, where, position, limit: limit + 1 })
  const more = hits.length > limit
  const page = more ? hits.slice(0, limit) : hits
  const count = request.count ? await countSearchDocuments(tx, terms, where) : null

  if (page.length === 0) {
    return { query, mode: 'keyword', results: [], next_cursor: null, count }
  }

  const ids = page.map((hit) => hit.documentId)
  const sentinels = freshSentinels()
  const records = await loadDocumentsByIds(tx, ids)
  const aliases = await aliasesOf(tx, ids)
  const candidates = await loadSearchSnippets(tx, ids, terms, sentinels)

  const results: SearchResult[] = []
  for (const hit of page) {
    const record = records.get(hit.documentId)
    if (record === undefined) continue
    results.push({
      document: toDocumentView(record, aliases.get(hit.documentId) ?? []),
      score: hit.score,
      snippets: pickSnippets(candidates.get(hit.documentId) ?? [], sentinels),
    })
  }

  const last = page.at(-1)
  return {
    query,
    mode: 'keyword',
    results,
    next_cursor:
      more && last !== undefined
        ? searchCursorAfter(binding, {
            score: last.score,
            updatedAt: last.updatedAt.toISOString(),
            id: last.documentId,
          })
        : null,
    count,
  }
}
