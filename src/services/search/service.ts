import { problems } from '../../domain/problems'
import {
  DEFAULT_SEARCH_LIMIT,
  NOT_A_SEARCH_CURSOR,
  type SearchQuery,
  type SearchResponse,
  searchFilterIn,
  searchPositionIn,
} from '../../domain/search'
import { keywordSearch } from '../../search/keyword'
import type { Database } from '../../storage/db/index'
import { collectionIdsIn } from '../../storage/db/listing'

/**
 * The search service (prd.md, FR-S1, FR-S4, FR-S7; architecture.md, D-08,
 * section 7 and section 9.4).
 *
 * Reads the page, its former paths, its snippets and the optional count in one
 * read-only `REPEATABLE READ` transaction so a write or indexing run landing
 * mid-request is in none of them or in all.
 */

export interface SearchService {
  /**
   * Searches live, currently-indexed documents matching `query` and its
   * filters. A cursor this service did not give for this query and mode is a
   * 400 about `query.cursor`.
   */
  search(query: SearchQuery): Promise<SearchResponse>
}

export interface SearchDependencies {
  database: Database
}

const ONE_READING = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const

export function createSearchService(deps: SearchDependencies): SearchService {
  return {
    async search(query: SearchQuery): Promise<SearchResponse> {
      const trimmed = query.q.trim()
      const mode = query.mode ?? 'keyword'
      const position =
        query.cursor === undefined ? undefined : searchPositionIn(query.cursor, mode, trimmed)
      if (query.cursor !== undefined && position === undefined) {
        throw problems.requestValidation([{ path: 'query.cursor', message: NOT_A_SEARCH_CURSOR }])
      }

      const filter = searchFilterIn(query)
      const count = query.count === 'true'
      // Disjoint lifecycle + status filters (for example, lifecycle=active&status=deprecated) match nothing.
      if (filter.statuses !== undefined && filter.statuses.length === 0) {
        return { query: trimmed, mode, results: [], next_cursor: null, count: count ? 0 : null }
      }

      const limit = query.limit ?? DEFAULT_SEARCH_LIMIT
      return deps.database.db.transaction(async (tx) => {
        const collectionIds =
          filter.collections === undefined
            ? undefined
            : await collectionIdsIn(tx, filter.collections)
        return keywordSearch(tx, {
          query: trimmed,
          where: { filter, collectionIds },
          position,
          limit,
          count,
        })
      }, ONE_READING)
    },
  }
}
