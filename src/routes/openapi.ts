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

/**
 * The file of the document of the examples, as the client of the examples
 * sends it. The header is the one prd.md, section 7, describes; the fields
 * the service owns are left out, because the service stamps them.
 */
const DOCUMENT_FILE = `---
schema_version: 1
title: "Checkout v2: asynchronous payment reconciliation"
type: prd
status: in-review
stage: not-started
collection: applications/checkout
summary: >-
  Reconcile the payments of a day against the ledger without blocking the checkout,
  and report every difference.
owners: [payments-platform]
tags: [checkout, reconciliation]
labels:
  team: payments
milestone: "v2.1"
links:
  - url: https://example.atlassian.net/browse/PAY-142
    type: issue
related:
  - /applications/checkout/adr/2026-11-12-use-outbox-for-events.md
prd:
  priority: P1
  applications: [applications/checkout]
---

# Checkout v2: asynchronous payment reconciliation

## Problem

The checkout waits for the ledger when a payment is captured, and a slow ledger slows every capture.

## Goals

- Reconcile the payments of a day in a job, not in the request.
- Report every difference to the payments team before the next business day.

## Non-goals

- Refunds. They keep their own flow.`

/** The file as the header module stamps it for the document of the examples. A test holds this to what the module really writes. */
function stamped(file: string): string {
  const serviceFields = [
    'id: 01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a',
    'created: 2026-11-29',
    'updated: 2026-11-29T19:24:05Z',
    'revision: 1',
  ]
  // The first line that is only `---` after the opening one is the closing fence.
  return file.replace(/\n---\n/, `\n${serviceFields.join('\n')}\n---\n`)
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
   * examples live. Its id is a UUIDv7, which carries the time of its creation.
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
  /**
   * A document that exists in the examples: a PRD of the collection of the
   * examples, created by the client of the examples. Its id is a UUIDv7,
   * which carries the time of its creation.
   */
  document: {
    id: '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a',
    path: 'applications/checkout/prd/checkout-v2.md',
    collection: 'applications/checkout',
    media_type: 'text/markdown',
    size_bytes: 1081,
    sha256: '392449d3da4d429faf4d2aa3c1bc7c1536e97b61bc2a0310a2156a52f3cfdd7e',
    revision: 1,
    index_status: 'pending',
    indexed_revision: null,
    aliases: [],
    created_at: '2026-11-29T19:24:05.000Z',
    updated_at: '2026-11-29T19:24:05.000Z',
    header: {
      schema_version: 1,
      title: 'Checkout v2: asynchronous payment reconciliation',
      type: 'prd',
      collection: 'applications/checkout',
      summary:
        'Reconcile the payments of a day against the ledger without blocking the checkout, and report every difference.',
      status: 'in-review',
      stage: 'not-started',
      owners: ['payments-platform'],
      // The client that wrote the document is the author, since the header names none.
      authors: ['my-pipeline'],
      reviewers: [],
      tags: ['checkout', 'reconciliation'],
      labels: { team: 'payments' },
      // The default of the collection of the examples.
      classification: 'confidential',
      language: 'en',
      milestone: 'v2.1',
      links: [{ url: 'https://example.atlassian.net/browse/PAY-142', type: 'issue' }],
      related: ['/applications/checkout/adr/2026-11-12-use-outbox-for-events.md'],
      supersedes: [],
      id: '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a',
      created: '2026-11-29',
      updated: '2026-11-29T19:24:05Z',
      revision: 1,
      aliases: [],
      prd: {
        priority: 'P1',
        applications: ['applications/checkout'],
        infrastructure: [],
        stakeholders: [],
      },
    },
  },
  /** The file of the document of the examples, as the service stored it: what was sent, with the service fields stamped into its header. */
  documentContent: stamped(DOCUMENT_FILE),
  /** What creates the document of the examples, in the two ways a document can be sent. */
  createDocument: {
    request: { path: 'applications/checkout/prd/checkout-v2.md', content: DOCUMENT_FILE },
    /** The same part names for a file that holds no header: the header travels beside it, as JSON text. */
    multipart: {
      path: 'applications/checkout/runbooks/reconciliation-report.csv',
      header: JSON.stringify({
        title: 'Reconciliation report of 2026-11-28',
        type: 'runbook',
        collection: 'applications/checkout',
        owners: ['payments-platform'],
        runbook: { applications: ['applications/checkout'] },
      }),
      file: 'day,amount\n2026-11-27,1180.50\n2026-11-28,1214.00\n',
    },
    /** The ADR the document refers to does not exist in the examples (FR-H8). */
    warning: {
      path: 'related.0',
      message:
        'names a document that does not exist: /applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
      line: 20,
      column: 5,
    },
  },
  /** A reference to the document of the examples, as a header writes a path. */
  reference: '/applications/checkout/prd/checkout-v2.md',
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
