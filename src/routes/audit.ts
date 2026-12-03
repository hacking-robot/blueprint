import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import {
  type AuditListRequest,
  auditFilterIn,
  auditListSchema,
  auditMayRepeat,
  listAuditQueryShowing,
} from '../domain/audit'
import type { AppEnv } from '../domain/http'
import type { AuditService } from '../services/audit/service'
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

const listQuery = listAuditQueryShowing(EXAMPLES.auditList.request)

/** A page of the audit log is revalidated with the service before a cache reuses it, as a page of the listing is. */
const CACHE_CONTROL = 'private, no-cache'

/**
 * The audit log for administrators (prd.md, FR-U3 and FR-U4; architecture.md,
 * section 9.8): who did what, when. Reading it is administration: a human
 * account may, and since every human account holds the scope in this version,
 * the activity of one document is open to every person who can sign in
 * (ui.md, Q5); a service client needs the admin scope.
 */
export function auditRoutes(deps: { audit: AuditService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()
  const administration = requireScope('admin')

  routes.get(
    '/v1/audit',
    describeRoute({
      summary: 'List audit events',
      description:
        'Who did what, when (FR-U3, FR-U4): one page of the events of every write, the newest first. An event carries the account or the service client that acted, the action, the document it is about and the revision the write left it at, the identifier of the request, and a detail that depends on the action. A change of status is in the detail as status: { from, to }, with who approved and when. Filter by document, by client, by actor, by action and by time range: from is in the range and to is not, and a day counts from its midnight in UTC. Across two filters an event must meet both; within actor or action, which may be sent more than once, any of the values. A page holds 50 events unless limit says otherwise, 200 at most. When more follow, next_cursor is what to send as cursor for the page after, in the same order: the page starts after the last event of this one. The events of a document that is deleted stay, and its deletion is among them. A service client needs the admin scope.',
      tags: ['Access and audit'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'One page of events. The example holds the two events of the document of the examples that are changes of it, as the client of the examples made them.',
          content: jsonContent(auditListSchema, EXAMPLES.auditList.answer),
        },
        400: problemResponseDocument(
          400,
          'The query does not match the schema, a parameter was sent more than once, to is not after from, or the cursor is not one this service gave.',
        ),
        ...authenticationProblemsFor('admin'),
        ...serverProblems,
      },
    }),
    administration,
    // Read from the URL before the query is validated: a parameter sent twice is refused in so many words.
    sentOnce(auditMayRepeat),
    validator('query', listQuery, onInvalid('query')),
    async (c) => {
      // The query names the filters as the API spells them; the service as its code does.
      const { limit, cursor, ...filters } = c.req.valid('query')
      const request: AuditListRequest = {
        filter: auditFilterIn(filters),
        limit,
        cursor,
      }
      return c.json(await deps.audit.list(request), 200, { 'Cache-Control': CACHE_CONTROL })
    },
  )

  return routes
}
