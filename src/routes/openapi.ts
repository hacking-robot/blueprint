import { resolver } from 'hono-openapi'
import { z } from 'zod'
import { auditCursorAfter } from '../domain/audit'
import type { Scope } from '../domain/auth/scopes'
import { cursorOf } from '../domain/cursor'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../domain/documents'
import { MAX_JOB_ATTEMPTS } from '../domain/jobs'
import { type Problem, type ProblemIssue, problemBody, problems } from '../domain/problems'
import { checkedAgainst, requestExample } from '../domain/reference'
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from '../domain/search'
import { PROBLEM_TYPE_BASE, SERVICE_NAME } from '../domain/service'
import { templateOf } from '../domain/templates'
import { withHeaderFields } from '../markdown/header'
import { sha256Hex } from '../storage/blob/keys'

// For the routes, which give their parameters and bodies their examples.
export { requestExample }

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

/**
 * The file as the header module stamps it for the document of the examples. A
 * test holds this to what the module really writes.
 */
function stamped(file: string, written: { updated: string; revision: number }): string {
  const serviceFields = [
    `id: ${DOCUMENT_ID}`,
    'created: 2026-11-29',
    `updated: ${written.updated}`,
    `revision: ${written.revision}`,
  ]
  // The first line that is only `---` after the opening one is the closing fence.
  return file.replace(/\n---\n/, `\n${serviceFields.join('\n')}\n---\n`)
}

/** The document of the examples: its id, and the times of its writes. */
const DOCUMENT_ID = '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a'
/** The id of the client of the examples. It is a UUIDv7, which carries the time of its creation. */
const CLIENT_ID = '01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a'
/** The asset of the examples: a small SVG diagram attached to the document of the examples. */
const ASSET_ID = '01a228c5-7100-7e41-9a6b-3c4d5e6f7a8b'
const ASSET_CREATED_AT = '2026-11-29T19:26:00.000Z'
const ASSET_UPDATED_AT = '2026-11-29T19:33:00.000Z'
const ASSET_CONTENT =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><text x="8" y="24">Checkout</text></svg>\n'
const ASSET_CONTENT_V2 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 40"><text x="8" y="24">Checkout v2</text></svg>\n'
const ASSET_BYTES = new TextEncoder().encode(ASSET_CONTENT)
const ASSET_BYTES_V2 = new TextEncoder().encode(ASSET_CONTENT_V2)
const ASSET_SHA256 = sha256Hex(ASSET_BYTES)
const ASSET_SHA256_V2 = sha256Hex(ASSET_BYTES_V2)

const ASSET_FIRST = {
  id: ASSET_ID,
  document_id: DOCUMENT_ID,
  name: 'checkout-flow.svg',
  content_type: 'image/svg+xml',
  size_bytes: ASSET_BYTES.byteLength,
  sha256: ASSET_SHA256,
  current_version: 1,
  referenced: true,
  created_at: ASSET_CREATED_AT,
  updated_at: ASSET_CREATED_AT,
  deleted_at: null,
} as const

const ASSET_VERSION_1 = {
  version: 1,
  content_type: 'image/svg+xml',
  size_bytes: ASSET_BYTES.byteLength,
  sha256: ASSET_SHA256,
  author: 'alice',
  author_client_id: null,
  created_at: ASSET_CREATED_AT,
} as const

const ASSET_VERSION_2 = {
  version: 2,
  content_type: 'image/svg+xml',
  size_bytes: ASSET_BYTES_V2.byteLength,
  sha256: ASSET_SHA256_V2,
  author: 'alice',
  author_client_id: null,
  created_at: ASSET_UPDATED_AT,
} as const
const CREATED_AT = '2026-11-29T19:24:05.000Z'
/** When its content was replaced, which made revision 2. */
const REPLACED_AT = '2026-11-29T19:31:12.000Z'
/** When its header was changed, which made revision 3. */
const CHANGED_AT = '2026-11-29T19:40:27.000Z'
/** When it was reverted to its first version, which made revision 4. */
const REVERTED_AT = '2026-11-29T19:52:40.000Z'

/** What replaces the content of the document of the examples: its file with a third goal. */
const DOCUMENT_FILE_REPLACED = DOCUMENT_FILE.replace(
  '- Refunds. They keep their own flow.',
  '- Refunds. They keep their own flow.\n- Retry a failed reconciliation without capturing again.',
)
const DOCUMENT_CONTENT = stamped(DOCUMENT_FILE, { updated: '2026-11-29T19:24:05Z', revision: 1 })
const DOCUMENT_CONTENT_REPLACED = stamped(DOCUMENT_FILE_REPLACED, {
  updated: '2026-11-29T19:31:12Z',
  revision: 2,
})

/** The header of the document of the examples as it is stored, for a version of it. */
function headerAt(
  version: { revision: number; updated: string },
  changed: Record<string, unknown> = {},
) {
  return {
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
    id: DOCUMENT_ID,
    created: '2026-11-29',
    updated: version.updated,
    revision: version.revision,
    aliases: [],
    prd: {
      priority: 'P1',
      applications: ['applications/checkout'],
      infrastructure: [],
      stakeholders: [],
    },
    ...changed,
  }
}

/** The version of a file, for the checksum and the size the examples show. */
function versionOf(content: string): { sha256: string; size_bytes: number } {
  const bytes = new TextEncoder().encode(content)
  return {
    sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
    size_bytes: bytes.byteLength,
  }
}

/**
 * The file of the document of the examples after a change of its header, as
 * the service writes it: the file of the second revision with only the lines
 * of the changed fields written, then the two service fields that every write
 * stamps anew.
 */
function contentChanged(): string {
  // The change is made to the file of the second revision, which is the document's at that time.
  const written = withHeaderFields(
    new TextEncoder().encode(DOCUMENT_CONTENT_REPLACED),
    new Map<string, unknown | undefined>([
      ['tags', ['checkout', 'reconciliation', 'retry']],
      ['milestone', 'v2.2'],
    ]),
  )
  if ('problem' in written) {
    throw new Error(
      `The header of the document of the examples cannot be changed in its file: ${written.problem}`,
    )
  }
  return withServiceFields(new TextDecoder().decode(written.bytes), {
    updated: '2026-11-29T19:40:27Z',
    revision: 3,
  })
}
const DOCUMENT_CONTENT_CHANGED = contentChanged()
/** The file of the first version of the document of the examples, written again as its fourth version. */
const DOCUMENT_CONTENT_REVERTED = stamped(DOCUMENT_FILE, {
  updated: '2026-11-29T19:52:40Z',
  revision: 4,
})
/** The document of the examples after its fourth revision, the one it has when it is deleted and restored. */
const DOCUMENT_REVERTED = documentAt(
  { revision: 4, written: REVERTED_AT, updated: '2026-11-29T19:52:40Z' },
  DOCUMENT_CONTENT_REVERTED,
)
/** Where the document of the examples comes back in the examples: another document has taken the path it had. */
const RESTORED_PATH = 'applications/checkout/prd/checkout-v2-restored.md'
/**
 * A collection that is archived in the examples: the generation before the
 * collection of the examples. Its slug stays taken, and it takes no document.
 */
export const ARCHIVED_COLLECTION = 'applications/checkout-v1'
/**
 * When a document and an asset of the examples were deleted that can no
 * longer be brought back: a month before the day of the examples. A test puts
 * the rows of the examples at that time.
 */
export const DELETED_LONG_AGO = '2026-10-29T19:58:03.000Z'
/** The retention in the examples, in days: the default of the service. */
const RETENTION_DAYS = 30

/** The file with the time of a write and the revision it makes, where the service stamps them. */
function withServiceFields(file: string, written: { updated: string; revision: number }): string {
  return file
    .replace(/^updated: .*$/m, `updated: ${written.updated}`)
    .replace(/^revision: .*$/m, `revision: ${written.revision}`)
}

/** The document of the examples as it is at a version: its file, its revision, and the time of the write that made it. */
function documentAt(
  version: { revision: number; written: string; updated: string },
  content: string,
  changed: Record<string, unknown> = {},
) {
  return {
    id: DOCUMENT_ID,
    path: 'applications/checkout/prd/checkout-v2.md',
    collection: 'applications/checkout',
    media_type: 'text/markdown',
    ...versionOf(content),
    revision: version.revision,
    index_status: 'pending',
    indexed_revision: null,
    aliases: [],
    created_at: CREATED_AT,
    updated_at: version.written,
    header: headerAt(version, changed),
  }
}

/** The document of the examples at its first revision: the one its read answers, and its page in the listing. */
const DOCUMENT_FIRST = documentAt(
  { revision: 1, written: CREATED_AT, updated: '2026-11-29T19:24:05Z' },
  DOCUMENT_CONTENT,
)

/**
 * The filters of the examples of the listing: what the table of the portal
 * sends for the collection of the examples, the three statuses of its chip of
 * active documents included. In the examples they leave the document of the
 * examples alone.
 */
const LISTING_FILTERS = {
  collection: 'applications/checkout',
  path: 'applications/checkout',
  type: ['prd', 'runbook'],
  status: ['draft', 'in-review', 'approved'],
  stage: 'not-started',
  owner: 'payments-platform',
  tag: 'checkout',
  label: 'team=payments',
  classification: 'confidential',
  milestone: 'v2.1',
  updated_after: '2026-11-01',
  updated_before: '2026-12-01',
  q: 'reconciliation',
  include_deleted: 'false',
  only_deleted: 'false',
} as const

/** A version of the document of the examples, as a list shows it. */
function versionSummary(
  version: { revision: number; created_at: string },
  content: string,
  change_note: string | null,
) {
  return {
    revision: version.revision,
    author: 'my-pipeline',
    author_client_id: '01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a',
    created_at: version.created_at,
    change_note,
    ...versionOf(content),
  }
}

/** The job that indexed the first revision of the document of the examples. Its id is a UUIDv7, which carries the time of its creation, a millisecond after the document's. */
const JOB_ID = '01a228c3-b809-7e41-9a6b-3a4b5c6d7e8f'
/** A document that is in the examples through its dead job alone. Its id is a UUIDv7, which carries the time of its creation. */
const DEAD_JOB_DOCUMENT_ID = '01a228e7-8402-7e42-8a6b-0a1b2c3d4e5f'

/**
 * A job that is dead. It was put on the queue at 20:03:11, and its five
 * attempts were each ended by the time limit of 30 s: the fifth was taken
 * once the backoff of ten minutes had passed, and made the job dead.
 */
const DEAD_JOB = {
  id: '01a228e7-8418-7e42-9a6b-1c2d3e4f5a6b',
  type: 'index',
  status: 'dead',
  attempts: 5,
  max_attempts: 5,
  document_id: DEAD_JOB_DOCUMENT_ID,
  revision: 3,
  created_at: '2026-11-29T20:03:11.000Z',
  run_at: '2026-11-29T20:14:26.000Z',
  locked_at: null,
  locked_by: null,
  finished_at: '2026-11-29T20:14:57.000Z',
  last_error: 'Indexing the file took longer than 30 s and was stopped',
} as const

/** Values the examples of the reference share, so that they tell one story. */
export const EXAMPLES = {
  /** A client that exists in the examples. Its id is a UUIDv7, which carries the time of its creation. */
  client: {
    id: CLIENT_ID,
    name: 'my-pipeline',
    scopes: ['docs:read', 'docs:write'],
    created_at: '2026-11-29T19:04:05.000Z',
    revoked_at: null,
    last_used_at: '2026-11-29T19:10:02.000Z',
  } /** What creates the client of the examples. */,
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
   * examples, created by the client of the examples, at its first revision.
   * Its id is a UUIDv7, which carries the time of its creation.
   */
  document: DOCUMENT_FIRST,
  /** The file of the first revision of the document of the examples, as the service stored it: what was sent, with the service fields stamped into its header. */
  documentContent: DOCUMENT_CONTENT,
  /** Query mode for reading document content (`original` returns the stored bytes untouched; `resolved` rewrites resolved internal links in place). */
  contentLinks: 'original' as const,
  /**
   * Outgoing links of the document of the examples once indexed: one relative
   * Markdown link to the ADR referenced in its header, resolved to its live
   * document and absolute API URL.
   */
  documentLinks: {
    document_id: DOCUMENT_ID,
    current_revision: 1,
    index_status: 'indexed',
    indexed_revision: 1,
    links: [
      {
        ord: 1,
        kind: 'link',
        raw_target: '../adr/2026-11-12-use-outbox-for-events.md#decision',
        target: '../adr/2026-11-12-use-outbox-for-events.md#decision',
        target_kind: 'path',
        fragment: 'decision',
        resolved_document_id: '01a228c1-4000-7e41-9a6b-2a3b4c5d6e7f',
        resolved_document_path: 'applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
        resolved_document_title: 'Use outbox for events',
        resolved_asset_id: null,
        resolved_asset_name: null,
        resolved_url:
          'http://localhost:3000/v1/documents/01a228c1-4000-7e41-9a6b-2a3b4c5d6e7f#decision',
        start_offset: 612,
        end_offset: 663,
        line: 29,
        column: 24,
      },
    ],
  },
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
  /**
   * What replaces the content of the document of the examples, and the
   * document after it: its second revision. The examples of the writes that
   * follow each start from the document as the write before it left it.
   */
  replaceContent: {
    request: {
      content: DOCUMENT_FILE_REPLACED,
      change_note: 'Add the retry of a failed reconciliation',
    },
    /** The same parts for a file that holds no header. The path is the one of the document. */
    multipart: {
      change_note: 'Add the day before',
      header: JSON.stringify({
        title: 'Reconciliation report of 2026-11-29',
        type: 'runbook',
        collection: 'applications/checkout',
        owners: ['payments-platform'],
        runbook: { applications: ['applications/checkout'] },
      }),
      file: 'day,amount\n2026-11-27,1180.50\n2026-11-28,1214.00\n2026-11-29,1198.25\n',
    },
    /** The ETag a client sends to replace a file it read at the first revision. */
    ifMatch: `"${DOCUMENT_ID}-r1"`,
    after: documentAt(
      { revision: 2, written: REPLACED_AT, updated: '2026-11-29T19:31:12Z' },
      DOCUMENT_CONTENT_REPLACED,
    ),
    /** The file of the second revision, as the service stored it. */
    content: DOCUMENT_CONTENT_REPLACED,
  },
  /** A change of the header of the document of the examples without its file being sent, and the document after it: its third revision. */
  updateDocument: {
    request: {
      header: { tags: ['checkout', 'reconciliation', 'retry'], milestone: 'v2.2' },
      change_note: 'Retries belong to the next milestone',
    },
    ifMatch: `"${DOCUMENT_ID}-r2"`,
    after: documentAt(
      { revision: 3, written: CHANGED_AT, updated: '2026-11-29T19:40:27Z' },
      DOCUMENT_CONTENT_CHANGED,
      { tags: ['checkout', 'reconciliation', 'retry'], milestone: 'v2.2' },
    ),
  },
  /**
   * The versions of the document of the examples, the second page of them:
   * its first two, under a cursor that names the third. The document is at
   * its third revision.
   */
  versions: {
    request: { limit: 50, cursor: cursorOf({ revision: 3 }) },
    list: {
      current_revision: 3,
      versions: [
        versionSummary(
          { revision: 2, created_at: REPLACED_AT },
          DOCUMENT_CONTENT_REPLACED,
          'Add the retry of a failed reconciliation',
        ),
        versionSummary({ revision: 1, created_at: CREATED_AT }, DOCUMENT_CONTENT, null),
      ],
      next_cursor: null,
    },
  },
  /** The first version of the document of the examples, with its header. */
  version: {
    ...versionSummary({ revision: 1, created_at: CREATED_AT }, DOCUMENT_CONTENT, null),
    header: headerAt({ revision: 1, updated: '2026-11-29T19:24:05Z' }),
  },
  /** What writes the first version of the document of the examples again, and the document after it: its fourth revision. */
  revert: {
    request: { revision: 1, change_note: 'Go back to the first version' },
    ifMatch: `"${DOCUMENT_ID}-r3"`,
    after: DOCUMENT_REVERTED,
  },
  /** The document of the examples is deleted at its fourth revision. The body of a deletion is empty, so its 204 is its own example. */
  delete: {
    ifMatch: `"${DOCUMENT_ID}-r4"`,
  },
  /**
   * What brings the document of the examples back, and the document after it:
   * at its fourth revision, the one it had when it was deleted. In the
   * examples another document has taken its path meanwhile, so it comes back
   * at another one.
   */
  restore: {
    request: { path: RESTORED_PATH },
    ifMatch: `"${DOCUMENT_ID}-r4"`,
    after: { ...DOCUMENT_REVERTED, path: RESTORED_PATH },
  },
  /** A reference to the document of the examples, as a header writes a path. */
  reference: '/applications/checkout/prd/checkout-v2.md',
  /**
   * The template of a PRD, as the account alice reads it on the day of the
   * examples: a caller is the owner of the document a template starts, and a
   * template is dated with the day it is read (FR-H11).
   */
  templates: {
    type: 'prd' as const,
    prd: templateOf('prd', { actor: 'alice', today: new Date('2026-11-29T10:15:30Z') }),
  },
  /**
   * A page of the audit log: the two writes that changed the document of the
   * examples after its creation, as the client of the examples made them, in
   * the order of the list. Every filter is sent, and they leave these two
   * alone. The cursor names a time above every event of the examples, so that
   * the page starts with the newest.
   */
  auditList: {
    request: {
      document: DOCUMENT_ID,
      client: CLIENT_ID,
      actor: 'my-pipeline',
      action: ['document.updated', 'document.moved'],
      from: '2026-11-29',
      to: '2026-11-30',
      limit: 20,
      cursor: auditCursorAfter({
        ts: '2026-11-30T00:00:00.000000Z',
        id: 'ffffffff-7e41-9a6b-8f2d-ffffffffffff',
      }),
    },
    answer: {
      events: [
        {
          id: '01a228d2-b3f8-7e41-9a6b-9a0b1c2d3e4f',
          ts: CHANGED_AT,
          client_id: CLIENT_ID,
          actor: 'my-pipeline',
          action: 'document.updated',
          document_id: DOCUMENT_ID,
          revision: 3,
          request_id: '8d2e4f60-7a1b-4c3d-9e5f-102132435465',
          detail: {
            kind: 'header',
            from_revision: 2,
            revision: 3,
            change_note: 'Retries belong to the next milestone',
            authors: ['my-pipeline'],
            ...versionOf(DOCUMENT_CONTENT_CHANGED),
            fields: ['milestone', 'tags'],
          },
        },
        {
          // Its id is a UUIDv7, which carries the time of the write that made it.
          id: '01a228ca-3c00-7e41-9a6b-8c9d0e1f2a3b',
          ts: REPLACED_AT,
          client_id: CLIENT_ID,
          actor: 'my-pipeline',
          action: 'document.updated',
          document_id: DOCUMENT_ID,
          revision: 2,
          request_id: 'c4d5e6f7-8a9b-4c0d-8e1f-a2b3c4d5e6f7',
          detail: {
            kind: 'content',
            from_revision: 1,
            revision: 2,
            change_note: 'Add the retry of a failed reconciliation',
            authors: ['my-pipeline'],
            ...versionOf(DOCUMENT_CONTENT_REPLACED),
          },
        },
      ],
      next_cursor: null,
    },
  },
  /**
   * A page of the listing: every filter the table of the portal sends, the
   * count, and ten documents a page. The cursor is the one a page ends with
   * that held a document updated after the document of the examples, so the
   * page it asks for starts with that document. In the examples the filters
   * leave that document alone, so the page holds it and the count is one.
   */
  listing: {
    request: {
      ...LISTING_FILTERS,
      sort: 'updated:desc',
      limit: 10,
      cursor: cursorOf({
        sort: 'updated:desc',
        key: '2026-11-29T20:00:00.000Z',
        id: 'ffffffff-7e41-9a6b-8f2d-ffffffffffff',
      }),
      count: 'true',
    },
    answer: {
      documents: [{ ...DOCUMENT_FIRST, deleted_at: null }],
      next_cursor: null,
      count: 1,
    },
  },
  /**
   * The folders of the collection of the examples, under the filters of the
   * listing: one, the folder of the document of the examples, since the
   * filters leave that document alone.
   */
  folders: {
    request: LISTING_FILTERS,
    answer: {
      path: 'applications/checkout',
      folders: [{ path: 'applications/checkout/prd', count: 1 }],
    },
  },
  /**
   * The job that indexed the first revision of the document of the examples:
   * done at its first attempt. Its id is a UUIDv7, which carries the time of
   * its creation, a millisecond after the document's.
   */
  job: {
    id: JOB_ID,
    type: 'index',
    status: 'done',
    attempts: 1,
    max_attempts: MAX_JOB_ATTEMPTS,
    document_id: DOCUMENT_ID,
    revision: 1,
    created_at: CREATED_AT,
    run_at: CREATED_AT,
    locked_at: null,
    locked_by: null,
    finished_at: '2026-11-29T19:24:06.000Z',
    last_error: null,
  },
  /**
   * A job that is dead: its five attempts each ended by the time limit on the
   * same file. `last_error` says why, and once the cause is fixed an
   * administrator puts it back on the queue with `POST /v1/jobs/{id}/retry`.
   * It indexes a document that is in no other example.
   */
  deadJob: DEAD_JOB,
  /**
   * The dead job after an administrator put it back on the queue: due at
   * once, its attempts counted again, and saying why it died until it is done.
   */
  jobRetried: {
    ...DEAD_JOB,
    status: 'pending',
    attempts: 0,
    run_at: '2026-11-29T20:41:02.000Z',
    finished_at: null,
  },
  /**
   * The jobs that are dead for one document: the dead job of the examples. The
   * cursor names a job newer than any there is, so that the page starts with
   * the newest, as the cursor of the listing does.
   */
  jobList: {
    request: {
      status: 'dead',
      document_id: DEAD_JOB_DOCUMENT_ID,
      limit: 20,
      cursor: cursorOf({ id: 'ffffffff-7e42-8a6b-8f2d-ffffffffffff' }),
    },
    answer: { jobs: [DEAD_JOB], next_cursor: null },
  },
  /**
   * Keyword search over the document of the examples, once indexed: searching
   * for `ledger` matches both its summary and its Problem section, under every
   * listing filter and a cursor positioned above its score so the page starts
   * with it.
   */
  search: {
    request: {
      q: 'ledger',
      mode: 'keyword',
      lifecycle: 'active',
      collection: LISTING_FILTERS.collection,
      path: LISTING_FILTERS.path,
      type: LISTING_FILTERS.type,
      status: LISTING_FILTERS.status,
      stage: LISTING_FILTERS.stage,
      owner: LISTING_FILTERS.owner,
      tag: LISTING_FILTERS.tag,
      label: LISTING_FILTERS.label,
      classification: LISTING_FILTERS.classification,
      milestone: LISTING_FILTERS.milestone,
      updated_after: LISTING_FILTERS.updated_after,
      updated_before: LISTING_FILTERS.updated_before,
      limit: 20,
      // A cursor as a client pastes one back: `searchCursorAfter` of a page that ended at score 10, above the score of the document of the examples, so the page starts with it. Written out and not made at the load of the module, since the digest of the query it is bound to is computed asynchronously (`searchBindingOf`); a test holds this equal to what the function makes.
      cursor:
        'eyJtb2RlIjoia2V5d29yZCIsInEiOiJudnlVd2pNNEU5bV9hcXQ1bzFsQnRiZDY1emRPc2U2M0ptVklnZEwwazFFIiwic2NvcmUiOjEwLCJ1cGRhdGVkX2F0IjoiMjAyNi0xMS0yOVQyMDowMDowMC4wMDBaIiwiaWQiOiJmZmZmZmZmZi03ZTQxLTlhNmItOGYyZC1mZmZmZmZmZmZmZmYifQ',
      count: 'true',
    },
    answer: {
      query: 'ledger',
      mode: 'keyword',
      results: [
        {
          document: {
            ...DOCUMENT_FIRST,
            index_status: 'indexed',
            indexed_revision: 1,
          },
          score: 0.8,
          snippets: [
            {
              heading_path: 'Checkout v2: asynchronous payment reconciliation › Problem',
              text: 'The checkout waits for the <mark>ledger</mark> when a payment is captured, and a slow <mark>ledger</mark> slows every capture.',
              source: 'document',
              section_ord: 2,
              chunk_ord: 1,
            },
          ],
        },
      ],
      next_cursor: null,
      count: 1,
    },
  },
  /** An asset of the document of the examples: an SVG diagram served as an attachment with the sandboxing policy. */
  asset: ASSET_FIRST,
  assetContent: ASSET_CONTENT,
  assetVersion: ASSET_VERSION_1,
  assetsList: {
    request: {
      include_deleted: 'false' as const,
      only_deleted: 'false' as const,
    },
    answer: {
      document_id: DOCUMENT_ID,
      assets: [ASSET_FIRST],
    },
  },
  uploadAssets: {
    multipart: {
      files: [{ name: 'checkout-flow-upload.svg', content: ASSET_CONTENT }],
    },
    answer: {
      assets: [ASSET_FIRST],
    },
  },
  replaceAsset: {
    multipart: {
      file: { name: 'checkout-flow.svg', content: ASSET_CONTENT_V2 },
    },
    after: {
      ...ASSET_FIRST,
      size_bytes: ASSET_BYTES_V2.byteLength,
      sha256: ASSET_SHA256_V2,
      current_version: 2,
      updated_at: ASSET_UPDATED_AT,
    },
  },
  renameAsset: {
    request: { name: 'checkout-flow-v2.svg' },
    ifMatch: `"${ASSET_ID}-v1"`,
    after: {
      ...ASSET_FIRST,
      name: 'checkout-flow-v2.svg',
      updated_at: ASSET_UPDATED_AT,
    },
  },
  deleteAsset: {
    ifMatch: `"${ASSET_ID}-v1"`,
  },
  assetVersions: {
    request: { limit: 50, cursor: cursorOf({ version: 3 }) },
    list: {
      asset_id: ASSET_ID,
      name: 'checkout-flow.svg',
      current_version: 2,
      versions: [ASSET_VERSION_2, ASSET_VERSION_1],
      next_cursor: null,
    },
  },
  restoreAsset: {
    request: { name: 'checkout-flow-restored.svg' },
    ifMatch: `"${ASSET_ID}-v1"`,
    after: {
      ...ASSET_FIRST,
      name: 'checkout-flow-restored.svg',
    },
  },
} as const

/**
 * Top-level areas of the API reference, in the order of prd.md section 9
 * (FR-G3, R1.D2). Every operation carries one of these tags so `/docs` groups
 * every R1 route under its area.
 */
export const API_TAGS = [
  {
    name: 'Collections',
    description:
      'Top-level contexts (`initiatives`, `applications`, `infrastructure`) that group documents. Every document lives in exactly one collection.',
  },
  {
    name: 'Documents',
    description:
      'Create, read, update, move, soft-delete, restore, list and browse documents and collection folders, and resolve document references.',
  },
  {
    name: 'Versions',
    description:
      'Read immutable document revision history and revert a document to an earlier version.',
  },
  {
    name: 'Derived data',
    description:
      'Index-derived data for the current revision of a document, including extracted and resolved outgoing links.',
  },
  {
    name: 'Assets',
    description:
      'Upload, download, replace, rename, list versions of, soft-delete and restore files attached to a document.',
  },
  {
    name: 'Search',
    description:
      'Keyword search over live, currently-indexed documents with web search syntax, highlights and filters.',
  },
  {
    name: 'Templates',
    description:
      'Starter Markdown templates for each of the six document types, pre-filled for the caller.',
  },
  {
    name: 'Operations',
    description:
      'Inspect background indexing jobs, diagnose dead-letter failures and put dead jobs back on the queue.',
  },
  {
    name: 'Access and audit',
    description:
      'Manage scoped service clients and query the append-only audit log of every write and refused approval.',
  },
  {
    name: 'Meta',
    description:
      'Liveness, readiness, caller identity and the OpenAPI document itself. This reference page is served at `/docs`.',
  },
] as const

/**
 * Introduction of the OpenAPI document (`info.description`, R1.D2). Covers the
 * five cross-cutting conventions of the API: credentials, scopes, errors,
 * concurrency and pagination.
 */
export const API_INTRODUCTION = [
  'Stores, versions, indexes and searches R&D documents and their files for applications, agents and people.',
  '',
  '## Credentials',
  '',
  '`GET /healthz`, `GET /readyz`, `GET /v1/openapi.json` and `GET /docs` require no credentials. Every other route under `/v1/` requires an `Authorization` header (unknown paths under `/v1/` also answer `401` before `404` so routes are not enumerated):',
  '',
  '- **Service clients:** `Authorization: Bearer <token>`. Tokens start with `bp_` and are shown once when the client is created; the service stores only a hash and records `last_used_at`.',
  '- **Human accounts:** `Authorization: Basic <base64(name:password)>` against the configured account list, as the portal sends it.',
  '',
  `Missing or unrecognised credentials, or a scheme other than Basic and Bearer, return \`401\` (\`application/problem+json\`) with \`WWW-Authenticate: Bearer realm="${SERVICE_NAME}"\` — never a \`Basic\` challenge, so browsers do not open a native sign-in prompt. Call \`GET /v1/whoami\` to inspect the authenticated principal (\`kind\`, \`name\`, \`scopes\`).`,
  '',
  '## Scopes',
  '',
  'Human accounts hold every scope. A service token holds only the scopes granted when its client was created. Scopes are **literal** — no scope implies another (for example, `admin` does not include `docs:read` or `collections:admin`):',
  '',
  '| Scope | Allows |',
  '|---|---|',
  '| `docs:read` | Read documents, versions, outgoing links, assets, collections and templates; resolve references |',
  '| `docs:write` | Create documents, replace content, patch headers, move or rename documents, and revert versions |',
  '| `docs:delete` | Soft-delete and restore documents and assets; list deleted records (`include_deleted=true`, `only_deleted=true`) |',
  '| `assets:write` | Upload, replace and rename document assets |',
  '| `search` | Query `GET /v1/search` |',
  '| `collections:admin` | Create, update and archive collections |',
  '| `admin` | List, create and revoke service clients; list, read and retry jobs; query the audit log |',
  '',
  'Calling a route without its required scope returns `403` naming the required scope and the scopes held by the caller. **Approvals:** only a human account can set `status: approved` on a document; a service client is always refused with `403` regardless of its scopes, and the attempt is recorded in the audit log as `document.approval_refused`.',
  '',
  '## Errors',
  '',
  "Every error the API answers — except `GET /readyz` reporting an unavailable dependency as `503 application/json` — is an **RFC 9457** problem details document with `Content-Type: application/problem+json` and an `X-Request-Id` header matching `request_id` in the body. Two faults of a request body never reach the API, and get no document: a body over the server's own limit, which stands above every limit the API applies (64 MiB at the least), is refused with an empty `413`; and on the two routes that read an asset, a body that stops arriving for 30 seconds makes the server close the connection with no answer, since their 5 minutes are longer than the server waits for the next bytes. On every other route a request that is not complete in 30 seconds is answered `503`. Validation errors include an `errors` array (`path`, `message`, and 1-based `line` / `column` in UTF-16 code units for Markdown headers). Request-schema paths are prefixed with `body.`, `query.` or `param.`.",
  '',
  '| Status | `type` URI | Meaning |',
  '|---|---|---|',
  `| \`400\` | \`${PROBLEM_TYPE_BASE}request-validation\` | Malformed JSON/multipart, invalid path/query/body field, repeated single-valued parameter, or invalid cursor |`,
  `| \`401\` | \`${PROBLEM_TYPE_BASE}unauthorized\` | Missing or unrecognised credentials, or another scheme than Basic and Bearer |`,
  `| \`403\` | \`${PROBLEM_TYPE_BASE}forbidden\` | Missing required scope, or a service client tried to set \`status: approved\` |`,
  `| \`404\` | \`${PROBLEM_TYPE_BASE}not-found\` | Unknown route, or no live record exists at this identifier, path or name |`,
  `| \`409\` | \`${PROBLEM_TYPE_BASE}conflict\` | Unique name/path/id already taken, past deletion retention, or job not in \`dead\` state |`,
  `| \`412\` | \`${PROBLEM_TYPE_BASE}precondition-failed\` | \`If-Match\` does not match the current \`ETag\` |`,
  `| \`413\` | \`${PROBLEM_TYPE_BASE}payload-too-large\` | Document, asset or request body exceeds the service limit |`,
  `| \`415\` | \`${PROBLEM_TYPE_BASE}unsupported-media-type\` | \`Content-Type\` is not one the route accepts (case-insensitive) |`,
  `| \`422\` | \`${PROBLEM_TYPE_BASE}validation\` | Well-formed request breaks a domain rule: invalid header, disallowed asset bytes, or incompatible name |`,
  `| \`500\` | \`${PROBLEM_TYPE_BASE}internal\` | Unexpected server or storage error (details stay in the server log) |`,
  `| \`503\` | \`${PROBLEM_TYPE_BASE}request-timeout\` | The request was not answered within its time limit: 30 seconds on every route but the two that read an asset, the upload and the replacement, which have 5 minutes since their time is mostly the arrival of the body |`,
  '',
  '## Concurrency',
  '',
  'Optimistic concurrency control uses `ETag` and `If-Match`. Every answer that is a document — a read of it or of one of its versions, a change of its header, a replacement, a revert, a restoring — carries `ETag: "<document_id>-r<revision>"` and `Cache-Control: private, no-cache`, and so do the lists of its links and of its versions and the answer of `GET /v1/resolve`. A creation carries the ETag alone; a list of documents carries `Cache-Control` alone; a deletion, whose body is empty, carries neither. Every answer that is an asset — a download of its current version or of one version, a replacement, a rename, a restoring — carries `ETag: "<asset_id>-v<version>"` and `Cache-Control: private, no-cache`, and so does the list of its versions. An upload carries the ETag alone, and only for one file; a list of assets carries `Cache-Control` alone; a deletion carries neither.',
  '',
  'Document writes (`PUT /v1/documents/{id}/content`, `PATCH /v1/documents/{id}`, `POST /v1/documents/{id}/revert`, `DELETE /v1/documents/{id}`, `POST /v1/documents/{id}/restore`) and asset writes (`PATCH /v1/documents/{id}/assets/{name}`, `DELETE /v1/documents/{id}/assets/{name}`, `POST /v1/assets/{id}/restore`) honour `If-Match`. Its value is the `ETag` of the current revision or version, in quotes or without, a comma-separated list of them, or `*` for any: a client that read a document sends back what it read, and a write that landed in between makes the next one a `412` that names the current revision or version. A weak validator (`W/"…"`) never matches, whatever the revision. Omitting `If-Match` makes the write unconditional. Replacing a document or asset with identical content, or patching without effective changes, creates no new version. `If-None-Match` (`304`) is not supported in this version.',
  '',
  '## Pagination',
  '',
  'Paginated routes use **opaque keyset cursors** (`limit` and `cursor`), never offset pagination:',
  '',
  `- **Default / max \`limit\`:** \`${DEFAULT_PAGE_SIZE}\` / \`${MAX_PAGE_SIZE}\` on \`GET /v1/documents\`, \`GET /v1/documents/{id}/versions\`, \`GET /v1/documents/{id}/assets/{name}/versions\`, \`GET /v1/jobs\` and \`GET /v1/audit\`; \`${DEFAULT_SEARCH_LIMIT}\` / \`${MAX_SEARCH_LIMIT}\` on \`GET /v1/search\`.`,
  '- **Walking pages:** When more items follow, the response carries a non-null `next_cursor`. Pass it verbatim as `cursor` on the next request together with the same filters and `sort` (or `q` and `mode` for search). When no more items follow, `next_cursor` is `null`. A malformed cursor, or one whose order or query binding disagrees with the request, returns `400`.',
  '- **Counts:** `GET /v1/documents` and `GET /v1/search` accept `count=true` to include the total matching count. Other paginated routes omit total counts.',
  '- **Unpaginated lists:** `GET /v1/collections`, `GET /v1/clients`, `GET /v1/documents/folders`, `GET /v1/documents/{id}/links` and `GET /v1/documents/{id}/assets` return all matching items in one response.',
].join('\n')

const PROBLEM_REQUEST_ID = '01a228d5-4c00-7e41-9a6b-112233445566'

/** A problem as the reference shows it: its body, under the identifier of the request of the examples. */
const shown = (problem: Problem) => problemBody(problem, { requestId: PROBLEM_REQUEST_ID })

export type ProblemStatus = 400 | 401 | 403 | 404 | 409 | 412 | 413 | 415 | 422 | 500 | 503

/**
 * An example of each kind of problem, for a route that gives it for one
 * reason. The words are the service's and not the reference's own: a test
 * sends the request each one answers, and holds the answer equal to the
 * example on every field but the identifier of the request
 * (`test/integration/reference.test.ts`). The 413 alone names no limit,
 * since the limit is a setting of the service.
 */
const DEFAULT_PROBLEM_EXAMPLES: Record<ProblemStatus, Record<string, unknown>> = {
  // `GET /v1/documents?limit=notanumber`.
  400: shown(
    problems.requestValidation([
      { path: 'query.limit', message: 'Invalid input: expected number, received NaN' },
    ]),
  ),
  // A request without an Authorization header.
  401: shown(
    problems.unauthorized('This route needs the credentials of an account, or a service token.'),
  ),
  // A service client that holds docs:read alone, on a route that needs docs:write.
  403: shown(problems.forbidden('docs:write', ['docs:read'])),
  404: shown(problems.notFound('document')),
  // A client created a second time under its name.
  409: shown(
    problems.conflict(
      'A client named "my-pipeline" already exists. Revoke it first, or choose another name.',
    ),
  ),
  // An If-Match that names another revision than the first of the document of the examples.
  412: shown(
    problems.preconditionFailed(
      `If-Match does not hold the ETag of the current revision. The document is at revision 1, whose ETag is "${DOCUMENT_ID}-r1". Read it again, and send that ETag`,
    ),
  ),
  413: shown(
    problems.payloadTooLarge('The request body is larger than the limit the service reads.'),
  ),
  // A body sent as text/plain where the route reads JSON.
  415: shown(problems.unsupportedMediaType()),
  // The header of a file whose status is written as blessed, on the seventh line of the file.
  422: shown(
    problems.headerValidation([
      {
        path: 'status',
        message:
          'must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated',
        line: 7,
        column: 1,
      },
    ]),
  ),
  500: shown(problems.internal()),
  503: shown(problems.timeout()),
}

/**
 * The examples of the routes whose error says other words than the common
 * example of its status: an asset where the common one speaks of a document,
 * a header that came as JSON where the common one gives a place in a file,
 * a conflict or media type of another route, or a refusal that has the status
 * of a missing scope and is not one. Each is held to the answer of the service
 * as the common examples are.
 */
export const problemExamples = {
  /** A collection created with a slug that already exists. */
  collectionExists: shown(
    problems.conflict(
      'A collection with this slug exists already: applications/checkout. Choose another slug',
    ),
  ),
  /** A document created or moved onto a path another live document already holds. */
  documentPathTaken: shown(
    problems.conflict(
      'A document that is not deleted has this path already: applications/checkout/prd/checkout-v2.md. Choose another path',
    ),
  ),
  /** A deleted document restored while another live document holds its path. */
  restoreDocumentPathTaken: shown(
    problems.conflict(
      `A document that is not deleted has the path applications/checkout/prd/checkout-v2.md since this one was deleted: ${DOCUMENT_ID}. Restore this one at another path in applications/checkout, or move that one first`,
    ),
  ),
  /** An asset uploaded or renamed to a name another live asset of the document already holds. */
  assetNameTaken: shown(
    problems.conflict(
      `An asset with this name exists: ${ASSET_FIRST.name}. Use PATCH /v1/documents/${DOCUMENT_ID}/assets/${ASSET_FIRST.name} to replace it`,
    ),
  ),
  /** A deleted asset restored while another live asset of the document holds its name. */
  restoreAssetNameTaken: shown(
    problems.conflict(
      `An asset with this name exists: ${ASSET_FIRST.name} (${ASSET_ID}). Restore this asset under another name, or delete or rename that one first`,
    ),
  ),
  /** A job retried while it is not in the dead state. */
  jobNotDead: shown(
    problems.conflict(
      'The job is not dead. Only a dead job is put back on the queue: one that waits is taken by a worker, one that runs is being worked on, and one that is done has nothing left to do',
    ),
  ),
  /** An If-Match that names another version than the first of the asset of the examples. */
  staleAsset: shown(
    problems.preconditionFailed(
      `If-Match does not hold the ETag of the current asset version. The asset is at version 1, whose ETag is "${ASSET_ID}-v1". Read it again, and send that ETag`,
    ),
  ),
  /** An upload of a shell script: refused by its extension, whatever its bytes. */
  refusedAssetFile: shown(
    problems.validation([
      {
        path: 'body.file',
        message:
          '"deploy.sh" has a disallowed file extension ".sh". Executables, scripts and HTML files are not allowed',
      },
    ]),
  ),
  /** A replacement of an existing asset whose bytes begin with a script shebang. */
  refusedAssetBytes: shown(
    problems.validation([
      {
        path: 'body.file',
        message: `"${ASSET_FIRST.name}" contains an executable script (#!), which is not allowed`,
      },
    ]),
  ),
  /** The name notes.html for a live asset: refused as an upload of that name is. */
  refusedAssetName: shown(
    problems.validation([
      {
        path: 'body.name',
        message:
          '"notes.html" has a disallowed file extension ".html". Executables, scripts and HTML files are not allowed',
      },
    ]),
  ),
  /** A change of the header that names a collection the path of the document does not place it in. The header came as JSON, so the issue has no place in a file. */
  refusedHeaderChange: shown(
    problems.headerValidation([
      {
        path: 'collection',
        message:
          'names applications/ledger, but the path of the document places it in applications/checkout. To move the document to another collection, send path instead',
      },
    ]),
  ),
  /** A revert to a version whose Markdown header is written as one collection in braces, `{ … }`. */
  refusedRevert: shown(
    problems.headerValidation([
      {
        path: 'header',
        message: `is written as one collection in braces, { … }, so the fields the service stamps cannot be taken out of it and set anew. To make the document as it was at version 2, read that version, and send its file with PUT /v1/documents/${DOCUMENT_ID}/content, with the fields the service owns as the document holds them now`,
      },
    ]),
  ),
  /** The header of a file whose status is written as blessed, on the seventh line of the file. */
  refusedHeaderInFile: DEFAULT_PROBLEM_EXAMPLES[422],
  /**
   * The header of a file that names a collection that does not exist, on the
   * seventh line of the file: how a creation there is refused (FR-C2), by the
   * header module. A document moved there is refused on its path instead,
   * which is the example after this one.
   */
  noSuchCollectionOfTheHeader: shown(
    problems.headerValidation([
      {
        path: 'collection',
        message: 'names a collection that does not exist: applications/ledger',
        line: 7,
        column: 1,
      },
    ]),
  ),
  /** A document moved to a path in a collection that does not exist (FR-C2). */
  noSuchCollection: shown(
    problems.validation([
      {
        path: 'body.path',
        message: 'places the document in applications/ledger, which is not a collection',
      },
    ]),
  ),
  /** A service client that sets the status of a document to approved, which only a person may do (FR-U7). */
  approvalRefused: shown(
    problems.approvalRefused({
      path: 'status',
      message:
        'is set to approved, which only a person can do. A service client cannot approve a document',
    }),
  ),
  /**
   * The three answers of the authentication (routes/auth.ts), which every
   * authenticated route gives for one of its reasons. A token no client has,
   * or a wrong password, gets the second; a header with another scheme than
   * Basic or Bearer gets the third.
   */
  noCredentials: shown(
    problems.unauthorized('This route needs the credentials of an account, or a service token.'),
  ),
  notRecognised: shown(problems.unauthorized('The credentials are not recognised.')),
  anotherScheme: shown(
    problems.unauthorized(
      'The Authorization header carries "digest". This API takes Basic credentials or a Bearer token.',
    ),
  ),
  /** A document created with the id of one that exists: the header chose the id. */
  idTaken: shown(
    problems.conflict(
      `A document has the id ${DOCUMENT_ID} already. Leave the id out of the header, and the service gives the document one`,
    ),
  ),
  /** A collection created under the slug of one that is archived: a slug is never reused. */
  archivedSlug: shown(
    problems.conflict(
      `The collection ${ARCHIVED_COLLECTION} is archived, and the slug of a collection is never reused. Choose another slug`,
    ),
  ),
  /** A document brought back once its retention is over. */
  documentRetentionOver: shown(
    problems.conflict(
      `The document was deleted on ${DELETED_LONG_AGO}, more than ${RETENTION_DAYS} days ago, and can no longer be restored`,
    ),
  ),
  /** An asset brought back once its retention is over. */
  assetRetentionOver: shown(
    problems.conflict(
      `The asset was deleted on ${DELETED_LONG_AGO}, more than ${RETENTION_DAYS} days ago, and can no longer be restored`,
    ),
  ),
  /** An asset of a document that is deleted: the document comes back first. */
  assetOfDeletedDocument: shown(
    problems.conflict(
      `The document (${DOCUMENT_ID}) that owns this asset is deleted. Restore the document first`,
    ),
  ),
  /** A field of a header that came as JSON, on a change: refused as a field of a file is, with no place in a file. */
  refusedFieldOfChange: shown(
    problems.headerValidation([
      {
        path: 'status',
        message:
          'must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated',
      },
    ]),
  ),
  /** A change of the header of a document whose file cannot take it: the header is one collection in braces, or not plain lines. The answer asks for the whole file. */
  cannotChangeInPlace: shown(
    problems.headerValidation([
      {
        path: 'header',
        message:
          'is written as one collection in braces, { … }, or not as plain `key: value` lines, so a field of it cannot be changed on its own. Send the whole file with PUT /v1/documents/{id}/content',
      },
    ]),
  ),
  /**
   * The header of a file that names a collection that is archived, on the
   * seventh line of the file: a creation there is refused, as one in a
   * collection that is not there is (`noSuchCollectionOfTheHeader`).
   */
  archivedCollectionOfTheHeader: shown(
    problems.headerValidation([
      {
        path: 'collection',
        message:
          'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
        line: 7,
        column: 1,
      },
    ]),
  ),
  /** A document moved to a path in a collection that is archived (FR-C2). */
  archivedCollection: shown(
    problems.validation([
      {
        path: 'body.path',
        message: `places the document in ${ARCHIVED_COLLECTION}, which is archived, and an archived collection takes no document, new or moved. Move the document to a collection that is active`,
      },
    ]),
  ),
  /** The header of a replacement that names another collection than the one the document is in: a replacement cannot move it. */
  anotherCollectionInFile: shown(
    problems.headerValidation([
      {
        path: 'collection',
        message:
          'names applications/ledger, but the path of the document places it in applications/checkout',
        line: 7,
        column: 1,
      },
    ]),
  ),
  /**
   * A revert to a version whose file names the collection the document was
   * in then, written so that the line cannot be changed where it stands: the
   * collection of the header follows the path of the document.
   */
  collectionCannotChange: shown(
    problems.headerValidation([
      {
        path: 'header',
        message:
          'uses a YAML anchor that a field to change defines, and another field stands for it. That field cannot be changed on its own. Send the whole file with PUT /v1/documents/{id}/content',
      },
    ]),
  ),
  /** A file whose bytes are those of another type than the one its path names. */
  fileOfAnotherType: shown(
    problems.validation([
      { path: 'body.file', message: 'is not a .pdf file: its bytes are those of a .png file' },
    ]),
  ),
  /** An upload of a script under an extension that is allowed: refused by its bytes. */
  refusedScript: shown(
    problems.validation([
      {
        path: 'body.file',
        message: '"deploy.txt" contains an executable script (#!), which is not allowed',
      },
    ]),
  ),
  /** An upload of bytes of no type the service recognises, under the extension of a binary type. */
  unrecognisedBytes: shown(
    problems.validation([
      {
        path: 'body.file',
        message:
          '"checkout-flow.png" is of no binary type the service recognises, and is not valid UTF-8 text',
      },
    ]),
  ),
} as const

/** The 400 issue emitted whenever a `:id` path parameter is not a UUID. */
export const BAD_UUID_ISSUE: ProblemIssue = { path: 'param.id', message: 'must be a UUID' }

/** An example with its name, as OpenAPI writes one of a set. */
export interface NamedExample {
  summary: string
  value: Record<string, unknown>
}

/** One of a set of named examples of a status. */
export const namedExample = (summary: string, value: Record<string, unknown>): NamedExample => ({
  summary,
  value,
})

/**
 * The body of an error response in the reference: the schema of every
 * problem and its example, which is checked against the schema when the
 * service loads. Outside the 400 and the 413, a status with more than one
 * reason, such as the 403 of a write on a document, has an example per
 * reason, named; the reference page shows them one beside the other (FR-G3).
 * The 400 carries one, on a parameter or the body of its route, since its
 * reasons are the ways a request does not match what the route reads; and the
 * 413 one that names no limit, since the limit is a setting of the service.
 * OpenAPI lets a media type carry either the one or the set, never both.
 */
export function problemContent(examples: {
  example?: Record<string, unknown>
  examples?: Record<string, NamedExample>
}) {
  if (examples.example !== undefined && examples.examples !== undefined) {
    throw new Error('OpenAPI problemContent cannot set both example and examples')
  }
  for (const example of examples.example === undefined ? [] : [examples.example])
    checkedAgainst(problemSchema, example)
  for (const example of Object.values(examples.examples ?? {}))
    checkedAgainst(problemSchema, example.value)
  return {
    'application/problem+json': {
      schema: problemDocument,
      ...(examples.example === undefined ? {} : { example: examples.example }),
      ...(examples.examples === undefined ? {} : { examples: examples.examples }),
    },
  }
}

/** An error response with RFC 9457 problem details and a schema-checked example. */
export function problemResponseDocument(
  status: ProblemStatus,
  description: string,
  options: {
    example?: Record<string, unknown>
    examples?: Record<string, NamedExample>
    headers?: Record<string, { description: string; schema: { type: 'string' } }>
  } = {},
) {
  return {
    description,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    content: problemContent(
      options.example === undefined && options.examples === undefined
        ? { example: DEFAULT_PROBLEM_EXAMPLES[status] }
        : { example: options.example, examples: options.examples },
    ),
  }
}

/** The 500 and 503 responses every ordinary route can give. */
export const serverProblems = {
  500: problemResponseDocument(500, 'Internal server error.'),
  503: problemResponseDocument(
    503,
    'The request took longer than the 30 seconds the service allows.',
  ),
}

/**
 * The 500 and 503 responses for asset upload and replacement, which have five
 * minutes. A body that stops arriving is not one of them: the server waits
 * 30 seconds for the next bytes and then closes the connection, with no
 * answer (measured in the review of R1.D2).
 */
export const assetServerProblems = {
  500: serverProblems[500],
  503: problemResponseDocument(
    503,
    'The upload or replacement took longer than the 5 minutes allowed (`ASSET_BODY_TIMEOUT_MS`). A body that stops arriving gets no answer at all: after 30 seconds without its next bytes, the server closes the connection.',
  ),
}

/** The `application/problem+json` timeout media type, shared by `/readyz`'s dual 503 response. */
export const timeoutProblemContent = problemContent({
  example: DEFAULT_PROBLEM_EXAMPLES[503],
})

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

/**
 * The 401 response of every authenticated route under `/v1`: the three
 * answers the authentication gives, an example per reason.
 */
export const unauthenticatedProblem = problemResponseDocument(
  401,
  'No credentials, credentials that are not recognised, or a scheme other than Basic and Bearer.',
  {
    headers: {
      'WWW-Authenticate': {
        description: `Bearer challenge (\`Bearer realm="${SERVICE_NAME}"\`). Never a Basic challenge.`,
        schema: { type: 'string' },
      },
    },
    examples: {
      noCredentials: namedExample('No credentials.', { ...problemExamples.noCredentials }),
      notRecognised: namedExample('Credentials that are not recognised.', {
        ...problemExamples.notRecognised,
      }),
      anotherScheme: namedExample('A scheme other than Basic or Bearer.', {
        ...problemExamples.anotherScheme,
      }),
    },
  },
)

/**
 * The scopes the service client of an example holds: one scope that is not
 * the one the route needs. A client is created with at least one scope, so
 * a client refused for a scope always holds some other.
 */
const HELD_BESIDE = (scope: Scope): [Scope] =>
  scope === 'docs:read' ? ['docs:write'] : ['docs:read']

/**
 * A 403 response naming the scope a service client must hold. On a write
 * that may approve a document, a second example shows the refusal of a
 * service client that tried: the same status, and other words (FR-U7).
 */
export function forbiddenForScope(scope: Scope, description?: string, mayApprove = false) {
  const withoutTheScope = namedExample(
    'A service client without the scope.',
    shown(problems.forbidden(scope, HELD_BESIDE(scope))),
  )
  return problemResponseDocument(
    403,
    description ?? `The caller is a service client without the \`${scope}\` scope.`,
    mayApprove
      ? {
          examples: {
            withoutTheScope,
            approvalByAServiceClient: namedExample(
              'A service client that sets the status to approved, which only a person may do.',
              { ...problemExamples.approvalRefused },
            ),
          },
        }
      : { example: withoutTheScope.value },
  )
}

/** A 403 response for a listing route that needs `docs:read`, and `docs:delete` when deleted records are requested. */
export function forbiddenForDeletedListing(description: string) {
  return problemResponseDocument(403, description, {
    examples: {
      withoutReadScope: namedExample(
        'A service client without the docs:read scope.',
        shown(problems.forbidden('docs:read', HELD_BESIDE('docs:read'))),
      ),
      withoutDeleteScope: namedExample(
        'A service client with docs:read that asks for deleted records without the docs:delete scope.',
        shown(problems.forbidden('docs:delete', ['docs:read'])),
      ),
    },
  })
}

/** The 401 and 403 responses of an authenticated route guarded by a scope. */
export function authenticationProblemsFor(scope: Scope, forbiddenDescription?: string) {
  return {
    401: unauthenticatedProblem,
    403: forbiddenForScope(scope, forbiddenDescription),
  }
}

/** A 404 response naming the missing resource kind in its example. */
export function notFoundProblem(what: string, description: string) {
  return problemResponseDocument(404, description, {
    example: shown(problems.notFound(what)),
  })
}

/** What a 404 names as missing when more than one thing can be, under the name of its example. */
const MISSING = {
  document: [
    'noDocument',
    namedExample(
      'No document that is not deleted has this identifier.',
      shown(problems.notFound('document')),
    ),
  ],
  asset: [
    'noAsset',
    namedExample(
      'The document has no live asset with this name.',
      shown(problems.notFound('asset')),
    ),
  ],
  version: [
    'noVersion',
    namedExample(
      'The document has no version with this number.',
      shown(problems.notFound('version')),
    ),
  ],
} as const

/** A 404 response with more than one reason: an example per reason, each naming what is missing. */
export function notFoundProblems(
  description: string,
  ...missing: readonly (keyof typeof MISSING)[]
) {
  return problemResponseDocument(404, description, {
    examples: Object.fromEntries(missing.map((kind) => MISSING[kind])),
  })
}

/** A 400 request-validation response whose example names an actual parameter or body field of the route. */
export function requestValidationProblem(description: string, issue: ProblemIssue) {
  return problemResponseDocument(400, description, {
    example: shown(problems.requestValidation([issue])),
  })
}

/** A 400 response for a route whose `:id` path parameter must be a UUID. */
export function badUuidProblem(description = 'The identifier is not a UUID.') {
  return requestValidationProblem(description, BAD_UUID_ISSUE)
}

/** A 415 response whose example carries the route's own accepted-media-type message. */
export function unsupportedMediaTypeProblem(detail: string, description = detail) {
  return problemResponseDocument(415, description, {
    example: shown(problems.unsupportedMediaType(detail)),
  })
}

/**
 * The 400, 413 and 415 responses of a route that reads a JSON body, with a
 * 400 example of its own. None of these routes reads a query.
 */
export function bodyProblemsFor(
  issue: ProblemIssue,
  description = 'The body does not match the schema.',
) {
  return {
    400: requestValidationProblem(description, issue),
    413: problemResponseDocument(
      413,
      'The request body is larger than the limit the service reads.',
    ),
    415: problemResponseDocument(415, 'The body was not sent as JSON.'),
  }
}
