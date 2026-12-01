import { problems } from '../../src/domain/problems'
import {
  DEFAULT_SEARCH_LIMIT,
  NOT_A_SEARCH_CURSOR,
  type SearchQuery,
  type SearchResponse,
  type SearchResult,
  searchBindingOf,
  searchCursorAfter,
  searchFilterIn,
  searchPositionIn,
} from '../../src/domain/search'
import { EXAMPLES } from '../../src/routes/openapi'
import type { SearchService } from '../../src/services/search/service'

export interface FakeSearch {
  service: SearchService
  /** Results held in memory, ordered by score desc, updated_at desc, id desc. */
  results: SearchResult[]
  /** Every query passed to the stand-in. */
  calls: SearchQuery[]
}

/**
 * Stand-in for the search service used by route unit tests and the OpenAPI
 * contract test. Applies the same cursor, lifecycle, filter and pagination
 * rules in memory against `results`.
 */
export function fakeSearchService(
  initial: readonly SearchResult[] = EXAMPLES.search.answer.results as unknown as SearchResult[],
): FakeSearch {
  const fake: FakeSearch = {
    results: [...initial],
    calls: [],
    service: {
      async search(query: SearchQuery): Promise<SearchResponse> {
        fake.calls.push(query)
        const trimmed = query.q.trim()
        const mode = query.mode ?? 'keyword'
        const binding = await searchBindingOf(mode, trimmed)
        const position =
          query.cursor === undefined ? undefined : searchPositionIn(query.cursor, binding)
        if (query.cursor !== undefined && position === undefined) {
          throw problems.requestValidation([{ path: 'query.cursor', message: NOT_A_SEARCH_CURSOR }])
        }
        const filter = searchFilterIn(query)
        const countRequested = query.count === 'true'
        const limit = query.limit ?? DEFAULT_SEARCH_LIMIT

        const matched = fake.results
          .filter((entry) => {
            const doc = entry.document
            const h = doc.header
            if (filter.collections !== undefined && !filter.collections.includes(doc.collection)) {
              return false
            }
            if (filter.path !== undefined && !doc.path.startsWith(`${filter.path}/`)) return false
            if (filter.types !== undefined && !filter.types.includes(h.type)) return false
            if (filter.statuses !== undefined && !filter.statuses.includes(h.status)) return false
            if (
              filter.stages !== undefined &&
              (h.stage === undefined || !filter.stages.includes(h.stage))
            ) {
              return false
            }
            if (
              filter.owners !== undefined &&
              !h.owners.some((owner) => filter.owners?.includes(owner))
            ) {
              return false
            }
            if (filter.tags !== undefined && !h.tags.some((tag) => filter.tags?.includes(tag))) {
              return false
            }
            if (filter.labels !== undefined) {
              for (const selector of filter.labels) {
                for (const [k, v] of Object.entries(selector)) {
                  if (h.labels[k] !== v) return false
                }
              }
            }
            if (
              filter.classifications !== undefined &&
              !filter.classifications.includes(h.classification)
            ) {
              return false
            }
            if (
              filter.milestones !== undefined &&
              (h.milestone === undefined || !filter.milestones.includes(h.milestone))
            ) {
              return false
            }
            if (
              filter.updatedAfter !== undefined &&
              new Date(doc.updated_at) < filter.updatedAfter
            ) {
              return false
            }
            if (
              filter.updatedBefore !== undefined &&
              new Date(doc.updated_at) >= filter.updatedBefore
            ) {
              return false
            }
            return true
          })
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score
            const timeDiff = Date.parse(b.document.updated_at) - Date.parse(a.document.updated_at)
            if (timeDiff !== 0) return timeDiff
            return b.document.id < a.document.id ? -1 : b.document.id > a.document.id ? 1 : 0
          })

        const afterCursor =
          position === undefined
            ? matched
            : matched.filter((entry) => {
                if (entry.score !== position.score) return entry.score < position.score
                const entryTime = Date.parse(entry.document.updated_at)
                const posTime = Date.parse(position.updatedAt)
                if (entryTime !== posTime) return entryTime < posTime
                return entry.document.id.toLowerCase() < position.id
              })

        const page = afterCursor.slice(0, limit)
        const more = afterCursor.length > limit
        const last = page.at(-1)
        return {
          query: trimmed,
          mode,
          results: page,
          next_cursor:
            more && last !== undefined
              ? searchCursorAfter(binding, {
                  score: last.score,
                  updatedAt: last.document.updated_at,
                  id: last.document.id,
                })
              : null,
          count: countRequested ? matched.length : null,
        }
      },
    },
  }
  return fake
}
