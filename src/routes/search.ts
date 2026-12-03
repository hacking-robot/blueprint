import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import type { AppEnv } from '../domain/http'
import { searchMayRepeat, searchQueryShowing, searchResponseSchema } from '../domain/search'
import type { SearchService } from '../services/search/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblemsFor,
  EXAMPLES,
  jsonContent,
  problemResponseDocument,
  serverProblems,
} from './openapi'
import { onInvalid, sentOnce } from './validation'

const querySchema = searchQueryShowing(EXAMPLES.search.request)

/** A page of search results is revalidated with the service before a cache reuses it, as a document or a page of the listing is (`documents.ts`). */
const CACHE_CONTROL = 'private, no-cache'

/**
 * Keyword search over indexed documents (prd.md, FR-S1, FR-S4, FR-S7;
 * architecture.md, section 9.4). A service client needs the `search` scope; a
 * human account may always search.
 */
export function searchRoutes(deps: { search: SearchService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  routes.get(
    '/v1/search',
    describeRoute({
      summary: 'Search documents',
      description:
        'Keyword search over the title, summary, headings and body of live, currently-indexed documents using PostgreSQL web search syntax: words, "quoted phrases", or, and -excluded. Accepts the same filters as listing except deleted-document flags: deleted documents and stale revisions are never returned. By default lifecycle=active selects draft, in-review and approved documents; pass lifecycle=all to search every status, or pass status explicitly. A service client needs the search scope.',
      tags: ['Search'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'One page of matching documents with scores and highlighted snippets.',
          content: jsonContent(searchResponseSchema, EXAMPLES.search.answer),
        },
        400: problemResponseDocument(
          400,
          'The query is missing or invalid, a single-valued parameter was sent more than once, two filters disagree, or the cursor is not one this service gave for this query.',
        ),
        ...authenticationProblemsFor('search'),
        ...serverProblems,
      },
    }),
    requireScope('search'),
    sentOnce(searchMayRepeat),
    validator('query', querySchema, onInvalid('query')),
    async (c) => {
      const response = await deps.search.search(c.req.valid('query'))
      // As every read of a document and every page of the listing: the answer is revalidated with the service before a cache reuses it, since a write or an indexing may have landed since.
      return c.json(response, 200, { 'Cache-Control': CACHE_CONTROL })
    },
  )

  return routes
}
