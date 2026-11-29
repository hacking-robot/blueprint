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

/**
 * A JSON body in the reference, described by a Zod schema. With `example`, the
 * body carries an example of what travels (FR-G3), and the example is checked
 * against the schema when the service loads: an example the schema refuses
 * stops the service before it answers. A test also checks that the service
 * really answers with the shape of the example.
 */
export function jsonContent(schema: z.ZodType, example?: unknown) {
  if (example !== undefined) checkedAgainst(schema, example)
  return {
    'application/json': {
      schema: resolver(schema),
      ...(example === undefined ? {} : { example }),
    },
  }
}

/**
 * An example of a request: its body, or one of its parameters. It travels with
 * the schema, as JSON Schema `examples`, which is where the reference page
 * shows it from: the validator of a route describes the body again, and its
 * description replaces what `jsonContent` would say about that media type.
 */
export function requestExample<T extends z.ZodType>(schema: T, example: unknown): T {
  checkedAgainst(schema, example)
  return schema.meta({ examples: [example] })
}

/** Stops the service when an example of the reference does not match its schema. */
function checkedAgainst(schema: z.ZodType, example: unknown): void {
  const checked = schema.safeParse(example)
  if (!checked.success) {
    throw new Error(
      `An example in the reference does not match its schema: ${checked.error.message}`,
    )
  }
}

/** Values the examples of the reference share, so that they tell one story. */
export const EXAMPLES = {
  /** A client that exists in the examples. Its id is a UUIDv7, which carries the time of its creation. */
  client: {
    id: '01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a',
    name: 'my-pipeline',
    scopes: ['docs:read', 'docs:write'],
    created_at: '2026-11-29T19:04:05.000Z',
    revoked_at: null,
    last_used_at: '2026-11-29T19:10:02.000Z',
  },
  /** What creates the client of the examples. */
  request: { name: 'my-pipeline', scopes: ['docs:read', 'docs:write'] },
  /** The shape of a service token, and clearly not one: the base64 of a sentence. */
  token: `bp_${Buffer.from('an example of a token, not a real one').toString('base64url').slice(0, 43)}`,
  /**
   * A collection that exists in the examples: where the documents of the
   * examples will live. Its id is a UUIDv7, which carries the time of its creation.
   */
  collection: {
    id: '01a228b3-4518-7e41-9a6b-8f2d4c1e9b7a',
    kind: 'application',
    slug: 'checkout',
    address: 'applications/checkout',
    name: 'Checkout',
    description: 'The checkout service and its contracts with ledger, pricing and the message bus.',
    owners: ['payments-platform'],
    default_classification: 'confidential',
    labels: { team: 'payments' },
    status: 'active',
    created_at: '2026-11-29T19:06:07.000Z',
    updated_at: '2026-11-29T19:06:07.000Z',
    archived_at: null,
  },
  /** What creates the collection of the examples. */
  createCollection: {
    kind: 'application',
    slug: 'checkout',
    name: 'Checkout',
    description: 'The checkout service and its contracts with ledger, pricing and the message bus.',
    owners: ['payments-platform'],
    default_classification: 'confidential',
    labels: { team: 'payments' },
  },
  /** A change to the collection of the examples, and the collection after it. */
  updateCollection: {
    request: {
      description:
        'The checkout service: its API, its outbox relay, and its contracts with ledger, pricing and the message bus.',
      labels: { team: 'payments', 'app.kubernetes.io/name': 'checkout' },
    },
    after: {
      id: '01a228b3-4518-7e41-9a6b-8f2d4c1e9b7a',
      kind: 'application',
      slug: 'checkout',
      address: 'applications/checkout',
      name: 'Checkout',
      description:
        'The checkout service: its API, its outbox relay, and its contracts with ledger, pricing and the message bus.',
      owners: ['payments-platform'],
      default_classification: 'confidential',
      labels: { team: 'payments', 'app.kubernetes.io/name': 'checkout' },
      status: 'active',
      created_at: '2026-11-29T19:06:07.000Z',
      updated_at: '2026-11-29T19:20:11.000Z',
      archived_at: null,
    },
  },
} as const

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
