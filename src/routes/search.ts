import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import type { AppEnv } from '../domain/http'
import { searchMayRepeat, searchQueryShowing, searchResponseSchema } from '../domain/search'
import type { SearchService } from '../services/search/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblems,
  EXAMPLES,
  internalProblem,
  jsonContent,
  problemResponseDocument,
} from './openapi'
import { onInvalid, sentOnce } from './validation'

const querySchema = searchQueryShowing(EXAMPLES.search.request)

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
          'The query is missing or invalid, a single-valued parameter was sent more than once, two filters disagree, or the cursor is not one this service gave for this query.',
        ),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    requireScope('search'),
    sentOnce(searchMayRepeat),
    validator('query', querySchema, onInvalid('query')),
    async (c) => {
      const response = await deps.search.search(c.req.valid('query'))
      return c.json(response)
    },
  )

  return routes
}
