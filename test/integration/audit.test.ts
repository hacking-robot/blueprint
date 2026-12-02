import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import { type AuditPosition, auditPositionIn } from '../../src/domain/audit'
import type { Principal } from '../../src/domain/auth/principal'
import type { Scope } from '../../src/domain/auth/scopes'
import { cursorOf } from '../../src/domain/cursor'
import { newId } from '../../src/domain/ids'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { type AuthService, createAuthService } from '../../src/services/auth/service'
import {
  type CollectionService,
  createCollectionService,
} from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { auditStatement } from '../../src/storage/db/audit'
import { runMigrations } from '../../src/storage/db/migrate'
import { PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/**
 * The audit log against PostgreSQL and the object store (R1.13; prd.md, FR-U3
 * and FR-U4; architecture.md, section 9.8). Every event of the story is made
 * by the service itself, through its routes, and the checks that end the task
 * are the first three: the log answers by document, by client and by time
 * range.
 */

const LIMIT = 2 * 1024 * 1024
const alice: Principal = { kind: 'human', name: 'alice' }
const nextRequest = () => `req_${crypto.randomUUID()}`

interface Event {
  id: string
  ts: string
  client_id: string | null
  actor: string
  action: string
  document_id: string | null
  revision: number | null
  request_id: string
  detail: Record<string, unknown>
}
interface Page {
  events: Event[]
  next_cursor: string | null
}

let container: StartedPostgreSqlContainer | undefined
let store: LocalObjectStore | undefined
let database: Database
let auth: AuthService
let collections: CollectionService
let documents: DocumentService
let app: ReturnType<typeof createApp>
/** Two service clients: one that writes documents, and one that administers. */
let pipeline: { id: string; token: string }
let admin: { id: string; token: string }
/** The document whose story the tests read back, and a second one. */
let story: { id: string }
let other: { id: string }

const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })
const asBob = () => ({ Authorization: basicCredentials('bob', 'bob-password') })
const asPipeline = () => ({ Authorization: `Bearer ${pipeline?.token}` })
const asAdmin = () => ({ Authorization: `Bearer ${admin?.token}` })

/** A request with a JSON body. */
const json = (method: string, headers: Record<string, string>, body: unknown): RequestInit => ({
  method,
  headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

/** A file of a runbook, as the service accepts it. */
const file = (title: string, collection = 'applications/checkout'): string =>
  [
    '---',
    `title: "${title}"`,
    'type: runbook',
    `collection: ${collection}`,
    'owners: [payments-platform]',
    'runbook: {}',
    '---',
    '',
    `# ${title}`,
    '',
    'Rotate the keys of the checkout service without an outage.',
    '',
  ].join('\n')

async function list(query: string, headers: Record<string, string>): Promise<Page> {
  const response = await app.request(`/v1/audit${query}`, { headers })
  expect(response.status, query).toBe(200)
  expect(response.headers.get('Cache-Control'), query).toBe('private, no-cache')
  return (await response.json()) as Page
}

/** Reads a list to its end, seven events to a page, and returns every event in the order of the walk. */
async function walk(query: string, headers: Record<string, string>): Promise<Event[]> {
  const seen: Event[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await list(
      `${query}${query === '' ? '?' : '&'}${cursor === undefined ? '' : `cursor=${cursor}&`}limit=7`,
      headers,
    )
    seen.push(...page.events)
    if (page.next_cursor === null) return seen
    // A cursor names the last event of the page: its time as the store keeps it, to the microsecond, and its identifier.
    const position = auditPositionIn(page.next_cursor)
    expect(position?.id, query).toBe(page.events.at(-1)?.id)
    expect(position?.ts, query).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    expect(seen.length, query).toBeLessThan(10_000)
    cursor = page.next_cursor
  }
}

/** Writes events by hand at times of the test's choosing, since the service writes each at the time of its write. Answers their identifiers. */
async function writeEvents(
  rows: readonly { ts: string; actor: string; action: string; document_id?: string }[],
): Promise<string[]> {
  const ids = rows.map(() => newId())
  await database.pool.query(
    `insert into audit_events (id, ts, actor, action, document_id, request_id)
     select * from unnest($1::uuid[], $2::timestamptz[], $3::text[], $4::text[], $5::uuid[], $6::text[])`,
    [
      ids,
      rows.map((row) => row.ts),
      rows.map((row) => row.actor),
      rows.map((row) => row.action),
      rows.map((row) => row.document_id ?? null),
      rows.map(() => nextRequest()),
    ],
  )
  return ids
}

beforeAll(async () => {
  ;[container, store] = await Promise.all([
    new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
    startRustFS(),
  ])
  const logger = pino({ level: 'silent' })
  database = createDatabase(container.getConnectionUri(), logger)
  await runMigrations(database.pool)
  const blobs = new S3BlobStore({
    client: createS3Client({
      endpoint: store.endpoint,
      region: LOCAL_S3_REGION,
      accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
      secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
      forcePathStyle: true,
      checksumMode: 'WHEN_SUPPORTED',
    }),
    bucket: 'blueprint-audit',
    region: LOCAL_S3_REGION,
    logger,
  })
  await blobs.ensureBucket()
  auth = createAuthService({ database, logger })
  collections = createCollectionService({ database })
  documents = createDocumentService({
    database,
    blobs,
    documentBytes: LIMIT,
    retentionDeletedDays: RETENTION_DELETED_DAYS,
    publicBaseUrl: PUBLIC_BASE_URL,
    logger,
  })
  app = createApp({
    role: 'all',
    logger,
    readiness: { check: async () => READY },
    auth,
    collections,
    documents,
    assets: createAssetService({
      database,
      blobs,
      assetBytes: 25 * 1024 * 1024,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      logger,
    }),
    jobs: createJobService({ database }),
    search: createSearchService({ database }),
    audit: createAuditService({ database }),
    verifyPassword: (name, password) =>
      (name === 'alice' && password === 'alice-password') ||
      (name === 'bob' && password === 'bob-password'),
    documentBytes: LIMIT,
    assetBytes: 25 * 1024 * 1024,
    publicBaseUrl: PUBLIC_BASE_URL,
  })

  const clients: [string, readonly Scope[]][] = [
    ['pipeline', ['docs:read', 'docs:write']],
    ['ops-bot', ['docs:read', 'admin']],
  ]
  const made = []
  for (const [name, scopes] of clients) {
    made.push(await auth.createClient({ name, scopes: [...scopes] }, alice, nextRequest()))
  }
  pipeline = { id: made[0]?.client.id ?? '', token: made[0]?.token ?? '' }
  admin = { id: made[1]?.client.id ?? '', token: made[1]?.token ?? '' }

  for (const slug of ['checkout', 'ledger']) {
    const created = await app.request(
      '/v1/collections',
      json('POST', asAlice(), {
        kind: 'application',
        slug,
        name: slug,
        owners: ['payments-platform'],
      }),
    )
    expect(created.status, slug).toBe(201)
  }
}, 180_000)

afterAll(async () => {
  await database?.close()
  await store?.stop()
  await container?.stop()
}, 60_000)

describe('the story the audit log tells', () => {
  /** The events about the document of the story, the oldest first, as its writes made them. */
  const ABOUT_STORY = [
    'document.created',
    'document.updated',
    'document.updated',
    'document.approval_refused',
    'document.updated',
    'document.moved',
    'document.deleted',
    'document.restored',
  ] as const

  beforeAll(async () => {
    // A service client creates the document, and replaces its file.
    const created = await app.request(
      '/v1/documents',
      json('POST', asPipeline(), {
        path: 'applications/checkout/runbooks/rotate-keys.md',
        content: file('Rotate the keys'),
      }),
    )
    expect(created.status).toBe(201)
    story = { id: ((await created.json()) as { document: { id: string } }).document.id }
    const replaced = await app.request(
      `/v1/documents/${story.id}/content`,
      json('PUT', asPipeline(), {
        content: file('Rotate the keys').replace(
          'without an outage',
          'without an outage, one key at a time',
        ),
        change_note: 'One key at a time',
      }),
    )
    expect(replaced.status).toBe(200)
    // Separate submitted from replaced across a millisecond boundary so millisecond-granular `from` assertions stay deterministic.
    await Bun.sleep(2)
    // A person submits it for review.
    const submitted = await app.request(
      `/v1/documents/${story.id}`,
      json('PATCH', asAlice(), {
        header: { status: 'in-review' },
        change_note: 'Ready for review',
      }),
    )
    expect(submitted.status).toBe(200)
    // The service client tries to approve it: refused, and written down.
    const refused = await app.request(
      `/v1/documents/${story.id}`,
      json('PATCH', asPipeline(), { header: { status: 'approved' } }),
    )
    expect(refused.status).toBe(403)
    // `refused` writes no blob, so without a pause `approved` can begin in the same UTC millisecond and make `to=${approvedAt}` drop `refused`.
    await Bun.sleep(2)
    // Another person approves it.
    const approved = await app.request(
      `/v1/documents/${story.id}`,
      json('PATCH', asBob(), { header: { status: 'approved' } }),
    )
    expect(approved.status).toBe(200)
    // The service client moves it inside its collection.
    const moved = await app.request(
      `/v1/documents/${story.id}`,
      json('PATCH', asPipeline(), { path: 'applications/checkout/runbooks/keys/rotate-keys.md' }),
    )
    expect(moved.status).toBe(200)
    // A person deletes it, and brings it back.
    const deleted = await app.request(`/v1/documents/${story.id}`, {
      method: 'DELETE',
      headers: asAlice(),
    })
    expect(deleted.status).toBe(204)
    const restored = await app.request(`/v1/documents/${story.id}/restore`, {
      method: 'POST',
      headers: asAlice(),
    })
    expect(restored.status).toBe(200)
    // A person creates a second document, in another collection.
    const second = await app.request(
      '/v1/documents',
      json('POST', asAlice(), {
        path: 'applications/ledger/runbooks/close-the-day.md',
        content: file('Close the day', 'applications/ledger'),
      }),
    )
    expect(second.status).toBe(201)
    other = { id: ((await second.json()) as { document: { id: string } }).document.id }
  })

  test('answers by document: the activity of one document, the newest first, with who acted and what changed', async () => {
    const page = await list(`?document=${story.id}`, asAlice())
    const events = page.events
    expect(events.map((event) => event.action)).toEqual([...ABOUT_STORY].reverse())
    expect(page.next_cursor).toBeNull()
    // Every event is about the document, its time is written as every time of this API is, and the times never go up.
    for (const [at, event] of events.entries()) {
      expect(event.document_id, event.action).toBe(story.id)
      expect(event.ts, event.action).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      if (at > 0) {
        expect(Date.parse(event.ts), event.action).toBeLessThanOrEqual(
          Date.parse(events[at - 1]?.ts ?? ''),
        )
      }
      // The identifier of the request that made the event, as its answer carried it: a UUID when the client sent none of its own.
      expect(event.request_id, event.action).toMatch(/^[0-9a-f-]{36}$/)
    }
    const [restored, deleted, moved, approved, refusal, submitted, replaced, created] = events
    // Who acted: a service client has an identifier and its name; a person has a name and no client.
    for (const event of [created, replaced, moved, refusal]) {
      expect([event?.actor, event?.client_id], event?.action).toEqual(['pipeline', pipeline.id])
    }
    for (const event of [submitted, deleted, restored]) {
      expect([event?.actor, event?.client_id], event?.action).toEqual(['alice', null])
    }
    expect([approved?.actor, approved?.client_id]).toEqual(['bob', null])
    // The revision each write left the document at; a refused approval left it nowhere.
    expect(events.map((event) => event.revision)).toEqual([4, 4, 4, 4, null, 3, 2, 1])
    // What changed.
    expect(created?.detail).toMatchObject({
      document: {
        id: story.id,
        path: 'applications/checkout/runbooks/rotate-keys.md',
        collection: 'applications/checkout',
        type: 'runbook',
        status: 'draft',
      },
      authors: ['pipeline'],
      media_type: 'text/markdown',
    })
    expect(replaced?.detail).toMatchObject({
      kind: 'content',
      from_revision: 1,
      revision: 2,
      change_note: 'One key at a time',
      authors: ['pipeline'],
    })
    // The header names no summary, so its summary is the first paragraph of the file, and the replacement changed that: the summary is the one field of the header that changed. No status did.
    expect(replaced?.detail.fields).toEqual(['summary'])
    expect(replaced?.detail.status).toBeUndefined()
    // A change of status is said on its own. The file names no authors, so each account that writes is added to them (D-05).
    expect(submitted?.detail).toMatchObject({
      kind: 'header',
      from_revision: 2,
      revision: 3,
      change_note: 'Ready for review',
      fields: ['authors', 'status'],
      authors: ['pipeline', 'alice'],
      status: { from: 'draft', to: 'in-review' },
    })
    expect(submitted?.detail.approved_by).toBeUndefined()
    // An approval names who approved and when.
    expect(approved?.detail).toMatchObject({
      kind: 'header',
      from_revision: 3,
      revision: 4,
      fields: ['authors', 'status'],
      authors: ['pipeline', 'alice', 'bob'],
      status: { from: 'in-review', to: 'approved' },
      approved_by: 'bob',
      approved_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    })
    expect(refusal).toMatchObject({
      action: 'document.approval_refused',
      document_id: story.id,
      revision: null,
      detail: {
        kind: 'header',
        path: 'applications/checkout/runbooks/rotate-keys.md',
        document: { id: story.id, path: 'applications/checkout/runbooks/rotate-keys.md' },
      },
    })
    expect(moved?.detail).toMatchObject({
      kind: 'move',
      from_path: 'applications/checkout/runbooks/rotate-keys.md',
      path: 'applications/checkout/runbooks/keys/rotate-keys.md',
      from_revision: 4,
      revision: 4,
    })
    expect(deleted?.detail).toMatchObject({
      document: {
        id: story.id,
        path: 'applications/checkout/runbooks/keys/rotate-keys.md',
        status: 'approved',
      },
    })
    expect(restored?.detail).toMatchObject({
      document: { id: story.id, path: 'applications/checkout/runbooks/keys/rotate-keys.md' },
      deleted_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    })
    // It came back where it was.
    expect(restored?.detail.from_path).toBeUndefined()
  })

  test('answers by client: the events of one service client, and only its', async () => {
    const page = await list(`?client=${pipeline.id}`, asAlice())
    expect(page.events.map((event) => event.action)).toEqual([
      'document.moved',
      'document.approval_refused',
      'document.updated',
      'document.created',
    ])
    expect(
      page.events.every((event) => event.client_id === pipeline.id && event.actor === 'pipeline'),
    ).toBe(true)
    // The identifier is read without regard to the case of its letters.
    expect((await list(`?client=${pipeline.id.toUpperCase()}`, asAlice())).events).toEqual(
      page.events,
    )
    // A client that never was has none, which is not an error.
    expect(await list(`?client=${newId()}`, asAlice())).toEqual({ events: [], next_cursor: null })
  })

  test('answers by actor: a person by the name alone, a service client by its name, and several at once', async () => {
    // A human account has no client: what it did is found by its name alone.
    const alices = await walk('?actor=alice', asAlice())
    expect(alices.map((event) => event.action)).toEqual([
      'document.created',
      'document.restored',
      'document.deleted',
      'document.updated',
      'collection.created',
      'collection.created',
      'client.created',
      'client.created',
    ])
    expect(alices.every((event) => event.client_id === null)).toBe(true)
    expect((await list('?actor=bob', asAlice())).events.map((event) => event.action)).toEqual([
      'document.updated',
    ])
    // Both, the filter sent more than once.
    const both = await walk('?actor=alice&actor=bob', asAlice())
    // In the order of the list: his approval falls between her deletion and her submission.
    expect(both.map((event) => event.actor)).toEqual([
      'alice',
      'alice',
      'alice',
      'bob',
      ...alices.slice(3).map((event) => event.actor),
    ])
    expect(both.filter((event) => event.actor === 'alice').map((event) => event.id)).toEqual(
      alices.map((event) => event.id),
    )
    // A service client by its name: the same events as by its identifier, and each names the client.
    const byName = (await list('?actor=pipeline', asAlice())).events.map((event) => event.id)
    expect(byName).toEqual(
      (await list(`?client=${pipeline.id}`, asAlice())).events.map((event) => event.id),
    )
    // Two filters must both be met.
    expect((await list(`?actor=alice&client=${pipeline.id}`, asAlice())).events).toEqual([])
    expect((await list('?actor=nobody', asAlice())).events).toEqual([])
  })

  test('answers by action, one or several, and with the other filters', async () => {
    const changes = (await list(`?document=${story.id}&action=document.updated`, asAlice())).events
    expect(changes.map((event) => event.revision)).toEqual([4, 3, 2])
    // The changes of status are among the changes of the header: the detail says from what and to what.
    expect(changes.map((event) => event.detail.status)).toEqual([
      { from: 'in-review', to: 'approved' },
      { from: 'draft', to: 'in-review' },
      undefined,
    ])
    expect(
      (
        await list(`?document=${story.id}&action=document.updated&action=document.moved`, asAlice())
      ).events.map((event) => event.action),
    ).toEqual(['document.moved', 'document.updated', 'document.updated', 'document.updated'])
    // What the log has of an action, everywhere.
    expect((await list('?action=client.created', asAlice())).events).toHaveLength(2)
  })

  test('answers by time range: from is in it and to is not, as a moment or as a day in UTC', async () => {
    // The events of the story, the newest first: restored, deleted, moved, approved, refusal, submitted, replaced, created.
    const newest = (await list(`?document=${story.id}`, asAlice())).events
    const idsOf = (events: Event[]): string[] => events.map((event) => event.id)
    const submittedAt = newest[5]?.ts ?? ''
    const approvedAt = newest[3]?.ts ?? ''
    // From the submission on: it is the oldest in the range.
    expect(
      idsOf((await list(`?document=${story.id}&from=${submittedAt}`, asAlice())).events),
    ).toEqual(idsOf(newest.slice(0, 6)))
    // Before the approval: the approval itself is left out.
    expect(idsOf((await list(`?document=${story.id}&to=${approvedAt}`, asAlice())).events)).toEqual(
      idsOf(newest.slice(4)),
    )
    // Between the two.
    const between = idsOf(newest.slice(4, 6))
    expect(
      idsOf(
        (await list(`?document=${story.id}&from=${submittedAt}&to=${approvedAt}`, asAlice()))
          .events,
      ),
    ).toEqual(between)
    // The same instants written with an offset. A "+" is a space in a query string, so the offset is percent-encoded, as a client\'s library does.
    const offset = (ts: string): string => encodeURIComponent(ts.replace('Z', '+00:00'))
    expect(
      idsOf(
        (
          await list(
            `?document=${story.id}&from=${offset(submittedAt)}&to=${offset(approvedAt)}`,
            asAlice(),
          )
        ).events,
      ),
    ).toEqual(between)

    // A day, by hand: the last microsecond of one day is in it, and the first of the next is not.
    const written = await writeEvents([
      {
        ts: '2026-11-29T23:59:59.999999Z',
        actor: 'night-shift',
        action: 'job.retried',
        document_id: other.id,
      },
      {
        ts: '2026-11-30T00:00:00.000000Z',
        actor: 'night-shift',
        action: 'job.retried',
        document_id: other.id,
      },
    ])
    const late = written[0] ?? ''
    const early = written[1] ?? ''
    expect(
      (await list('?actor=night-shift&from=2026-11-29&to=2026-11-30', asAlice())).events.map(
        (event) => event.id,
      ),
    ).toEqual([late])
    // A day counts from its midnight in UTC: at half past midnight in Berlin the last event of the day is still of the day before.
    expect(
      (await list('?actor=night-shift&from=2026-11-30', asAlice())).events.map((event) => event.id),
    ).toEqual([early])
    expect(
      (await list('?actor=night-shift&to=2026-11-29T23:59:59.999999Z', asAlice())).events.map(
        (event) => event.id,
      ),
    ).toEqual([])
  })

  test('filters by from and to to the microsecond, and accepts offsets beyond ±15:59', async () => {
    const ids = await writeEvents([
      {
        ts: '2026-11-29T23:59:59.999100Z',
        actor: 'micro-range',
        action: 'job.retried',
        document_id: other.id,
      },
      {
        ts: '2026-11-29T23:59:59.999500Z',
        actor: 'micro-range',
        action: 'job.retried',
        document_id: other.id,
      },
      {
        ts: '2026-11-29T23:59:59.999900Z',
        actor: 'micro-range',
        action: 'job.retried',
        document_id: other.id,
      },
    ])
    const [first = '', second = '', third = ''] = ids
    // Before this fix, JS Date truncated .999500Z to .999000Z and included the earlier event at .999100Z.
    expect(
      (await list('?actor=micro-range&from=2026-11-29T23:59:59.999500Z', asAlice())).events.map(
        (event) => event.id,
      ),
    ).toEqual([third, second])
    // Before this fix, JS Date truncated .999900Z to .999000Z and returned nothing at all.
    expect(
      (await list('?actor=micro-range&to=2026-11-29T23:59:59.999900Z', asAlice())).events.map(
        (event) => event.id,
      ),
    ).toEqual([second, first])
    // A range strictly inside one millisecond was refused as 400 before this fix.
    expect(
      (
        await list(
          '?actor=micro-range&from=2026-11-29T23:59:59.999200Z&to=2026-11-29T23:59:59.999800Z',
          asAlice(),
        )
      ).events.map((event) => event.id),
    ).toEqual([second])
    // Sub-microsecond bounds ceil to microseconds, so both >= and < remain exact against microsecond rows.
    expect(
      (
        await list(
          '?actor=micro-range&from=2026-11-29T23:59:59.9995001Z&to=2026-11-29T23:59:59.9999001Z',
          asAlice(),
        )
      ).events.map((event) => event.id),
    ).toEqual([third])
    // An offset beyond PostgreSQL's ±15:59 parser limit normalises to UTC and succeeds.
    expect(
      (
        await list(
          `?actor=micro-range&from=${encodeURIComponent('2026-11-30T23:58:59.999500+23:59')}`,
          asAlice(),
        )
      ).events.map((event) => event.id),
    ).toEqual([third, second])
    // A sub-microsecond bound at the end of year 9999 ceils to 10000-01-01T00:00:00.000000Z in PostgreSQL.
    const [endOfTime = ''] = await writeEvents([
      {
        ts: '9999-12-31T23:59:59.999999Z',
        actor: 'max-year',
        action: 'job.retried',
        document_id: other.id,
      },
    ])
    expect(
      (await list('?actor=max-year&to=9999-12-31T23:59:59.9999999Z', asAlice())).events.map(
        (event) => event.id,
      ),
    ).toEqual([endOfTime])
    expect(
      (await list('?actor=max-year&from=9999-12-31T23:59:59.9999999Z', asAlice())).events,
    ).toEqual([])
  })
})

describe('the pages', () => {
  test('a walk shows every event once, in the order of the list, and ends with no cursor', async () => {
    const whole = await walk(`?document=${story.id}`, asAlice())
    expect(whole).toHaveLength(8)
    expect(new Set(whole.map((event) => event.id)).size).toBe(8)
    // A page that is exactly full is followed by a full one, and then by no cursor.
    const first = await list(`?document=${story.id}&limit=4`, asAlice())
    expect(first.events).toHaveLength(4)
    expect(first.next_cursor).not.toBeNull()
    const second = await list(
      `?document=${story.id}&limit=4&cursor=${first.next_cursor}`,
      asAlice(),
    )
    expect(second.events.map((event) => event.id)).toEqual(whole.slice(4).map((event) => event.id))
    expect(second.next_cursor).toBeNull()
    // The cursor is opaque, and names the last event of the page: its time to the same millisecond, and its identifier.
    const position = auditPositionIn(first.next_cursor ?? '')
    expect(position?.id).toBe(first.events.at(-1)?.id)
    expect(position?.ts.slice(0, 23)).toBe(first.events.at(-1)?.ts.slice(0, 23))
    // The same cursor with other filters is well defined: the page starts after it.
    const everywhere = await list(`?limit=4&cursor=${first.next_cursor}`, asAlice())
    expect(everywhere.events.length).toBeGreaterThan(0)
    expect(Date.parse(everywhere.events.at(-1)?.ts ?? '')).toBeLessThanOrEqual(
      Date.parse(first.events.at(-1)?.ts ?? ''),
    )
  })

  test('hold at most 200 events', async () => {
    expect((await app.request('/v1/audit?limit=201', { headers: asAlice() })).status).toBe(400)
    expect((await app.request('/v1/audit?limit=200', { headers: asAlice() })).status).toBe(200)
    expect((await app.request('/v1/audit?limit=0', { headers: asAlice() })).status).toBe(400)
  })

  test('lose no event of a millisecond that holds two hundred, because the cursor names the time as the store keeps it', async () => {
    // Two hundred events inside one millisecond, three microseconds apart, about the second document.
    const rows = Array.from({ length: 200 }, (_, at) => ({
      // The fraction has six digits: the millisecond, then the microseconds.
      ts: `2026-07-01T12:00:00.${String(100_000 + at * 3).padStart(6, '0')}Z`,
      actor: 'walk-bot',
      action: 'job.retried',
      document_id: other.id,
    }))
    expect(new Set(rows.map((row) => row.ts)).size).toBe(200)
    const ids = await writeEvents(rows)
    // The order of the list, worked out from what was written: by the time, and those of one time by the identifier.
    const expected = rows
      .map((row, at) => ({ ts: row.ts, id: (ids[at] ?? '').toLowerCase() }))
      .sort((a, b) => (a.ts === b.ts ? (a.id < b.id ? 1 : -1) : a.ts < b.ts ? 1 : -1))
      .map((row) => row.id)
    const shown = await walk('?actor=walk-bot', asAlice())
    expect(shown).toHaveLength(200)
    expect(shown.map((event) => event.id)).toEqual(expected)
    // Every answer writes the same millisecond.
    expect(new Set(shown.map((event) => event.ts))).toEqual(new Set(['2026-07-01T12:00:00.100Z']))
    // A cursor that named the time as the answer writes it would be no cursor of this service: a walk from it skips what shares the millisecond.
    const cut = cursorOf({ ts: shown[6]?.ts ?? '', id: shown[6]?.id ?? '' })
    const refused = await app.request(`/v1/audit?actor=walk-bot&cursor=${cut}`, {
      headers: asAlice(),
    })
    expect(refused.status).toBe(400)
    expect(
      ((await refused.json()) as { errors: { path: string; message: string }[] }).errors,
    ).toEqual([
      {
        path: 'query.cursor',
        message: 'is not a cursor this service gave. Send the next_cursor of an answer as it is',
      },
    ])
  })

  test('breaks ties cleanly across page boundaries when events share the exact same microsecond', async () => {
    const sameTs = '2026-07-02T12:00:00.123456Z'
    const ids = await writeEvents(
      Array.from({ length: 4 }, () => ({
        ts: sameTs,
        actor: 'tie-bot',
        action: 'job.retried',
        document_id: other.id,
      })),
    )
    const expected = [...ids].sort((a, b) => (a < b ? 1 : -1))
    const first = await list('?actor=tie-bot&limit=2', asAlice())
    expect(first.events.map((event) => event.id)).toEqual(expected.slice(0, 2))
    expect(first.next_cursor).not.toBeNull()
    const second = await list(`?actor=tie-bot&limit=2&cursor=${first.next_cursor}`, asAlice())
    expect(second.events.map((event) => event.id)).toEqual(expected.slice(2))
    expect(second.next_cursor).toBeNull()
  })
})

describe('who may read the log', () => {
  test('needs credentials', async () => {
    expect((await app.request(`/v1/audit?document=${story.id}`)).status).toBe(401)
  })

  test('is open to a person, and to a service client with the admin scope, and to no other client', async () => {
    for (const headers of [asAlice(), asBob(), asAdmin()]) {
      expect((await app.request(`/v1/audit?document=${story.id}`, { headers })).status).toBe(200)
    }
    const refused = await app.request(`/v1/audit?document=${story.id}`, { headers: asPipeline() })
    expect(refused.status).toBe(403)
    expect(((await refused.json()) as { detail: string }).detail).toContain('"admin"')
  })
})

describe('what is refused over the route', () => {
  test('a query the schema refuses, naming the parameter', async () => {
    const refused: [string, string][] = [
      ['?document=checkout', 'query.document'],
      ['?from=2026-11-30&to=2026-11-29', 'query.to'],
      [`?client=${pipeline.id}&client=${pipeline.id}`, 'query.client'],
      ['?cursor=bm90IGEgY3Vyc29y', 'query.cursor'],
      ['?action=job.retry', 'query.action'],
      ['?from=0000-01-01', 'query.from'],
      [`?from=${encodeURIComponent('0001-01-01T00:00:00+05:00')}`, 'query.from'],
      [`?to=${encodeURIComponent('9999-12-31T23:59:59-05:00')}`, 'query.to'],
    ]
    for (const [query, path] of refused) {
      const response = await app.request(`/v1/audit${query}`, { headers: asAlice() })
      expect(response.status, query).toBe(400)
      const problem = (await response.json()) as { type: string; errors: { path: string }[] }
      expect(problem.type, query).toBe('https://blueprint.example/problems/request-validation')
      expect(problem.errors[0]?.path, query).toBe(path)
    }
  })
})

describe('the statements in the store', () => {
  /** Every node of a plan. */
  const nodesOf = (plan: Record<string, unknown>): Record<string, unknown>[] => [
    plan,
    ...((plan.Plans as Record<string, unknown>[] | undefined) ?? []).flatMap(nodesOf),
  ]

  /**
   * The plan of a statement with sequential and bitmap scans out of the
   * question: what is left is an index, and its name says which one. On a
   * table of a few hundred rows the planner would rather scan.
   */
  const planFromIndexes = async (page: Parameters<typeof auditStatement>[1]) => {
    const statement = auditStatement(database.db, page).toSQL()
    const client = await database.pool.connect()
    try {
      await client.query('begin')
      await client.query('set local enable_seqscan = off')
      await client.query('set local enable_bitmapscan = off')
      const explained = await client.query(
        `explain (format json) ${statement.sql}`,
        statement.params,
      )
      const plans = explained.rows[0]?.['QUERY PLAN'] as
        | { Plan: Record<string, unknown> }[]
        | undefined
      return plans?.[0]?.Plan
    } finally {
      await client.query('rollback')
      client.release()
    }
  }

  const indexesOf = (plan: Record<string, unknown>): string[] =>
    nodesOf(plan)
      .map((node) => node['Index Name'])
      .filter((name): name is string => typeof name === 'string')
  const indexConditionsOf = (plan: Record<string, unknown>): string =>
    nodesOf(plan)
      .map((node) => node['Index Cond'])
      .filter((condition) => condition !== undefined)
      .join('\n')

  const position: AuditPosition = {
    ts: '2026-07-01T12:00:00.100000Z',
    id: 'ffffffff-7e41-9a6b-8f2d-ffffffffffff',
  }

  test('read a page of each filter from the index that leads with it, and scan the table for none', async () => {
    const cases: [string, Parameters<typeof auditStatement>[1], string][] = [
      ['a document', { where: { documentId: story.id }, limit: 51 }, 'audit_events_document_idx'],
      [
        'a document, after a cursor',
        { where: { documentId: story.id }, position, limit: 51 },
        'audit_events_document_idx',
      ],
      ['a client', { where: { clientId: pipeline.id }, limit: 51 }, 'audit_events_client_idx'],
      ['an actor', { where: { actors: ['walk-bot'] }, limit: 51 }, 'audit_events_actor_idx'],
      [
        'several actors',
        { where: { actors: ['walk-bot', 'night-shift'] }, limit: 51 },
        'audit_events_actor_idx',
      ],
      ['an action', { where: { actions: ['job.retried'] }, limit: 51 }, 'audit_events_action_idx'],
      [
        'a time range',
        {
          where: { from: '2026-07-01T00:00:00.000000Z', to: '2026-07-02T00:00:00.000000Z' },
          limit: 51,
        },
        'audit_events_ts_idx',
      ],
      [
        'a time range, after a cursor',
        { where: { from: '2026-07-01T00:00:00.000000Z' }, position, limit: 51 },
        'audit_events_ts_idx',
      ],
      ['everything, after a cursor', { where: {}, position, limit: 51 }, 'audit_events_ts_idx'],
    ]
    for (const [name, page, index] of cases) {
      const plan = (await planFromIndexes(page)) as Record<string, unknown> | undefined
      expect(plan, name).toBeDefined()
      expect(indexesOf(plan ?? {}), name).toContain(index)
      expect(
        nodesOf(plan ?? {}).some((node) => node['Node Type'] === 'Seq Scan'),
        name,
      ).toBe(false)
    }
  })

  test('bound the time of a cursor on the index, which is what keeps a page to the size of the page', async () => {
    const plan = (await planFromIndexes({
      where: { documentId: story.id },
      position,
      limit: 51,
    })) as Record<string, unknown>
    const conditions = indexConditionsOf(plan)
    expect(conditions).toContain('(document_id =')
    // The store reads the comparison of the time with the identifier as a bound on the time.
    expect(conditions).toMatch(
      /\(ts <= '2026-07-01 12:00:00\.1(\d*)('|\+00)'::timestamp with time zone\)/,
    )
  })

  test('the tenth migration gave the table an index for the actor and one for the action', async () => {
    const { rows } = await database.pool.query(
      `select indexname, indexdef from pg_indexes where tablename = 'audit_events' order by indexname`,
    )
    const definitions = new Map(
      rows.map((row) => [row.indexname as string, row.indexdef as string]),
    )
    expect([...definitions.keys()]).toEqual([
      'audit_events_action_idx',
      'audit_events_actor_idx',
      'audit_events_client_idx',
      'audit_events_document_idx',
      'audit_events_pkey',
      'audit_events_ts_idx',
    ])
    expect(definitions.get('audit_events_actor_idx')).toContain('(actor, ts)')
    expect(definitions.get('audit_events_action_idx')).toContain('(action, ts)')
  })
})
