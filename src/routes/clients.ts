import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import { CLIENT_NAME, CLIENT_NAME_MESSAGE } from '../domain/auth/principal'
import { scopes } from '../domain/auth/scopes'
import type { AppEnv } from '../domain/http'
import { problems } from '../domain/problems'
import type { AuthService } from '../services/auth/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblemsFor,
  badUuidProblem,
  bodyProblemsFor,
  EXAMPLES,
  jsonContent,
  notFoundProblem,
  problemResponseDocument,
  requestExample,
  serverProblems,
} from './openapi'
import { jsonOnly, onInvalid } from './validation'

export const clientSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    scopes: z.array(z.enum(scopes)),
    created_at: z.iso.datetime(),
    revoked_at: z.iso.datetime().nullable(),
    last_used_at: z.iso.datetime().nullable(),
  })
  .meta({ ref: 'Client' })

const clientListSchema = z.object({ clients: z.array(clientSchema) }).meta({ ref: 'ClientList' })

const createClientRequest = requestExample(
  z
    .object({
      name: z.string().regex(CLIENT_NAME, CLIENT_NAME_MESSAGE),
      scopes: z.array(z.enum(scopes)).min(1, 'at least one scope is needed'),
    })
    .meta({ ref: 'CreateClientRequest' }),
  EXAMPLES.request,
)

const createdClientSchema = z
  .object({
    client: clientSchema,
    token: z
      .string()
      .describe('The service token. It appears only here: the service keeps just its hash.'),
  })
  .meta({ ref: 'CreatedClient' })

// The example of the parameter travels with its schema, which becomes the parameter's `schema` in the reference.
const clientIdParameter = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.client.id),
})

export function clientRoutes(deps: { auth: AuthService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  // Listing, creating and revoking clients is administration: a human account may,
  // a service client needs the admin scope. The check is given to each route on its
  // own. `routes.use(...)` without a path would also reach every route that the
  // parent application registers after this one is mounted.
  const administration = requireScope('admin')

  routes.get(
    '/v1/clients',
    describeRoute({
      summary: 'List service clients',
      description:
        'Every client, the most recently created first, revoked ones included. The hash of a token is never returned. A service client needs the admin scope to call this.',
      tags: ['Access and audit'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The clients.',
          content: jsonContent(clientListSchema, { clients: [EXAMPLES.client] }),
        },
        ...authenticationProblemsFor('admin'),
        ...serverProblems,
      },
    }),
    administration,
    async (c) => c.json({ clients: await deps.auth.listClients() }),
  )

  routes.post(
    '/v1/clients',
    describeRoute({
      summary: 'Create a service client',
      description:
        'Creates a client with the given scopes and returns its token once. A service client needs the admin scope to call this.',
      tags: ['Access and audit'],
      security: anyCredentials,
      requestBody: {
        required: true,
        description: 'The name of the client and the scopes of its token.',
        content: jsonContent(createClientRequest),
      },
      responses: {
        201: {
          description: 'The client, and its token in this answer only.',
          content: jsonContent(createdClientSchema, {
            client: EXAMPLES.client,
            token: EXAMPLES.token,
          }),
        },
        ...bodyProblemsFor({ path: 'body.scopes', message: 'at least one scope is needed' }),
        ...authenticationProblemsFor('admin'),
        409: problemResponseDocument(409, 'A live client of that name already exists.'),
        ...serverProblems,
      },
    }),
    administration,
    jsonOnly(),
    validator('json', createClientRequest, onInvalid('json')),
    async (c) => {
      const created = await deps.auth.createClient(
        c.req.valid('json'),
        c.get('principal'),
        c.get('requestId'),
      )
      return c.json(created, 201, { Location: `/v1/clients/${created.client.id}` })
    },
  )

  routes.delete(
    '/v1/clients/:id',
    describeRoute({
      summary: 'Revoke a service client',
      description:
        'Revokes the client. Its token stops working at once. Revoking a client that was revoked already changes nothing and is not an error. A service client needs the admin scope to call this.',
      tags: ['Access and audit'],
      security: anyCredentials,
      responses: {
        204: { description: 'The client is revoked, or was already. There is no body.' },
        400: badUuidProblem(),
        404: notFoundProblem('client', 'No client has this identifier.'),
        ...authenticationProblemsFor('admin'),
        ...serverProblems,
      },
    }),
    administration,
    validator('param', clientIdParameter, onInvalid('param')),
    async (c) => {
      const outcome = await deps.auth.revokeClient(
        c.req.valid('param').id,
        c.get('principal'),
        c.get('requestId'),
      )
      if (outcome === 'missing') throw problems.notFound('client')
      return c.body(null, 204)
    },
  )

  return routes
}
