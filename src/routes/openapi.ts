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

/** The response every route can give when something unexpected fails. */
export const internalProblem = {
  description: 'Internal server error',
  content: problemContent(),
}
