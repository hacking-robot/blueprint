/**
 * Answers of the API as the screens read them, in the shapes its document
 * gives. A test changes what it needs; the rest is a document of each kind
 * that could have come from the service.
 */
import type {
  Collection,
  Document,
  DocumentLinks,
  DocumentList,
  FolderList,
  Job,
  ListedDocument,
  Version,
} from '../../src/api/client'
import { ApiProblemError } from '../../src/api/problems'

export const IDs = {
  checkout: '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a',
  prd: '01a228c4-0000-7000-8000-000000000001',
  adr: '01a228c4-0000-7000-8000-000000000002',
  deploy: '01a228c4-0000-7000-8000-000000000003',
  flow: '01a228c5-0000-7000-8000-000000000011',
} as const

/** A refusal of the API, as its client throws it: what a test wants thrown for a call that the API refused. */
export function aRefusal(
  status: number,
  title: string,
  more: {
    readonly detail?: string
    readonly requestId?: string
    readonly retryAfter?: number
  } = {},
): ApiProblemError {
  return new ApiProblemError(
    {
      type: 'about:blank',
      status,
      title,
      ...(more.detail === undefined ? {} : { detail: more.detail }),
      ...(more.requestId === undefined ? {} : { request_id: more.requestId }),
    },
    more.retryAfter === undefined ? {} : { retryAfter: String(more.retryAfter) },
  )
}

/** A date and a time far enough from now that "2 days ago" never changes around it. */
export const WHEN = {
  created: '2026-11-20T09:00:00.000Z',
  updated: '2026-11-28T16:30:00.000Z',
  approved: '2026-11-27T10:00:00.000Z',
} as const

export interface DocumentFields {
  readonly id?: string
  readonly path?: string
  readonly title?: string
  readonly type?: Document['header']['type']
  readonly status?: Document['header']['status']
  readonly stage?: NonNullable<Document['header']['stage']>
  readonly owners?: readonly string[]
  readonly authors?: readonly string[]
  readonly reviewers?: readonly string[]
  readonly summary?: string
  readonly tags?: readonly string[]
  readonly labels?: Record<string, string>
  readonly milestone?: string
  readonly revision?: number
  readonly index_status?: Document['index_status']
  readonly indexed_revision?: number | null
  readonly media_type?: string
  readonly size_bytes?: number
  readonly updated_at?: string
  readonly created_at?: string
  readonly approved_by?: string
  readonly approved_at?: string
  readonly aliases?: readonly string[]
  readonly supersedes?: readonly string[]
  readonly superseded_by?: string
  readonly related?: readonly string[]
  /** The block of the type, as the header names it. */
  readonly block?: Record<string, unknown>
}

/** A document with the header of its type, as a read of it answers it. */
export function aDocument(fields: DocumentFields = {}): Document {
  const type = fields.type ?? 'prd'
  const id = fields.id ?? IDs.prd
  const path = fields.path ?? 'applications/checkout/prd/checkout-v2.md'
  const revision = fields.revision ?? 4
  const blocks: Record<string, Record<string, unknown>> = {
    prd: {
      priority: 'P1',
      initiative: 'initiatives/psd2',
      applications: ['applications/checkout'],
      infrastructure: [],
      stakeholders: ['payments-platform'],
    },
    architecture: {
      level: 'container',
      views: ['container'],
      applications: ['applications/checkout'],
      infrastructure: ['infrastructure/kafka'],
      initiatives: [],
      decisions: ['applications/checkout/adr/2026-11-12-use-outbox-for-events.md'],
      quality_attributes: [],
    },
    adr: { date: '2026-11-12', decision_makers: ['alice'], consulted: [], informed: [] },
    rfc: { start_date: '2026-11-01', discussion: 'https://example.atlassian.net/browse/PAY-142' },
    runbook: { applications: ['applications/checkout'], infrastructure: [] },
    guide: { applies_to: ['applications/checkout'] },
  }
  return {
    id,
    path,
    collection: path.split('/').slice(0, 2).join('/'),
    media_type: fields.media_type ?? 'text/markdown',
    size_bytes: fields.size_bytes ?? 5_120,
    sha256: 'a'.repeat(64),
    revision,
    index_status: fields.index_status ?? 'indexed',
    indexed_revision: fields.indexed_revision === undefined ? revision : fields.indexed_revision,
    aliases: [...(fields.aliases ?? [])],
    created_at: fields.created_at ?? WHEN.created,
    updated_at: fields.updated_at ?? WHEN.updated,
    header: {
      schema_version: 1,
      title: fields.title ?? 'Checkout v2: asynchronous payment reconciliation',
      type,
      collection: path.split('/').slice(0, 2).join('/'),
      ...(fields.summary === undefined ? {} : { summary: fields.summary }),
      status: fields.status ?? 'in-review',
      ...(fields.stage === undefined ? {} : { stage: fields.stage }),
      owners: [...(fields.owners ?? ['payments-platform'])],
      authors: [...(fields.authors ?? ['alice'])],
      reviewers: [...(fields.reviewers ?? ['bob', 'carol'])],
      tags: [...(fields.tags ?? ['checkout', 'reconciliation'])],
      labels: { ...(fields.labels ?? { team: 'payments' }) },
      classification: 'internal',
      language: 'en',
      ...(fields.milestone === undefined ? {} : { milestone: fields.milestone }),
      links: [{ url: 'https://example.atlassian.net/browse/PAY-142', type: 'issue' }],
      related: [...(fields.related ?? [])],
      supersedes: [...(fields.supersedes ?? [])],
      ...(fields.superseded_by === undefined ? {} : { superseded_by: fields.superseded_by }),
      id,
      created: '2026-11-20',
      updated: fields.updated_at ?? WHEN.updated,
      revision,
      ...(fields.approved_by === undefined ? {} : { approved_by: fields.approved_by }),
      ...(fields.approved_at === undefined ? {} : { approved_at: fields.approved_at }),
      aliases: [...(fields.aliases ?? [])],
      [type]: { ...(blocks[type] ?? {}), ...(fields.block ?? {}) },
    } as Document['header'],
  }
}

/** A document as a list answers it: with when it was deleted, which is never for one that is not. */
export function aListedDocument(fields: DocumentFields = {}): ListedDocument {
  return { ...aDocument(fields), deleted_at: null }
}

export function aList(
  documents: readonly ListedDocument[],
  more: { count?: number; next?: string } = {},
): DocumentList {
  return {
    documents: [...documents],
    next_cursor: more.next ?? null,
    count: more.count ?? null,
  }
}

export interface CollectionFields {
  readonly id?: string
  readonly kind?: Collection['kind']
  readonly slug?: string
  readonly name?: string
  readonly description?: string | null
  readonly owners?: readonly string[]
  readonly status?: Collection['status']
  readonly archived_at?: string | null
  readonly labels?: Record<string, string>
}

export function aCollection(fields: CollectionFields = {}): Collection {
  const kind = fields.kind ?? 'application'
  const slug = fields.slug ?? 'checkout'
  const archived = (fields.status ?? 'active') === 'archived'
  return {
    id: fields.id ?? IDs.checkout,
    kind,
    slug,
    address: `${{ initiative: 'initiatives', application: 'applications', infrastructure: 'infrastructure' }[kind]}/${slug}`,
    name: fields.name ?? 'Checkout',
    description:
      fields.description === undefined
        ? 'The checkout service and its contracts with ledger, pricing and the message bus.'
        : fields.description,
    owners: [...(fields.owners ?? ['payments-platform'])],
    default_classification: null,
    labels: { ...(fields.labels ?? {}) },
    status: archived ? 'archived' : 'active',
    created_at: WHEN.created,
    updated_at: WHEN.updated,
    archived_at: archived ? (fields.archived_at ?? WHEN.updated) : null,
  }
}

export function folders(path: string, list: readonly [string, number][]): FolderList {
  return { path, folders: list.map(([folder, count]) => ({ path: folder, count })) }
}

export function aVersion(revision = 2, fields: Partial<Version> = {}): Version {
  return {
    revision,
    author: 'alice',
    author_client_id: null,
    created_at: WHEN.created,
    change_note: null,
    sha256: 'b'.repeat(64),
    size_bytes: 4_096,
    header: aDocument({ revision }).header,
    ...fields,
  }
}

export function aJob(fields: Partial<Job> = {}): Job {
  return {
    id: '01a228e7-8418-7e42-9a6b-1c2d3e4f5a6b',
    type: 'index',
    status: 'dead',
    attempts: 5,
    max_attempts: 5,
    document_id: IDs.prd,
    revision: 4,
    created_at: WHEN.updated,
    run_at: WHEN.updated,
    locked_at: null,
    locked_by: null,
    finished_at: WHEN.updated,
    last_error: 'The Markdown parser took longer than 30 s',
    ...fields,
  }
}

export function theLinks(fields: Partial<DocumentLinks> = {}): DocumentLinks {
  return {
    document_id: IDs.prd,
    current_revision: 4,
    index_status: 'indexed',
    indexed_revision: 4,
    links: [],
    ...fields,
  }
}

/** The Markdown of a document with what the Read screen draws: its header, then a body with a heading, a table, code, a diagram and links. */
export const MARKDOWN = [
  '---',
  'schema_version: 1',
  'title: "Checkout v2: asynchronous payment reconciliation"',
  'type: prd',
  'status: in-review',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'prd:',
  '  priority: P1',
  'id: 01a228c4-0000-7000-8000-000000000001',
  'created: 2026-11-20',
  'updated: 2026-11-28T16:30:00.000Z',
  'revision: 4',
  '---',
  '',
  '# Checkout v2',
  '',
  'The checkout waits for the ledger when a payment is captured.',
  '',
  '## Goals',
  '',
  '- [ ] Reconcile in a job',
  '- [x] Report differences',
  '',
  '## 🚀 Non-goals',
  '',
  '| Area | In scope |',
  '|---|---|',
  '| Refunds | no |',
  '',
  '```ts',
  'const answer = (x: number): string => `<b>$' + '{x}</b>`',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  a[Capture] --> b{Indexed?}',
  '```',
  '',
  'See [the outbox guide](https://blueprint.example/v1/documents/01a228c4-0000-7000-8000-000000000002#decision),',
  '[overview](#checkout-v2), [the spec](https://example.com/spec) and [missing](./missing.md).',
  '',
  '![Checkout flow](https://blueprint.example/v1/documents/01a228c4-0000-7000-8000-000000000001/assets/checkout-flow.svg)',
  '',
  'Raw: <script>window.__pwned = 1</script><b>bold</b>',
  '',
  '## Goals',
  '',
].join('\n')

/** The same body, with the header taken off: what the Read screen renders. */
export const BODY = MARKDOWN.slice(MARKDOWN.indexOf('---', 4) + 4)
