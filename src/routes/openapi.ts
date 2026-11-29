import { resolver } from 'hono-openapi'
import { z } from 'zod'

const issueSchema = z.object({
  path: z.string(),
  message: z.string(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
})

/** Body of every error response: an RFC 9457 problem details document. */
export const problemSchema = z
  .object({
    type: z.string().describe('Stable URI that identifies the kind of problem.'),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
    request_id: z.string().describe('Also sent in the X-Request-Id response header.'),
    errors: z.array(issueSchema).optional().describe('One entry per field that failed validation.'),
  })
  .meta({ ref: 'Problem' })

const problemDocument = resolver(problemSchema)

/** A JSON response described by a Zod schema. */
export function jsonContent(schema: z.ZodType) {
  return { 'application/json': { schema: resolver(schema) } }
}

export function problemContent() {
  return { 'application/problem+json': { schema: problemDocument } }
}

/** An error response with problem details. */
export function problemResponseDocument(description: string) {
  return { description, content: problemContent() }
}

/** The response every route can give when something unexpected fails. */
export const internalProblem = problemResponseDocument('Internal server error')

/** How a caller authenticates: a service token, or an account of the configured list. */
export const securitySchemes = {
  bearerAuth: {
    type: 'http',
    scheme: 'bearer',
    description: 'A service token. It is shown once, when the client is created.',
  },
  basicAuth: {
    type: 'http',
    scheme: 'basic',
    description: 'An account of the configured list, as the portal sends it.',
  },
} as const

/** Either kind of credentials. */
export const anyCredentials: Record<string, string[]>[] = [{ bearerAuth: [] }, { basicAuth: [] }]

/** The 401 and 403 responses of a route that needs credentials. */
export const authenticationProblems = {
  401: problemResponseDocument('No credentials, or credentials that are not recognised.'),
  403: problemResponseDocument('The caller is valid, but is not allowed to use this route.'),
}

/** The responses of a route that reads a JSON body. */
export const bodyProblems = {
  400: problemResponseDocument('The path, the query or the body does not match the schema.'),
  415: problemResponseDocument('The body was not sent as JSON.'),
}
