import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'
import { z } from 'zod'
import { describePrincipal } from '../domain/auth/principal'
import { scopes } from '../domain/auth/scopes'
import type { AppEnv } from '../domain/http'
import {
  anyCredentials,
  EXAMPLES,
  jsonContent,
  serverProblems,
  unauthenticatedProblem,
} from './openapi'

export const whoamiSchema = z
  .object({
    kind: z.enum(['human', 'service']).describe('A human account, or a service token.'),
    name: z.string().describe('The name of the account or of the client.'),
    scopes: z
      .array(z.enum(scopes))
      .describe('What the caller may do. A human account holds every scope.'),
  })
  .meta({ ref: 'Principal' })

export function whoamiRoute(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  routes.get(
    '/v1/whoami',
    describeRoute({
      summary: 'The caller',
      description:
        'Returns the authenticated principal: its kind, its name and its scopes. Any valid credentials are accepted; no scope is required.',
      tags: ['Meta'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The authenticated principal.',
          content: jsonContent(whoamiSchema, {
            kind: 'service',
            name: EXAMPLES.client.name,
            scopes: EXAMPLES.client.scopes,
          }),
        },
        401: unauthenticatedProblem,
        ...serverProblems,
      },
    }),
    (c) => c.json(describePrincipal(c.get('principal'))),
  )

  return routes
}
