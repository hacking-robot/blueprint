import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import type { Scope } from '../../src/domain/auth/scopes'
import { cursorOf } from '../../src/domain/cursor'
import { NOT_A_CURSOR } from '../../src/domain/listing'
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
import {
  foldersStatement,
  type ListingWhere,
  listingStatement,
  matching,
  under,
} from '../../src/storage/db/listing'
import { runMigrations } from '../../src/storage/db/migrate'
import { documents as documentsTable } from '../../src/storage/db/schema'
import { PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/**
 * The listing and the folders against PostgreSQL and the object store (R1.7;
 * architecture.md, section 9.2). Every expected answer is worked out here
 * from the seed, by a description of the rule written once more for this file,
 * and the store is held to it. The three checks that end the task are the walk
 * under writes, the folders with their counts, and the plan of the folders
 * query.
 */

const LIMIT = 2 * 1024 * 1024
const alice: Principal = { kind: 'human', name: 'alice' }
const encode = (text: string) => new TextEncoder().encode(text)

/** A moment in the first minute after noon on the day of the tests. */
const at = (second: number) =>
  new Date(Date.UTC(2026, 10, 29, 12, 0, 0) + second * 1000).toISOString()
const NOON = '2026-11-29T12:00:'

interface Seed {
  readonly path: string
  readonly title: string
  readonly type: string
  readonly status: string
  readonly stage: string | null
  readonly milestone: string | null
  readonly summary: string | null
  readonly tags: readonly string[]
  readonly labels: Readonly<Record<string, string>>
  readonly owners: readonly string[]
  readonly updated: string
  /** The time of creation, the same for every document of the seed. */
  readonly created: string
  /** The moment the store keeps for the document, once it is created. */
  id?: string
}

const seed = (path: string, fields: Partial<Seed> & { title: string; updated: string }): Seed => ({
  path,
  type: 'runbook',
  status: 'draft',
  stage: null,
  milestone: null,
  summary: null,
  tags: [],
  labels: {},
  owners: ['payments-platform'],
  created: at(0),
  ...fields,
})

/** Nine documents in two collections, in folders three deep, with every field a filter reads. */
const CORPUS: readonly Seed[] = [
  seed('applications/checkout/prd/alpha.md', {
    title: 'Zebra',
    milestone: 'v2',
    tags: ['a'],
    labels: { team: 'x' },
    updated: at(10),
  }),
  seed('applications/checkout/prd/beta.md', {
    title: 'apple pie',
    status: 'in-review',
    stage: 'not-started',
    tags: ['a', 'b'],
    labels: { team: 'y' },
    owners: ['alice'],
    updated: at(20),
  }),
  seed('applications/checkout/adr/12.md', {
    title: 'ADR 12',
    status: 'approved',
    stage: 'in-progress',
    milestone: 'v10',
    owners: ['payments-platform', 'bob'],
    updated: at(30),
  }),
  seed('applications/checkout/adr/3.md', {
    title: 'adr 3',
    milestone: 'V1',
    tags: ['b'],
    labels: { team: 'x', area: 'q1' },
    owners: ['bob'],
    updated: at(15),
  }),
  seed('applications/checkout/runbooks/deploy.md', {
    title: 'Deploy checkout',
    status: 'rejected',
    stage: 'implemented',
    milestone: 'v1.1',
    tags: ['deploy'],
    updated: at(5),
  }),
  seed('applications/checkout/adr/2026/dec.md', {
    title: 'December notes',
    status: 'withdrawn',
    updated: at(7),
  }),
  seed('applications/checkout/prd/2025/q1.md', {
    title: 'Q1 notes',
    type: 'prd',
    status: 'deprecated',
    owners: ['bob'],
    updated: at(3),
  }),
  seed('applications/ledger/prd/report.md', {
    title: 'Ledger report',
    tags: ['report'],
    labels: { team: 'z' },
    owners: ['ledger-team'],
    updated: at(25),
  }),
  seed('applications/checkout/prd/escape.md', { title: 'Deploy 100% done_now', updated: at(1) }),
]

/** A Markdown document with a header that passes, from what a seed names. */
function markdown(document: Seed, collection: string): string {
  return [
    '---',
    `title: ${JSON.stringify(document.title)}`,
    `type: ${document.type}`,
    `status: ${document.status}`,
    `collection: ${collection}`,
    'classification: internal',
    `owners: [${document.owners.join(', ')}]`,
    ...(document.tags.length === 0 ? [] : [`tags: [${document.tags.join(', ')}]`]),
    ...(Object.keys(document.labels).length === 0
      ? []
      : [
          'labels:',
          ...Object.entries(document.labels).map(([key, value]) => `  ${key}: ${value}`),
        ]),
    ...(document.stage === null ? [] : [`stage: ${document.stage}`]),
    ...(document.milestone === null ? [] : [`milestone: ${JSON.stringify(document.milestone)}`]),
    ...(document.summary === null ? [] : [`summary: ${JSON.stringify(document.summary)}`]),
    ...(document.type === 'prd' ? ['prd:', '  priority: P1'] : ['runbook: {}']),
    '---',
    '',
    `# ${document.title}`,
    '',
    'The body of the document.',
  ].join('\n')
}

type Order = readonly [field: string, direction: 'asc' | 'desc']

/**
 * The documents in the order the rule asks for, described here once more for
 * this file: a time as a moment, since every moment is written the same way;
 * text by its characters, the title and the milestone without regard to the
 * case of their letters; a document that has no milestone, or no stage, last;
 * and the id behind all, in the same direction.
 */
function inOrderOf(documents: readonly Seed[], [field, direction]: Order): Seed[] {
  const keyOf = (document: Seed): string | null =>
    field === 'title'
      ? document.title
      : field === 'path'
        ? document.path
        : field === 'milestone'
          ? document.milestone
          : field === 'stage'
            ? document.stage
            : field === 'type'
              ? document.type
              : field === 'status'
                ? document.status
                : field === 'created'
                  ? document.created
                  : document.updated
  const sign = direction === 'asc' ? 1 : -1
  const fold = field === 'title' || field === 'milestone'
  return [...documents].sort((left, right) => {
    const a = keyOf(left)
    const b = keyOf(right)
    if (a !== null && b !== null) {
      const x = fold ? a.toLowerCase() : a
      const y = fold ? b.toLowerCase() : b
      if (x !== y) return (x < y ? -1 : 1) * sign
    } else if (a !== b) {
      return a === null ? 1 : -1
    }
    const leftId = left.id ?? ''
    const rightId = right.id ?? ''
    return leftId === rightId ? 0 : (leftId < rightId ? -1 : 1) * sign
  })
}

interface Listed {
  id: string
  path: string
  collection: string
  deleted_at: string | null
  aliases: string[]
  header: Record<string, unknown> & { aliases?: string[] }
}
interface Page {
  documents: Listed[]
  next_cursor: string | null
  count: number | null
}
interface Folders {
  path: string
  folders: { path: string; count: number }[]
}
interface ProblemBody {
  type: string
  status: number
  detail?: string
  errors?: { path: string; message: string }[]
}

describe('the listing and the folders against PostgreSQL and the object store', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let auth: AuthService
  let collections: CollectionService
  let documents: DocumentService
  let app: ReturnType<typeof createApp>
  /** A client that may read documents, one that may write them, and one that may delete them. */
  let reader: Record<string, string>
  let writer: Record<string, string>
  let eraser: Record<string, string>
  const logger = pino({ level: 'silent' })
  let request = 0
  const nextRequest = () => `req_${++request}`
  const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })

  beforeAll(async () => {
    ;[container, store] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    database = createDatabase(container.getConnectionUri(), logger)
    await runMigrations(database.pool)
    blobs = new S3BlobStore({
      client: createS3Client({
        endpoint: store.endpoint,
        region: LOCAL_S3_REGION,
        accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
        secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        forcePathStyle: true,
        checksumMode: 'WHEN_SUPPORTED',
      }),
      bucket: 'blueprint-listing',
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
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes: LIMIT,
      assetBytes: 25 * 1024 * 1024,
      publicBaseUrl: PUBLIC_BASE_URL,
    })
    const credentials: Record<string, Record<string, string>> = {}
    for (const [name, scopes, key] of [
      ['listing-reader', ['docs:read'], 'reader'],
      ['listing-writer', ['docs:read', 'docs:write'], 'writer'],
      ['listing-eraser', ['docs:read', 'docs:delete'], 'eraser'],
    ] as const satisfies readonly [string, readonly Scope[], string][]) {
      const client = await auth.createClient({ name, scopes: [...scopes] }, alice, nextRequest())
      credentials[key] = { Authorization: `Bearer ${client.token}` }
    }
    reader = credentials.reader as Record<string, string>
    writer = credentials.writer as Record<string, string>
    eraser = credentials.eraser as Record<string, string>
    for (const slug of ['checkout', 'ledger', 'bulk', 'walk', 'checkout-v2']) {
      await collections.create(
        { kind: 'application', slug, name: slug, owners: ['payments-platform'] },
        alice,
        nextRequest(),
      )
    }
  }, 180_000)

  afterAll(async () => {
    await database?.close()
    await container?.stop()
    await store?.stop()
  }, 60_000)

  /** Creates a document from a seed and sets the times the store keeps for it. */
  const create = async (document: Seed): Promise<Seed> => {
    const collection = document.path.split('/').slice(0, 2).join('/')
    const written = await documents.create(
      { path: document.path, content: encode(markdown(document, collection)) },
      alice,
      nextRequest(),
    )
    const id = written.document.id
    await database.pool.query(
      'update documents set created_at = $1, updated_at = $2 where id = $3',
      [at(0), document.updated, id],
    )
    return { ...document, id }
  }

  /** The listing, as a client gets it. */
  const list = async (query: string, credentials: Record<string, string> = asAlice()) => {
    const response = await app.request(`/v1/documents${query === '' ? '' : `?${query}`}`, {
      headers: credentials,
    })
    const text = await response.text()
    return {
      status: response.status,
      headers: response.headers,
      text,
      body: (text === '' ? undefined : JSON.parse(text)) as Page | ProblemBody | undefined,
    }
  }

  /** The paths of the documents a listing answers, in their order. */
  const pathsOf = async (query: string, credentials?: Record<string, string>) => {
    const answer = await list(query, credentials)
    expect(answer.status, `${query}: ${answer.text}`).toBe(200)
    return ((answer.body as Page).documents ?? []).map((document) => document.path)
  }

  const folders = async (query: string, credentials: Record<string, string> = asAlice()) => {
    const response = await app.request(`/v1/documents/folders?${query}`, { headers: credentials })
    const text = await response.text()
    return {
      status: response.status,
      text,
      body: (text === '' ? undefined : JSON.parse(text)) as Folders | ProblemBody | undefined,
    }
  }

  /** Reads every page from the first, following the cursor. `afterFirstPage` runs once the first page is read, which is when a walk is under way. */
  const walk = async (
    query: string,
    afterFirstPage?: () => void,
  ): Promise<{ seen: string[]; pages: number; firstPage: string[] }> => {
    const seen: string[] = []
    let firstPage: string[] = []
    let cursor: string | null = null
    let pages = 0
    for (;;) {
      const parameters = new URLSearchParams(query)
      if (cursor !== null) parameters.set('cursor', cursor)
      const answer = await list(parameters.toString())
      expect(answer.status, answer.text).toBe(200)
      const page = answer.body as Page
      seen.push(...page.documents.map((document) => document.id))
      if (pages === 0) firstPage = page.documents.map((document) => document.id)
      pages += 1
      if (pages === 1) afterFirstPage?.()
      cursor = page.next_cursor
      if (cursor === null) return { seen, pages, firstPage }
      expect(pages, `the walk of ${query} does not end`).toBeLessThan(500)
    }
  }

  /** What the tests created: the corpus, fifty-five documents of one collection, and forty of another for the walks. */
  const corpus: Seed[] = []
  let bulk: Seed[] = []
  let walking: Seed[] = []
  const CHECKOUT = 'applications/checkout'
  const ofCheckout = () => corpus.filter((document) => document.path.startsWith(`${CHECKOUT}/`))
  const pathsIn = (documents: readonly Seed[], order: Order) =>
    inOrderOf(documents, order).map((document) => document.path)
  /** The documents that are not deleted, everywhere. */
  const everywhere = () => corpus.length + bulk.length + walking.length

  beforeAll(async () => {
    for (const document of CORPUS) corpus.push(await create(document))
    bulk = []
    for (let n = 0; n < 55; n++) {
      bulk.push(
        await create(
          seed(`applications/bulk/doc-${String(n).padStart(3, '0')}.md`, {
            title: `Document ${String(n).padStart(2, '0')}`,
            status: n % 3 === 0 ? 'draft' : n % 3 === 1 ? 'in-review' : 'approved',
            tags: [`t${n % 5}`],
            // Two of them share a time, so that the id is what orders them; that time is the newest.
            updated: n === 10 || n === 11 ? at(100) : at(n),
          }),
        ),
      )
    }
    walking = []
    for (let n = 0; n < 40; n++) {
      walking.push(
        await create(
          seed(`applications/walk/doc-${String(n).padStart(3, '0')}.md`, {
            title: `Walking ${String(n).padStart(2, '0')}`,
            updated: at(500 + n),
          }),
        ),
      )
    }
    corpus.push(
      await create(
        seed('applications/checkout-v2/prd/other.md', { title: 'Other', updated: at(9) }),
      ),
    )
  }, 180_000)

  describe('the listing', () => {
    test('answers the documents that are not deleted, the newest first, fifty of them, and says to revalidate', async () => {
      const answer = await list('')
      expect(answer.status).toBe(200)
      expect(answer.headers.get('Content-Type')).toBe('application/json')
      expect(answer.headers.get('Cache-Control')).toBe('private, no-cache')
      const page = answer.body as Page
      expect(page.documents).toHaveLength(50)
      expect(page.count).toBeNull()
      expect(page.next_cursor).not.toBeNull()
      // The bulk documents hold the newest times.
      expect(page.documents.map((document) => document.path)).toEqual(
        pathsIn([...corpus, ...bulk, ...walking], ['updated', 'desc']).slice(0, 50),
      )
      // A document is shown as its read shows it, and says it is not deleted.
      const first = page.documents[0] as Listed
      expect(first.deleted_at).toBeNull()
      expect(first.collection).toBe('applications/walk')
      expect(first.aliases).toEqual([])
      expect(first.header.title).toBe('Walking 39')
      expect(first.header.aliases).toEqual([])
      // The rest is on the page after.
      const rest = await list(`limit=200&cursor=${encodeURIComponent(page.next_cursor ?? '')}`)
      expect((rest.body as Page).documents).toHaveLength(everywhere() - 50)
      expect((rest.body as Page).next_cursor).toBeNull()
    })

    test('is asked for with credentials, and the scope to read', async () => {
      expect((await app.request('/v1/documents')).status).toBe(401)
      expect((await list('', { Authorization: 'Bearer no-such-token' })).status).toBe(401)
      // A client that may write reads too, since it needs the scope to read.
      expect((await list('', writer)).status).toBe(200)
      expect((await list('', reader)).status).toBe(200)
      const noScope = await auth.createClient(
        { name: 'listing-collector', scopes: ['collections:admin'] },
        alice,
        nextRequest(),
      )
      const forbidden = await list('', { Authorization: `Bearer ${noScope.token}` })
      expect(forbidden.status).toBe(403)
      expect((forbidden.body as ProblemBody).detail).toContain('docs:read')
    })

    test('orders by every field, in both directions, as the rule says', async () => {
      for (const field of [
        'updated',
        'created',
        'title',
        'milestone',
        'path',
        'type',
        'status',
        'stage',
      ]) {
        for (const direction of ['asc', 'desc'] as const) {
          expect(
            await pathsOf(`collection=${CHECKOUT}&sort=${field}:${direction}`),
            `${field}:${direction}`,
          ).toEqual(pathsIn(ofCheckout(), [field, direction]))
        }
      }
      // Without a direction, the newest first for a time, and ascending for the rest; and the same with nothing sent.
      expect(await pathsOf(`collection=${CHECKOUT}&sort=updated`)).toEqual(
        pathsIn(ofCheckout(), ['updated', 'desc']),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&sort=title`)).toEqual(
        pathsIn(ofCheckout(), ['title', 'asc']),
      )
      expect(await pathsOf(`collection=${CHECKOUT}`)).toEqual(
        pathsIn(ofCheckout(), ['updated', 'desc']),
      )
      // What the order looks like on two fields people read.
      expect(await pathsOf(`collection=${CHECKOUT}&sort=title:asc`)).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/adr/3.md',
        'applications/checkout/prd/beta.md',
        'applications/checkout/adr/2026/dec.md',
        'applications/checkout/prd/escape.md',
        'applications/checkout/runbooks/deploy.md',
        'applications/checkout/prd/2025/q1.md',
        'applications/checkout/prd/alpha.md',
      ])
      // Without a milestone last: v1, v1.1, v10, v2, then the four that have none.
      expect(await pathsOf(`collection=${CHECKOUT}&sort=milestone:desc`)).toEqual([
        'applications/checkout/prd/alpha.md',
        'applications/checkout/adr/12.md',
        'applications/checkout/runbooks/deploy.md',
        'applications/checkout/adr/3.md',
        'applications/checkout/prd/escape.md',
        'applications/checkout/prd/2025/q1.md',
        'applications/checkout/adr/2026/dec.md',
        'applications/checkout/prd/beta.md',
      ])
    })

    test('orders two documents that share a time by their id, in the direction asked for', async () => {
      const pair = bulk.filter((document) => document.updated === at(100))
      expect(pair).toHaveLength(2)
      for (const direction of ['asc', 'desc'] as const) {
        expect(
          await pathsOf(`collection=applications/bulk&sort=updated:${direction}&limit=200`),
          direction,
        ).toEqual(pathsIn(bulk, ['updated', direction]))
      }
    })

    test('walks every page following the cursor, in every order, without repeating or skipping a document', async () => {
      const ids = ofCheckout().map((document) => document.id ?? '')
      for (const field of ['updated', 'title', 'milestone', 'path', 'stage']) {
        for (const direction of ['asc', 'desc'] as const) {
          for (const limit of [1, 2, 3, 25]) {
            const { seen, pages } = await walk(
              `collection=${CHECKOUT}&sort=${field}:${direction}&limit=${limit}`,
            )
            const how = `${field}:${direction} with pages of ${limit}`
            expect([...seen].sort(), how).toEqual([...ids].sort())
            expect(pages, how).toBe(Math.ceil(ids.length / limit))
          }
        }
      }
      // Everywhere, once.
      const all = await walk('sort=path:asc&limit=7')
      expect(new Set(all.seen).size).toBe(all.seen.length)
      expect(all.seen).toHaveLength(everywhere())
    })

    test('reads a cursor of the order it was made for, and refuses any other', async () => {
      const first = await list(`collection=${CHECKOUT}&limit=2&sort=title:asc`)
      const cursor = (first.body as Page).next_cursor
      expect(cursor).not.toBeNull()
      const spelled = encodeURIComponent(cursor ?? '')
      expect(
        await pathsOf(`collection=${CHECKOUT}&limit=2&sort=title:asc&cursor=${spelled}`),
      ).toEqual(pathsIn(ofCheckout(), ['title', 'asc']).slice(2, 4))
      // Made for another direction, or another field: refused, naming the cursor.
      for (const sort of ['title:desc', 'updated:asc', 'path:asc']) {
        const refused = await list(`collection=${CHECKOUT}&sort=${sort}&cursor=${spelled}`)
        expect(refused.status, sort).toBe(400)
        expect((refused.body as ProblemBody).errors?.map((issue) => issue.path)).toEqual([
          'query.cursor',
        ])
      }
      for (const bad of ['not-a-cursor', 'e30', 'WyJhIl0', 'x'.repeat(4097)]) {
        const refused = await list(`cursor=${encodeURIComponent(bad)}`)
        expect(refused.status, bad).toBe(400)
        expect((refused.body as ProblemBody).errors?.[0]?.path).toBe('query.cursor')
      }
      // A cursor is the client's to send back, so it is read as anything a client could write. Its key is compared with a column of the store: before the review of R1.7 one with a null character was a 500 on every field of text, and so was a time the store does not keep, an offset beyond 15:59 or the year 0000, which Zod reads as times.
      const last = JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString('utf8')) as {
        id: string
      }
      const crafted = [
        ...[
          'path:asc',
          'title:desc',
          'milestone:asc',
          'type:asc',
          'status:desc',
          'stage:asc',
        ].flatMap((sort) => ['a\u0000b', '\u0000'].map((key) => ({ sort, key, id: last.id }))),
        ...['updated:desc', 'created:asc'].flatMap((sort) =>
          [
            '2026-11-01T10:00:00+18:00',
            '2026-11-01T10:00:00-23:59',
            '0000-01-01T00:00:00.000Z',
            '2026-11-01',
            '2026-11-01T10:00:00Z',
          ].map((key) => ({ sort, key, id: last.id })),
        ),
      ]
      for (const { sort, key, id } of crafted) {
        const how = `${sort} with ${JSON.stringify(key)}`
        const refused = await list(
          `sort=${sort}&cursor=${encodeURIComponent(cursorOf({ sort, key, id }))}`,
        )
        expect(refused.status, how).toBe(400)
        expect(
          (refused.body as ProblemBody).errors?.map((issue) => [issue.path, issue.message]),
          how,
        ).toEqual([['query.cursor', NOT_A_CURSOR]])
      }
      // The same cursor with another filter is well defined: the page starts after it.
      const other = await list(`collection=applications/ledger&sort=title:asc&cursor=${spelled}`)
      expect(other.status).toBe(200)
      expect((other.body as Page).documents.map((document) => document.path)).toEqual([
        'applications/ledger/prd/report.md',
      ])
    })

    test('meets every filter, and combines them', async () => {
      const newest = (predicate: (document: Seed) => boolean) =>
        pathsIn(
          corpus.filter(
            (document) => document.path.startsWith(`${CHECKOUT}/`) && predicate(document),
          ),
          ['updated', 'desc'],
        )
      const newestAnywhere = (predicate: (document: Seed) => boolean) =>
        pathsIn(corpus.filter(predicate), ['updated', 'desc'])
      expect(await pathsOf(`collection=${CHECKOUT}`)).toEqual(
        newest((document) => document.path.startsWith(`${CHECKOUT}/`)),
      )
      // A collection is a whole address: checkout is not checkout-v2.
      expect(await pathsOf(`collection=${CHECKOUT}`)).not.toContain(
        'applications/checkout-v2/prd/other.md',
      )
      expect(await pathsOf(`collection=${CHECKOUT}&collection=applications/ledger`)).toEqual(
        newestAnywhere((document) => !document.path.startsWith('applications/checkout-v2/')),
      )
      expect(await pathsOf('collection=applications/nowhere')).toEqual([])
      // Only q1.md is a PRD: the others are runbooks.
      expect(await pathsOf(`collection=${CHECKOUT}&type=prd`)).toEqual([
        'applications/checkout/prd/2025/q1.md',
      ])
      expect(await pathsOf(`collection=${CHECKOUT}&status=draft&status=in-review`)).toEqual(
        newest((document) => document.status === 'draft' || document.status === 'in-review'),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&stage=not-started&stage=in-progress`)).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/prd/beta.md',
      ])
      // A document that has no stage is listed under no stage.
      expect(await pathsOf(`collection=${CHECKOUT}&stage=deferred`)).toEqual([])
      expect(await pathsOf(`collection=${CHECKOUT}&owner=bob`)).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/adr/3.md',
        'applications/checkout/prd/2025/q1.md',
      ])
      expect(await pathsOf(`collection=${CHECKOUT}&owner=bob&owner=alice`)).toEqual(
        newest((document) => document.owners.some((owner) => owner === 'bob' || owner === 'alice')),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&tag=a`)).toEqual(
        newest((document) => document.tags.includes('a')),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&tag=a&tag=b`)).toEqual(
        newest((document) => document.tags.some((tag) => tag === 'a' || tag === 'b')),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&tag=deploy`)).toEqual([
        'applications/checkout/runbooks/deploy.md',
      ])
      expect(await pathsOf(`collection=${CHECKOUT}&label=team=x`)).toEqual(
        newest((document) => document.labels.team === 'x'),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&label=team=x&label=area=q1`)).toEqual([
        'applications/checkout/adr/3.md',
      ])
      // The same label with two values: no document has both.
      expect(await pathsOf('label=team=x&label=team=y')).toEqual([])
      expect(await pathsOf(`collection=${CHECKOUT}&classification=internal`)).toEqual(
        newest((document) => document.path.startsWith(`${CHECKOUT}/`)),
      )
      expect(await pathsOf(`collection=${CHECKOUT}&classification=restricted`)).toEqual([])
      expect(await pathsOf(`collection=${CHECKOUT}&milestone=v10`)).toEqual([
        'applications/checkout/adr/12.md',
      ])
      expect(await pathsOf(`collection=${CHECKOUT}&milestone=v2&milestone=v10`)).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/prd/alpha.md',
      ])
      // A milestone is read as its header writes it.
      expect(await pathsOf(`collection=${CHECKOUT}&milestone=v1`)).toEqual([])
      expect(await pathsOf(`collection=${CHECKOUT}&milestone=V1`)).toEqual([
        'applications/checkout/adr/3.md',
      ])
      // Every filter at once.
      expect(
        await pathsOf(
          `collection=${CHECKOUT}&status=draft&owner=bob&tag=b&label=team=x&label=area=q1&milestone=V1&q=ADR&sort=title`,
        ),
      ).toEqual(['applications/checkout/adr/3.md'])
      expect(
        await pathsOf(
          `collection=${CHECKOUT}&status=approved&stage=in-progress&owner=bob&tag=b&q=ADR`,
        ),
      ).toEqual([])
    })

    test('lists the documents of a folder, and of every folder below it', async () => {
      expect(await pathsOf(`path=${CHECKOUT}`)).toEqual(pathsIn(ofCheckout(), ['updated', 'desc']))
      expect(await pathsOf('path=/applications/checkout/adr/')).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/adr/3.md',
        'applications/checkout/adr/2026/dec.md',
      ])
      expect(await pathsOf('path=applications/checkout/adr/2026')).toEqual([
        'applications/checkout/adr/2026/dec.md',
      ])
      // A folder is a whole segment.
      expect(await pathsOf('path=applications/checkout-')).toEqual([])
      // A prefix is a folder: one that names the file itself is no folder of it.
      expect(await pathsOf('path=applications/checkout/prd/alpha.md')).toEqual([])
      expect(await pathsOf('path=applications/checkout/prd/alpha')).toEqual([])
      expect(await pathsOf('path=applications&limit=200')).toHaveLength(everywhere())
      expect(await pathsOf('path=applications/checkout-v2')).toEqual([
        'applications/checkout-v2/prd/other.md',
      ])
    })

    test('matches text in the title or in the summary, whatever the case, taking the wildcards of LIKE as themselves', async () => {
      expect(await pathsOf('q=adr')).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/adr/3.md',
      ])
      expect(await pathsOf('q=notes')).toEqual([
        'applications/checkout/adr/2026/dec.md',
        'applications/checkout/prd/2025/q1.md',
      ])
      // In the path, never.
      expect(await pathsOf(`collection=${CHECKOUT}&q=runbooks`)).toEqual([])
      // A percent sign and an underscore are characters of the text, not wildcards: otherwise every document would match.
      expect(await pathsOf('q=%25')).toEqual(['applications/checkout/prd/escape.md'])
      expect(await pathsOf('q=_')).toEqual(['applications/checkout/prd/escape.md'])
      expect(await pathsOf(`q=${encodeURIComponent('100% done')}`)).toEqual([
        'applications/checkout/prd/escape.md',
      ])
      expect(await pathsOf('q=%25x')).toEqual([])
      expect(await pathsOf(`q=${encodeURIComponent('\\')}`)).toEqual([])
    })

    test('lists the documents updated in a range of time, a day counting from its midnight in UTC', async () => {
      const between = (after: string, before?: string) => {
        const parameters = new URLSearchParams({ collection: CHECKOUT, updated_after: after })
        if (before !== undefined) parameters.set('updated_before', before)
        return pathsOf(parameters.toString())
      }
      // The time after is in the range, and the time before is not.
      expect(await between(`${NOON}14.000Z`, `${NOON}26.000Z`)).toEqual([
        'applications/checkout/prd/beta.md',
        'applications/checkout/adr/3.md',
      ])
      expect(await between(`${NOON}15.000Z`, `${NOON}16.000Z`)).toEqual([
        'applications/checkout/adr/3.md',
      ])
      // A day counts from its midnight, and stops at the midnight of the day before it.
      expect(await between('2026-11-29', '2026-11-30')).toEqual(
        pathsIn(ofCheckout(), ['updated', 'desc']),
      )
      expect(await between('2026-11-30')).toEqual([])
      expect(await between('2026-11-01', '2026-11-29')).toEqual([])
      // With an offset: four hours after noon in a zone two hours behind UTC, which is after everything, written in the first minute.
      expect(await between(`${NOON}14.000Z`, '2026-11-29T16:00:00-02:00')).toEqual([
        'applications/checkout/adr/12.md',
        'applications/checkout/prd/beta.md',
        'applications/checkout/adr/3.md',
      ])
      // The year 0000 is a year to Zod and to JavaScript, and the store does not keep it: before the review of R1.7 the store refused it and both routes answered 500.
      const noYear = 'names the year 0000, which the store does not keep. Its first year is 0001'
      for (const parameter of ['updated_after', 'updated_before']) {
        const refused = await list(`collection=${CHECKOUT}&${parameter}=0000-01-01`)
        expect(refused.status, parameter).toBe(400)
        expect((refused.body as ProblemBody).errors).toEqual([
          { path: `query.${parameter}`, message: noYear },
        ])
        const refusedFolders = await folders(`collection=${CHECKOUT}&${parameter}=0000-01-01`)
        expect(refusedFolders.status, parameter).toBe(400)
        expect((refusedFolders.body as ProblemBody).errors).toEqual([
          { path: `query.${parameter}`, message: noYear },
        ])
        // Offsets that shift the UTC instant into year 0000 or year 10000 must also be 400, never 500.
        for (const shifted of ['0001-01-01T00:00:00+05:00', '9999-12-31T23:59:59-05:00']) {
          const shiftedResponse = await list(
            `collection=${CHECKOUT}&${parameter}=${encodeURIComponent(shifted)}`,
          )
          expect(shiftedResponse.status, `${parameter}=${shifted}`).toBe(400)
          expect((shiftedResponse.body as ProblemBody).errors?.[0]?.path).toBe(`query.${parameter}`)
        }
      }
      // The first year the store keeps is read, on both routes.
      expect(await between('0001-01-01', '0002-01-01')).toEqual([])
      expect((await folders(`collection=${CHECKOUT}&updated_after=0001-01-01`)).status).toBe(200)
      // A milestone that is blank is empty, as its header refuses it.
      const blank = await list(`collection=${CHECKOUT}&milestone=%20`)
      expect(blank.status).toBe(400)
      expect((blank.body as ProblemBody).errors).toEqual([
        { path: 'query.milestone', message: 'is empty' },
      ])
    })

    test('says how many documents the filters match, whatever the page asked for', async () => {
      const every = await list('count=true&limit=2')
      const page = every.body as Page
      expect(page.documents).toHaveLength(2)
      expect(page.count).toBe(everywhere())
      expect(
        (await list(`collection=${CHECKOUT}&count=true&limit=2&status=draft`)).body,
      ).toMatchObject({
        count: 3,
      })
      // The count is of the documents that meet the filters, on every page.
      const first = await list(`collection=${CHECKOUT}&limit=2`)
      const later = await list(
        `collection=${CHECKOUT}&count=true&limit=2&cursor=${encodeURIComponent((first.body as Page).next_cursor ?? '')}`,
      )
      expect((later.body as Page).count).toBe(ofCheckout().length)
      expect((await list(`collection=${CHECKOUT}&count=false`)).body).toMatchObject({ count: null })
    })

    test('is asked for with a limit between 1 and 200, one value for each parameter read once, and no parameter it does not read', async () => {
      for (const limit of ['0', '201', '-1', '1.5', 'x', '']) {
        const refused = await list(`limit=${limit}`)
        expect(refused.status, limit).toBe(400)
        expect((refused.body as ProblemBody).errors?.[0]?.path).toBe('query.limit')
      }
      expect((await list('limit=200')).status).toBe(200)
      const twice = await list('limit=5&limit=6&sort=title&sort=path&q=a&q=b&cursor=&cursor=')
      expect(twice.status).toBe(400)
      expect((twice.body as ProblemBody).errors?.map((issue) => issue.path).sort()).toEqual([
        'query.cursor',
        'query.limit',
        'query.q',
        'query.sort',
      ])
      expect(
        (twice.body as ProblemBody).errors?.every(
          (issue) => issue.message === 'was sent more than once. Send it once',
        ),
      ).toBe(true)
      // A filter that may repeat reads each value, and names the one at fault.
      expect((await list('status=draft&status=bogus')).body as ProblemBody).toMatchObject({
        errors: [
          {
            path: 'query.status',
            message: expect.stringContaining('(the second value)'),
          },
        ],
      })
      expect((await list('tag=a&tag=Not%20a%20tag')).body as ProblemBody).toMatchObject({
        errors: [
          {
            path: 'query.tag.1',
            message: expect.stringContaining('must start with a letter or a digit'),
          },
        ],
      })
      // Fifty values at most.
      const fiftyOne = new URLSearchParams()
      for (let n = 0; n < 51; n++) fiftyOne.append('status', 'draft')
      const tooMany = await list(fiftyOne.toString())
      expect(tooMany.status).toBe(400)
      expect((tooMany.body as ProblemBody).errors?.[0]?.message).toBe(
        'Too big: expected array to have <=50 items',
      )
      const unknown = await list('bogus=1')
      expect(unknown.status).toBe(400)
      expect((unknown.body as ProblemBody).errors).toEqual([
        { path: 'query', message: 'Unrecognized key: "bogus"' },
      ])
      for (const [query, path] of [
        ['only_deleted=true', 'query.only_deleted'],
        ['updated_after=2026-11-30&updated_before=2026-11-01', 'query.updated_before'],
        ['label=__proto__=x', 'query.label'],
        ['sort=name', 'query.sort'],
        ['path=..', 'query.path'],
        ['updated_after=yesterday', 'query.updated_after'],
      ] as const) {
        const refused = await list(query)
        expect(refused.status, query).toBe(400)
        expect((refused.body as ProblemBody).errors?.[0]?.path, query).toBe(path)
      }
    })

    test('leaves out the documents that are deleted, and lists them to a caller who may delete, with the time of their deletion', async () => {
      const target = corpus.find((document) => document.path === 'applications/checkout/adr/3.md')
      const targetId = target?.id ?? ''
      expect(await documents.delete(targetId, alice, nextRequest())).toBe('deleted')
      expect(await pathsOf(`collection=${CHECKOUT}`)).not.toContain(
        'applications/checkout/adr/3.md',
      )
      expect(await pathsOf(`collection=${CHECKOUT}&include_deleted=false`)).not.toContain(
        'applications/checkout/adr/3.md',
      )
      // Its path is free: another document takes it, and both are listed to an administrator.
      const replacement = await create(
        seed('applications/checkout/adr/3.md', { title: 'adr 3 again', updated: at(40) }),
      )
      const both = await list(
        `collection=${CHECKOUT}&include_deleted=true&path=applications/checkout/adr&sort=path:asc`,
      )
      expect(both.status, both.text).toBe(200)
      const page = both.body as Page
      // By bytes, "2026" comes before "3.md". The same path twice: the document that is deleted has the older id, and comes first.
      expect(
        page.documents.map((document) => [document.path, document.deleted_at === null]),
      ).toEqual([
        ['applications/checkout/adr/12.md', true],
        ['applications/checkout/adr/2026/dec.md', true],
        ['applications/checkout/adr/3.md', false],
        ['applications/checkout/adr/3.md', true],
      ])
      const deleted = page.documents.find((document) => document.id === targetId) as Listed
      expect(deleted.deleted_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      expect(new Date(deleted.deleted_at ?? '').getTime()).toBeGreaterThan(Date.now() - 60_000)
      // Only those, and the count follows.
      const only = await list(`collection=${CHECKOUT}&include_deleted=true&only_deleted=true`)
      expect((only.body as Page).documents.map((document) => document.id)).toEqual([targetId])
      expect(
        (await list(`collection=${CHECKOUT}&include_deleted=true&count=true`)).body,
      ).toMatchObject({ count: ofCheckout().length + 1 })
      expect((await list(`collection=${CHECKOUT}&count=true`)).body).toMatchObject({
        count: ofCheckout().length,
      })
      // The walk of an administrator goes through both documents at the one path.
      const ids = await walk(
        `collection=${CHECKOUT}&path=applications/checkout/adr&include_deleted=true&sort=path&limit=1`,
      )
      expect(new Set(ids.seen).size).toBe(4)
      // From here on the corpus holds the replacement in the place of the document that was deleted.
      corpus.splice(corpus.indexOf(target as Seed), 1, replacement)
    })

    test('lets only a caller who may delete ask for the documents that are deleted', async () => {
      for (const credentials of [reader, writer]) {
        for (const query of [
          'include_deleted=true',
          'include_deleted=true&only_deleted=true',
          'include_deleted=true&limit=0',
          'include_deleted=true&bogus=1',
        ]) {
          const refused = await list(query, credentials)
          expect(refused.status, query).toBe(403)
          expect((refused.body as ProblemBody).detail, query).toContain('docs:delete')
        }
        const refusedFolders = await folders(
          `collection=${CHECKOUT}&include_deleted=true`,
          credentials,
        )
        expect(refusedFolders.status).toBe(403)
        expect((refusedFolders.body as ProblemBody).detail).toContain('docs:delete')
      }
      expect((await list('include_deleted=true', eraser)).status).toBe(200)
      expect((await list('include_deleted=true', asAlice())).status).toBe(200)
      expect((await folders(`collection=${CHECKOUT}&include_deleted=true`, eraser)).status).toBe(
        200,
      )
      // Without asking, a client that may only read gets the documents that are not deleted.
      expect((await list('', reader)).status).toBe(200)
      expect((await list('include_deleted=false', reader)).status).toBe(200)
    })

    test('shows the former paths a document has, read from the table, and never one that another document took', async () => {
      const moved = await create(
        seed('applications/checkout/prd/moved.md', { title: 'Moved', updated: at(45) }),
      )
      const movedId = moved.id ?? ''
      corpus.push(moved)
      // It moves twice: both paths it had are former paths of it.
      await documents.patch(
        movedId,
        { path: 'applications/checkout/prd/moved-2.md' },
        alice,
        nextRequest(),
      )
      await documents.patch(
        movedId,
        { path: 'applications/checkout/prd/moved-3.md' },
        alice,
        nextRequest(),
      )
      const shown = async () => {
        // In the listing of its folder: a prefix names a folder, and the path of a file names none.
        const answer = await list('path=applications/checkout/prd&limit=200')
        const page = answer.body as Page
        const document = page.documents.find((it) => it.id === movedId)
        expect(document, answer.text).toBeDefined()
        return document as Listed
      }
      expect((await shown()).aliases).toEqual([
        'applications/checkout/prd/moved.md',
        'applications/checkout/prd/moved-2.md',
      ])
      expect((await shown()).header.aliases).toEqual([
        'applications/checkout/prd/moved.md',
        'applications/checkout/prd/moved-2.md',
      ])
      // Another document is created at a path this one had: the path is no longer a former path of this one, though nothing wrote to this one.
      const taker = await create(
        seed('applications/checkout/prd/moved.md', { title: 'Taker', updated: at(46) }),
      )
      corpus.push(taker)
      expect((await shown()).aliases).toEqual(['applications/checkout/prd/moved-2.md'])
      expect((await shown()).header.aliases).toEqual(['applications/checkout/prd/moved-2.md'])
      // The copy in the header of the row still names it: nothing reads that copy.
      const row = await database.pool.query('select header from documents where id = $1', [movedId])
      expect(JSON.stringify(row.rows[0])).toContain('applications/checkout/prd/moved.md')
      // A page lists every document with the former paths it has now.
      const page = await list(
        `collection=${CHECKOUT}&path=applications/checkout/prd&sort=path:asc&limit=200`,
      )
      const listed = (page.body as Page).documents
      expect(listed.length).toBeGreaterThan(3)
      for (const document of listed) {
        expect(document.header.aliases, document.path).toEqual(document.aliases)
      }
      expect(listed.find((document) => document.id === taker.id)?.aliases).toEqual([])
      expect(listed.find((document) => document.id === movedId)?.aliases).toEqual([
        'applications/checkout/prd/moved-2.md',
      ])
      // No listed former path is the path of a document that is not deleted.
      const live = new Set(listed.map((document) => document.path))
      for (const document of listed) {
        for (const alias of document.aliases) expect(live.has(alias), alias).toBe(false)
      }
    })
  })

  describe('a walk while documents are being written', () => {
    /** What was written during a walk: the documents that exist and were written, and those that were created. */
    interface Written {
      readonly written: Set<string>
      readonly created: Set<string>
    }

    interface Written {
      readonly written: Set<string>
      readonly created: Set<string>
    }

    interface Written {
      /** The documents written after the walk began. */
      readonly written: Set<string>
      /** The documents created after the walk began. */
      readonly created: Set<string>
    }

    /**
     * What a walk in the newest-first order holds to: nothing twice; every
     * document that was not written after the walk began exactly once; and
     * nothing else. A document written after it was shown has been seen, and
     * is not held against the walk. A document created after the walk began is
     * never shown: it is newer than the first cursor.
     */
    const expectNoRepeatNorSkip = (
      seen: readonly string[],
      firstPage: readonly string[],
      before: readonly string[],
      during: Written,
      how: string,
    ) => {
      expect(new Set(seen).size, `${how}: nothing is shown twice`).toBe(seen.length)
      const untouched = before.filter((id) => !during.written.has(id))
      const shownUntouched = seen.filter((id) => untouched.includes(id))
      expect(
        [...shownUntouched].sort(),
        `${how}: every document not written meanwhile, once`,
      ).toEqual([...untouched].sort())
      // What the first page showed was there when the walk began.
      const seenAfterTheFirstPage = seen.slice(firstPage.length)
      expect(
        seenAfterTheFirstPage.filter((id) => during.created.has(id)),
        `${how}: nothing created meanwhile`,
      ).toEqual([])
      const known = new Set([...before, ...firstPage])
      expect(
        seenAfterTheFirstPage.filter((id) => !known.has(id)),
        `${how}: nothing that never was there`,
      ).toEqual([])
    }

    let writes = 0
    /**
     * Writes a document of the walk so that it changes: a title of its own
     * makes a version, and moves the document to the time of the write. The
     * same file again would change nothing and leave it where it is (FR-V4).
     */
    const write = async (id: string) => {
      const before = walking.find((document) => document.id === id)
      writes += 1
      const title = `Written meanwhile ${writes}`
      const base = before ?? seed('x.md', { title: 'Written meanwhile', updated: '' })
      await documents.replace(
        id,
        {
          content: encode(
            markdown(base, 'applications/walk').replace(
              `title: ${JSON.stringify(base.title)}`,
              `title: ${JSON.stringify(title)}`,
            ),
          ),
        },
        alice,
        nextRequest(),
      )
    }
    const createDuring = async (during: Written, name: string | number) => {
      const created = await create(
        seed(`applications/walk/created-${name}.md`, {
          title: `Created meanwhile ${name}`,
          // Newer than every document of the walk, and each its own moment.
          updated: at(1000 + during.created.size),
        }),
      )
      during.created.add(created.id ?? '')
      during.written.add(created.id ?? '')
    }

    test('neither repeats nor skips a document while documents are being updated between the pages', async () => {
      const before = walking.map((document) => document.id ?? '')
      const during: Written = { written: new Set(), created: new Set() }
      const seen: string[] = []
      let firstPage: string[] = []
      let cursor: string | null = null
      let page = 0
      for (;;) {
        const parameters = new URLSearchParams({
          collection: 'applications/walk',
          limit: '4',
          sort: 'updated:desc',
        })
        if (cursor !== null) parameters.set('cursor', cursor)
        const answer = await list(parameters.toString())
        expect(answer.status, answer.text).toBe(200)
        const body = answer.body as Page
        const ids = body.documents.map((document) => document.id)
        seen.push(...ids)
        if (page === 0) firstPage = ids
        cursor = body.next_cursor
        page += 1
        if (cursor === null) break
        // Between two pages: a document shown already is written, one not shown yet is written, one is created, and one not shown yet is deleted.
        const shown = ids[0]
        const notYet = before.find((id) => !seen.includes(id) && !during.written.has(id))
        if (shown !== undefined && page % 2 === 1) {
          during.written.add(shown)
          await write(shown)
        }
        if (notYet !== undefined && page % 3 !== 0) {
          during.written.add(notYet)
          await write(notYet)
        }
        await createDuring(during, page)
        const toDelete = before.find(
          (id) => !seen.includes(id) && !during.written.has(id) && id !== notYet,
        )
        if (toDelete !== undefined && page % 2 === 0) {
          await documents.delete(toDelete, alice, nextRequest())
          during.written.add(toDelete)
        }
      }
      expect(page).toBeGreaterThan(5)
      expect(during.written.size).toBeGreaterThan(5)
      expect(during.created.size).toBeGreaterThan(3)
      expectNoRepeatNorSkip(seen, firstPage, before, during, 'between the pages')
    }, 120_000)

    test('neither repeats nor skips a document while four writers write the same collection', async () => {
      // The documents of the collection as it is now: the test before deleted some, and created others.
      const before = (
        (await list('collection=applications/walk&limit=200')).body as Page
      ).documents.map((document) => document.id)
      expect(before.length).toBeGreaterThan(30)
      // What the writers wrote after the walk began. It starts empty with each pass: a document written in a pass before counts as written in this one only if it is written again.
      let during: { written: Set<string>; created: Set<string> } = {
        written: new Set(),
        created: new Set(),
      }
      let stop = false
      const failures: unknown[] = []
      // A gate the writers wait at. Closed, it lets the writes in flight land and starts none: the walk then reads its first page against the store as it is, and the writers resume once that page is read. So "after the walk began" is exact.
      let closed = false
      let waiting: (() => void)[] = []
      const inFlight = new Set<Promise<unknown>>()
      const close = async () => {
        closed = true
        await Promise.all([...inFlight])
      }
      const open = () => {
        closed = false
        for (const resume of waiting) resume()
        waiting = []
      }
      // Four writers, each writing a document of the collection as fast as the store takes them. A write is recorded when it starts: the walk can read the row it moves before the promise comes back.
      const writers = Array.from({ length: 4 }, (_, worker) =>
        (async () => {
          for (let n = 0; !stop; n++) {
            try {
              if (closed) {
                await new Promise<void>((resolve) => {
                  waiting.push(resolve)
                })
              }
              if (stop) return
              const id = before[(worker * 7 + n * 13) % before.length]
              if (id === undefined) continue
              during.written.add(id)
              const flight = write(id)
              inFlight.add(flight)
              await flight
              inFlight.delete(flight)
            } catch (error) {
              failures.push(error)
              return
            }
          }
        })(),
      )
      // Pages of one, so that the writers land between the pages. The writers are stopped even when a check fails, or they would write under the tests that follow.
      try {
        for (let pass = 0; pass < 3; pass++) {
          await close()
          let writtenBefore: string[] = []
          const { seen, firstPage } = await walk(
            'collection=applications/walk&sort=updated:desc&limit=1',
            () => {
              // The first page is read: the walk is under way from here.
              writtenBefore = [...during.written]
              during = { written: new Set(), created: new Set() }
              open()
            },
          )
          expect(writtenBefore.length).toBeGreaterThan(0)
          expectNoRepeatNorSkip(seen, firstPage, before, during, `under writers, pass ${pass + 1}`)
        }
      } finally {
        stop = true
        open()
        await Promise.all(writers)
      }
      expect(failures).toEqual([])
    }, 120_000)

    test('lists again, at the end, a document written after it was shown, in the order of the oldest first', async () => {
      // The order of the oldest first sorts by the time of the last change: a document written after it was shown is newer than the cursor, and comes at the end, as it would in a list read anew.
      const before = (await list('collection=applications/walk&limit=200')).body as Page
      const idsBefore = before.documents.map((document) => document.id)
      const seen: string[] = []
      const writtenAfterShown = new Set<string>()
      let cursor: string | null = null
      for (;;) {
        const parameters = new URLSearchParams({
          collection: 'applications/walk',
          limit: '5',
          sort: 'updated:asc',
        })
        if (cursor !== null) parameters.set('cursor', cursor)
        const answer = await list(parameters.toString())
        const body = answer.body as Page
        const ids = body.documents.map((document) => document.id)
        seen.push(...ids)
        cursor = body.next_cursor
        if (cursor === null) break
        // The first document of the page was shown: write it once.
        const first = ids[0]
        if (first !== undefined && !writtenAfterShown.has(first)) {
          await write(first)
          writtenAfterShown.add(first)
        }
      }
      // Every document is shown, and each one that is shown twice is one that was written after it was shown the first time.
      expect([...new Set(seen)].sort()).toEqual([...idsBefore].sort())
      const twice = seen.filter((id, index) => seen.indexOf(id) !== index)
      expect(twice.length).toBeGreaterThan(0)
      for (const id of twice) expect(writtenAfterShown.has(id), id).toBe(true)
    }, 120_000)
  })

  describe('the folders of a collection', () => {
    const ADR = 'applications/checkout/adr'
    const PRD = 'applications/checkout/prd'

    test('come back one level at a time, each with the number of live documents under it, subfolders included', async () => {
      const answer = await folders(`collection=${CHECKOUT}`)
      expect(answer.status, answer.text).toBe(200)
      expect(answer.body).toEqual({
        path: CHECKOUT,
        folders: [
          // 12.md and the document at 3.md are in the folder itself, and 2026 has one under it.
          { path: ADR, count: 3 },
          // alpha, beta, escape, 2025/q1, moved-3 and the taker of moved.md.
          { path: PRD, count: 6 },
          { path: 'applications/checkout/runbooks', count: 1 },
        ],
      })
      // The next level, and the level under it.
      expect((await folders(`path=${ADR}`)).body).toEqual({
        path: ADR,
        folders: [{ path: `${ADR}/2026`, count: 1 }],
      })
      expect(
        (await folders(`collection=${CHECKOUT}&path=/applications/checkout/prd/`)).body,
      ).toEqual({
        path: PRD,
        folders: [{ path: `${PRD}/2025`, count: 1 }],
      })
      expect((await folders(`path=${ADR}/2026`)).body).toEqual({
        path: `${ADR}/2026`,
        folders: [],
      })
      // A file in the folder is no folder: deploy.md is the only document of runbooks, which has no subfolder.
      expect((await folders('path=applications/checkout/runbooks')).body).toEqual({
        path: 'applications/checkout/runbooks',
        folders: [],
      })
    })

    test('take the filters of the listing into account', async () => {
      expect((await folders(`collection=${CHECKOUT}&status=draft`)).body).toEqual({
        path: CHECKOUT,
        folders: [
          // 3.md again, which replaced the deleted one.
          { path: ADR, count: 1 },
          // alpha, escape, moved-3 and the taker.
          { path: PRD, count: 4 },
        ],
      })
      expect((await folders(`collection=${CHECKOUT}&owner=bob`)).body).toEqual({
        path: CHECKOUT,
        folders: [
          // 12.md, and 2025/q1.md under prd.
          { path: ADR, count: 1 },
          { path: PRD, count: 1 },
        ],
      })
      expect((await folders(`collection=${CHECKOUT}&q=notes`)).body).toEqual({
        path: CHECKOUT,
        folders: [
          { path: ADR, count: 1 },
          { path: PRD, count: 1 },
        ],
      })
      expect((await folders(`collection=${CHECKOUT}&status=deprecated&path=${PRD}`)).body).toEqual({
        path: PRD,
        folders: [{ path: `${PRD}/2025`, count: 1 }],
      })
      expect(
        (
          await folders(
            `collection=${CHECKOUT}&updated_after=${encodeURIComponent(`${NOON}14.000Z`)}`,
          )
        ).body,
      ).toEqual({
        path: CHECKOUT,
        folders: [
          { path: ADR, count: 2 },
          // beta, moved-3 and the taker: the others were updated before the time after.
          { path: PRD, count: 3 },
        ],
      })
    })

    test('do not count a document that is deleted, unless a caller who may delete asks for the documents that are deleted', async () => {
      // 2026 holds one document: delete it, and the folder is gone from the level above.
      const dec = corpus.find((document) => document.path === `${ADR}/2026/dec.md`)
      expect(await documents.delete(dec?.id ?? '', alice, nextRequest())).toBe('deleted')
      expect((await folders(`collection=${CHECKOUT}`)).body).toEqual({
        path: CHECKOUT,
        folders: [
          { path: ADR, count: 2 },
          { path: PRD, count: 6 },
          { path: 'applications/checkout/runbooks', count: 1 },
        ],
      })
      expect((await folders(`path=${ADR}`)).body).toEqual({ path: ADR, folders: [] })
      expect((await folders(`collection=${CHECKOUT}&include_deleted=true`)).body).toEqual({
        path: CHECKOUT,
        folders: [
          // The document deleted at 3.md is under the path of the one that is not deleted, and counts too.
          { path: ADR, count: 4 },
          { path: PRD, count: 6 },
          { path: 'applications/checkout/runbooks', count: 1 },
        ],
      })
      expect((await folders(`path=${ADR}&include_deleted=true&only_deleted=true`)).body).toEqual({
        path: ADR,
        folders: [{ path: `${ADR}/2026`, count: 1 }],
      })
    })

    test('are read for a path alone, for a kind, and for a collection that does not exist', async () => {
      expect((await folders(`path=${PRD}`)).body).toMatchObject({ path: PRD })
      const kind = await folders('path=applications')
      expect(kind.status, kind.text).toBe(200)
      expect((kind.body as Folders).folders.map((folder) => folder.path)).toEqual([
        'applications/bulk',
        CHECKOUT,
        'applications/checkout-v2',
        'applications/ledger',
        'applications/walk',
      ])
      // A folder is a whole segment: checkout-v2 is a folder of applications, not of checkout.
      expect((kind.body as Folders).folders.map((folder) => [folder.path, folder.count])).toEqual([
        ['applications/bulk', 55],
        [CHECKOUT, 9],
        ['applications/checkout-v2', 1],
        ['applications/ledger', 1],
        // Forty, and the ones the writers created meanwhile.
        ['applications/walk', expect.any(Number)],
      ])
      const nowhere = await folders('collection=applications/nowhere')
      expect(nowhere.status).toBe(200)
      expect(nowhere.body).toEqual({ path: 'applications/nowhere', folders: [] })
    })

    test('need credentials, the scope to read, a collection or a folder, and the folder inside the collection', async () => {
      expect((await app.request(`/v1/documents/folders?collection=${CHECKOUT}`)).status).toBe(401)
      const noScope = await auth.createClient(
        { name: 'listing-deleter', scopes: ['docs:delete'] },
        alice,
        nextRequest(),
      )
      const forbidden = await folders(`collection=${CHECKOUT}`, {
        Authorization: `Bearer ${noScope.token}`,
      })
      expect(forbidden.status).toBe(403)
      expect((forbidden.body as ProblemBody).detail).toContain('docs:read')
      const none = await folders('')
      expect(none.status).toBe(400)
      expect(none.text).toContain('names no folder')
      for (const query of [
        `collection=${CHECKOUT}&path=applications/ledger`,
        `collection=${CHECKOUT}&path=applications/checkout-v2/x`,
        `collection=${CHECKOUT}&limit=5`,
        `collection=${CHECKOUT}&collection=applications/ledger`,
        `collection=${CHECKOUT}&sort=title`,
        'path=..',
        'path=applications/checkout/prd/alpha.md%20x',
      ]) {
        const refused = await folders(query)
        expect(refused.status, query).toBe(400)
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
     * The plan of a statement with sequential scans, bitmap scans and sorts out
     * of the question: what is left is what an index answers, in its own order.
     * On a table of a hundred rows the planner would rather scan and sort.
     */
    const planFromIndexes = async (text: string, params: unknown[]) => {
      const client = await database.pool.connect()
      try {
        await client.query('begin')
        for (const setting of [
          'enable_seqscan',
          'enable_bitmapscan',
          'enable_sort',
          'enable_incremental_sort',
        ]) {
          await client.query(`set local ${setting} = off`)
        }
        const explained = await client.query(`explain (format json) ${text}`, params)
        const plans = explained.rows[0]?.['QUERY PLAN'] as
          | { Plan: Record<string, unknown> }[]
          | undefined
        return plans?.[0]?.Plan
      } finally {
        await client.query('rollback')
        client.release()
      }
    }

    const indexConditions = (plan: Record<string, unknown>) =>
      nodesOf(plan)
        .map((node) => node['Index Cond'])
        .filter((condition) => condition !== undefined)
        .join('\n')
    const indexes = (plan: Record<string, unknown>) =>
      nodesOf(plan)
        .map((node) => node['Index Name'])
        .filter((name) => name !== undefined)
    const sorts = (plan: Record<string, unknown>) =>
      nodesOf(plan).filter((node) => node['Node Type'] === 'Sort').length

    const live: ListingWhere = { filter: { deleted: 'exclude' }, collectionIds: undefined }

    test('read the folders through the index on the path, compared by bytes', async () => {
      const statement = foldersStatement(database.db, CHECKOUT, live).toSQL()
      expect(statement.sql).toContain('collate "C"')
      const plan = (await planFromIndexes(statement.sql, statement.params)) as Record<
        string,
        unknown
      >
      expect(plan).toBeDefined()
      // EXPLAIN writes the column of the index without the name of its table.
      expect(indexConditions(plan)).toContain('(path)::text')
      expect(indexes(plan)).toContain('documents_path_idx')
    })

    test('read a page of a folder in the order of the path from the index, with no sort', async () => {
      const statement = listingStatement(database.db, {
        where: { ...live, filter: { deleted: 'exclude', path: CHECKOUT } },
        sort: { field: 'path', direction: 'asc' },
        position: undefined,
        limit: 51,
      }).toSQL()
      const plan = (await planFromIndexes(statement.sql, statement.params)) as Record<
        string,
        unknown
      >
      expect(sorts(plan)).toBe(0)
      expect(indexes(plan)).toContain('documents_path_idx')
      expect(indexConditions(plan)).toContain('(path)::text')
    })

    test('read the newest first from an index, everywhere and in one collection', async () => {
      const checkout = await database.pool.query('select id from collections where slug = $1', [
        'checkout',
      ])
      const collectionId = checkout.rows[0]?.id as string | undefined
      for (const collectionIds of [undefined, [collectionId ?? '']]) {
        const statement = listingStatement(database.db, {
          where: { ...live, collectionIds },
          sort: { field: 'updated', direction: 'desc' },
          position: undefined,
          limit: 51,
        }).toSQL()
        const plan = (await planFromIndexes(statement.sql, statement.params)) as Record<
          string,
          unknown
        >
        expect(sorts(plan), String(collectionIds)).toBe(0)
        expect(
          collectionIds === undefined
            ? indexes(plan).includes('documents_updated_idx')
            : indexes(plan).includes('documents_collection_updated_idx'),
          String(collectionIds),
        ).toBe(true)
      }
    })

    test('keep the cursor a condition of the index, in both directions', async () => {
      for (const direction of ['asc', 'desc'] as const) {
        const statement = listingStatement(database.db, {
          where: live,
          sort: { field: 'updated', direction },
          position: { key: at(12), id: 'ffffffff-ffff-7fff-8fff-ffffffffffff' },
          limit: 51,
        }).toSQL()
        const plan = (await planFromIndexes(statement.sql, statement.params)) as Record<
          string,
          unknown
        >
        expect(sorts(plan), direction).toBe(0)
        expect(indexes(plan), direction).toContain('documents_updated_idx')
        expect(indexConditions(plan), direction).toContain('ROW(')
      }
    })

    test('take a folder by bytes, where the collation of the database finds less', async () => {
      const byLike = await database.pool.query(
        'select count(*)::int as count from documents where deleted_at is null and path like $1',
        [`${CHECKOUT}/%`],
      )
      // `under` is the range with the collation, and gives what LIKE gives.
      const statement = database.db
        .select({ count: sql<number>`count(*)::int` })
        .from(documentsTable)
        .where(sql`${under(CHECKOUT)} and ${documentsTable.deletedAt} is null`)
        .toSQL()
      const byRange = await database.pool.query(statement.sql, statement.params)
      expect(byRange.rows[0]).toEqual(byLike.rows[0])
      const live = (byLike.rows[0] as { count: number }).count
      expect(live).toBeGreaterThan(5)
      // The same bounds compared by the collation of the database: under one that is not C they find less, since the hyphen and the slash of other paths count for nothing at first. That is why the index and the comparison are by bytes.
      const collation = await database.pool.query(
        'select datcollate from pg_database where datname = current_database()',
      )
      const plain = await database.pool.query(
        'select count(*)::int as count from documents where deleted_at is null and path >= $1 and path < $2',
        [`${CHECKOUT}/`, `${CHECKOUT}0`],
      )
      if (!/^(C|POSIX)$/i.test(String(collation.rows[0]?.datcollate))) {
        expect((plain.rows[0] as { count: number }).count).toBeLessThan(live)
      }
    })

    test('match text in the summary of a document', async () => {
      const withSummary = await create(
        seed('applications/checkout/prd/summary.md', {
          title: 'Payments of a day',
          summary: 'Reconcile the payments of a day against the ledger',
          updated: at(48),
        }),
      )
      corpus.push(withSummary)
      expect((await documents.get(withSummary.id ?? ''))?.header.summary).toBe(
        'Reconcile the payments of a day against the ledger',
      )
      expect(await pathsOf('q=RECONCILE')).toEqual(['applications/checkout/prd/summary.md'])
      expect(await pathsOf(`q=${encodeURIComponent('against the LEDGER')}`)).toEqual([
        'applications/checkout/prd/summary.md',
      ])
      expect(await pathsOf('q=payments%20of%20a%20day')).toEqual([
        'applications/checkout/prd/summary.md',
      ])
    })

    test('take the wildcards of a text match as themselves', () => {
      expect(matching('100% done_now')).toBe('%100\\% done\\_now%')
      expect(matching('a\\b')).toBe('%a\\\\b%')
      expect(matching('plain')).toBe('%plain%')
    })
  })
})
