import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { connect, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { type Logger, pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import {
  createDeriveThread,
  type Derive,
  type DeriveLimits,
  type DeriveOutcome,
  type DeriveRequest,
} from '../../src/indexing/derive-thread'
import { deriveFile } from '../../src/indexing/pipeline'
import { createWorker, type Worker, type WorkerDependencies } from '../../src/indexing/worker'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { createAuthService } from '../../src/services/auth/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { blobKey, sha256Hex } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { listChunks, listLinks, listSections } from '../../src/storage/db/derived'
import {
  claimJob,
  findJob,
  finishJob,
  type JobRecord,
  listJobs,
  queueLagSeconds,
  releaseStaleJobs,
  renewJobs,
  retryDeadJob,
} from '../../src/storage/db/jobs'
import { runMigrations } from '../../src/storage/db/migrate'
import { createReadiness } from '../../src/storage/readiness'
import { PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { pdfFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/**
 * The queue and the worker against PostgreSQL and RustFS (R1.9; prd.md,
 * FR-I1, FR-I2 and FR-I4; architecture.md, D-11 and section 9.3): how a job
 * is taken, held, given back and ended; the worker that indexes what each job
 * names; and the jobs as administrators see them.
 */

const LIMIT = 2 * 1024 * 1024
const MiB = 1024 * 1024
const BUCKET = 'blueprint-worker'
const REPOSITORY = join(import.meta.dir, '..', '..')
const alice: Principal = { kind: 'human', name: 'alice' }
const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })
const encode = (text: string) => new TextEncoder().encode(text)
const logger = pino({ level: 'silent' })
let request = 0
const nextRequest = () => `req_${++request}`

/** Limits no honest document reaches. */
const GENEROUS: DeriveLimits = { timeoutMs: 60_000, memoryLimitBytes: 2048 * MiB }
/** A backoff with no wait, for the tests that follow a job to its death. */
const atOnce = (): number => 0

/** A header of a document, with what the test names. */
function header(title: string, summary: string): string {
  return [
    '---',
    'schema_version: 1',
    `title: "${title}"`,
    'type: runbook',
    'status: draft',
    'collection: applications/checkout',
    'owners: [payments-platform]',
    'authors: [alice]',
    'summary: >-',
    `  ${summary}`,
    'runbook: {}',
    '---',
    '',
  ].join('\n')
}

/** Polls until `condition` holds, or fails after `timeoutMs`, saying what `seen` reads then. */
async function until(
  condition: () => Promise<boolean>,
  what: string,
  timeoutMs = 15_000,
  seen: () => Promise<string> = async () => '',
) {
  const end = performance.now() + timeoutMs
  while (performance.now() < end) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(
    `Gave up waiting for ${what} after ${timeoutMs} ms${(await seen()) === '' ? '' : `: ${await seen()}`}`,
  )
}

interface ScriptedDerive extends Derive {
  /** Every parse the worker asked for, in order. */
  readonly requests: DeriveRequest[]
}

/**
 * A parser that answers as the test decides, in the thread of the test. A
 * parse that is aborted answers `stopped`, as the real one does.
 */
function scriptedDerive(
  answer: (request: DeriveRequest, call: number) => Promise<DeriveOutcome> | DeriveOutcome,
): ScriptedDerive {
  const requests: DeriveRequest[] = []
  const aborts = new Set<() => void>()
  const stopAll = () => {
    for (const abort of aborts) abort()
    aborts.clear()
  }
  return {
    requests,
    async derive(request) {
      requests.push(request)
      const stopped = new Promise<DeriveOutcome>((resolve) =>
        aborts.add(() => resolve({ kind: 'stopped' })),
      )
      try {
        return await Promise.race([
          stopped,
          Promise.resolve().then(() => answer(request, requests.length)),
        ])
      } finally {
        stopAll()
      }
    },
    abort: stopAll,
    end: stopAll,
  }
}

/** A parse that never ends until it is aborted. */
const never = (): Promise<DeriveOutcome> => new Promise<DeriveOutcome>(() => {})
/** A parse that ends after `ms`, as a document that takes that long to read. */
const after = async (request: DeriveRequest, ms: number): Promise<DeriveOutcome> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
  return {
    kind: 'derived',
    derived: await deriveFile({ bytes: request.bytes, file: request.file }),
  }
}
/** A parse that gives the real rows of the file, in the thread of the test. */
const realRows = async (request: DeriveRequest): Promise<DeriveOutcome> => ({
  kind: 'derived',
  derived: await deriveFile({ bytes: request.bytes, file: request.file }),
})
let container: StartedPostgreSqlContainer
let store: LocalObjectStore
let database: Database
let blobs: S3BlobStore
let collections: ReturnType<typeof createCollectionService>
let documents: DocumentService
let auth: ReturnType<typeof createAuthService>
/** The application with the real services, for the routes of jobs. */
let app: ReturnType<typeof createApp>

/** A Markdown document at a path, created through the service. */
async function createMarkdown(path: string, title: string, body: string) {
  const written = await documents.create(
    { path, content: encode(`${header(title, `What ${title} is about.`)}${body}`) },
    alice,
    nextRequest(),
  )
  return written.document
}

/**
 * Gives a document another file than the service stored for it, under the
 * checksum the worker will read. For a file that the service itself could not
 * have written in the time of a request: the worker must be bounded on such a
 * file, and the way it reached the store does not matter to the worker.
 */
async function fileWith<T extends { id: string }>(doc: T, file: string | Uint8Array): Promise<T> {
  const bytes = typeof file === 'string' ? encode(file) : file
  const sha256 = sha256Hex(bytes)
  await blobs.putIfAbsent(blobKey(sha256), bytes)
  await database.pool.query(
    `update documents set current_sha256 = $2, current_size_bytes = $3 where id = $1`,
    [doc.id, sha256, bytes.byteLength],
  )
  await database.pool.query(
    `update document_versions set sha256 = $2, size_bytes = $3 where document_id = $1 and revision = 1`,
    [doc.id, sha256, bytes.byteLength],
  )
  return doc
}

/** The jobs of a document, the oldest first. */
async function jobsOf(documentId: string): Promise<JobRecord[]> {
  const rows = await database.pool.query(
    `select id from jobs where payload->>'document_id' = $1 order by created_at, id`,
    [documentId],
  )
  const all = await Promise.all(rows.rows.map((row) => findJob(database.db, row.id as string)))
  return all.filter((job): job is JobRecord => job !== undefined)
}

/** The state of a document's index. */
async function stateOf(documentId: string) {
  const rows = await database.pool.query(
    'select index_status, indexed_revision from documents where id = $1',
    [documentId],
  )
  return rows.rows[0] as { index_status: string; indexed_revision: number | null }
}

/** The rows the indexer derived for a document. */
async function rowsOf(documentId: string) {
  return {
    sections: await listSections(database.db, documentId),
    links: await listLinks(database.db, documentId),
    chunks: await listChunks(database.db, documentId),
  }
}

/** A logger that keeps what it is told, to read what a worker said of its jobs. */
function recordingLogger(): { logger: Logger; said: () => Record<string, unknown>[] } {
  const said: Record<string, unknown>[] = []
  const note =
    (level: number) =>
    (fields: Record<string, unknown>, msg: string): void => {
      said.push({ level, msg, ...fields })
    }
  const logger = {
    child: () => logger,
    debug: note(20),
    info: note(30),
    warn: note(40),
    error: note(50),
  } as unknown as Logger
  return { logger, said: () => said }
}

/** A worker of the test: it looks often, and it is stopped after the test. */
const started = new Set<Worker>()
function workerWith(derive: Derive, options: Partial<WorkerDependencies> = {}): Worker {
  const worker = createWorker({
    database,
    blobs,
    derive,
    logger,
    limits: GENEROUS,
    pollMs: 20,
    ...options,
  })
  started.add(worker)
  return worker
}
async function stop(worker: Worker): Promise<void> {
  await worker.stop()
  started.delete(worker)
}
/** Runs a worker until no job of the queue is due, then stops it. */
async function drain(worker: Worker): Promise<void> {
  const running = worker.run()
  try {
    await until(
      async () => {
        // The times a worker writes are those of the clock of the process, as its claims are: the same clock is read here, and not the clock of the store.
        const rows = await database.pool.query(
          `select count(*)::int as n from jobs where status = 'running' or (status = 'pending' and run_at <= $1)`,
          [new Date()],
        )
        return (rows.rows[0] as { n: number }).n === 0
      },
      'the queue to be empty',
      30_000,
    )
  } finally {
    await worker.stop()
    await running
    started.delete(worker)
  }
}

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
    bucket: BUCKET,
    region: LOCAL_S3_REGION,
    logger,
  })
  await blobs.ensureBucket()
  collections = createCollectionService({ database })
  documents = createDocumentService({
    database,
    blobs,
    documentBytes: LIMIT,
    retentionDeletedDays: 30,
    publicBaseUrl: PUBLIC_BASE_URL,
    logger,
  })
  await collections.create(
    { kind: 'application', slug: 'checkout', name: 'Checkout', owners: ['payments-platform'] },
    alice,
    nextRequest(),
  )
  // The application with the real services, for the routes.
  auth = createAuthService({ database, logger })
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
}, 180_000)

afterEach(async () => {
  for (const worker of [...started]) await worker.stop()
  started.clear()
  // The next test starts with an empty queue: what this one left is ended here.
  await database.pool.query(
    `update jobs set status = 'done', finished_at = now(), locked_at = null, locked_by = null where status in ('pending', 'running')`,
  )
})

afterAll(async () => {
  await database?.close()
  await container?.stop()
  await store?.stop()
}, 60_000)

describe('the queue', () => {
  test('gives a worker the oldest job that is due, counts its attempt, and shows its document as indexing', async () => {
    const first = await createMarkdown(
      'applications/checkout/prd/queue-first.md',
      'Queue first',
      '# One\n\nText.',
    )
    const second = await createMarkdown(
      'applications/checkout/prd/queue-second.md',
      'Queue second',
      '# Two\n\nText.',
    )
    // The second job is not due for a while.
    await database.pool.query(
      `update jobs set run_at = now() + interval '1 hour' where payload->>'document_id' = $1`,
      [second.id],
    )

    const taken = await database.db.transaction(async (tx) => {
      const a = await claimJob(tx, { worker: 'w_one', now: new Date() })
      const b = await claimJob(tx, { worker: 'w_one', now: new Date() })
      return [a, b]
    })
    expect(taken[0]?.payload.document_id).toBe(first.id)
    expect(taken[0]?.status).toBe('running')
    expect(taken[0]?.attempts).toBe(1)
    expect(taken[0]?.lockedBy).toBe('w_one')
    expect(taken[1]).toBeUndefined()
    expect(await stateOf(first.id)).toEqual({ index_status: 'indexing', indexed_revision: null })
    // Nothing was said of the second document.
    expect((await stateOf(second.id)).index_status).toBe('pending')
  })

  test('never gives one job to two workers, however many ask at once', async () => {
    const created = await Promise.all(
      Array.from({ length: 24 }, (_, n) =>
        createMarkdown(
          `applications/checkout/prd/queue-many-${n}.md`,
          `Queue many ${n}`,
          `# ${n}\n\nText.`,
        ),
      ),
    )
    const claims = await Promise.all(
      Array.from({ length: 48 }, (_, n) =>
        database.db.transaction((tx) =>
          claimJob(tx, { worker: n % 2 === 0 ? 'w_even' : 'w_odd', now: new Date() }),
        ),
      ),
    )
    const taken = claims.filter((job) => job !== undefined)
    expect(taken).toHaveLength(24)
    expect(new Set(taken.map((job) => job?.id)).size).toBe(24)
    expect(new Set(taken.map((job) => job?.payload.document_id))).toEqual(
      new Set(created.map((doc) => doc.id)),
    )
    // Each was taken once, by one of the two.
    expect(taken.every((job) => job?.lockedBy === 'w_even' || job?.lockedBy === 'w_odd')).toBe(true)
    for (const job of taken) expect(job?.attempts).toBe(1)
  })

  test('skips a job another connection holds, and takes the one after it without waiting', async () => {
    const held = await createMarkdown(
      'applications/checkout/prd/queue-held.md',
      'Queue held',
      '# Held\n\nText.',
    )
    const next = await createMarkdown(
      'applications/checkout/prd/queue-next.md',
      'Queue next',
      '# Next\n\nText.',
    )
    const other = await database.pool.connect()
    try {
      await other.query('begin')
      await other.query(`select id from jobs where payload->>'document_id' = $1 for update`, [
        held.id,
      ])
      const began = performance.now()
      const taken = await database.db.transaction((tx) =>
        claimJob(tx, { worker: 'w_two', now: new Date() }),
      )
      const waited = performance.now() - began
      expect(taken?.payload.document_id).toBe(next.id)
      // It did not wait for the lock of the other connection, which it holds still.
      expect(waited).toBeLessThan(2_000)
      await other.query('rollback')
    } finally {
      other.release()
    }
    const then = await database.db.transaction((tx) =>
      claimJob(tx, { worker: 'w_two', now: new Date() }),
    )
    expect(then?.payload.document_id).toBe(held.id)
  })

  test('ends a job as its outcome says, and sets the state of its document each time', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/queue-end.md',
      'Queue end',
      '# End\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const held = { id: job?.id ?? '', worker: 'w_three' }
    const taken = await database.db.transaction((tx) =>
      claimJob(tx, { worker: 'w_three', now: new Date() }),
    )
    expect(taken?.id).toBe(job?.id)

    // A failed attempt with others left: the job waits out its backoff, and says why.
    const at = new Date('2026-11-30T12:00:00.000Z')
    const retryAt = new Date(at.getTime() + 5_000)
    expect(
      await database.db.transaction(async (tx) => {
        const mine = await finishJob(
          tx,
          held,
          { kind: 'retry', error: 'the store was away', runAt: retryAt },
          at,
        )
        if (!mine) throw new Error('not held')
      }),
    ).toBeUndefined()
    expect(await findJob(database.db, held.id)).toMatchObject({
      status: 'pending',
      attempts: 1,
      runAt: retryAt,
      lastError: 'the store was away',
      finishedAt: null,
      lockedBy: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })

    // Taken again, and done with its rows: the document is indexed at that revision.
    await database.db.transaction(async (tx) => {
      const again = await claimJob(tx, { worker: 'w_three', now: new Date(at.getTime() + 6_000) })
      if (again === undefined) throw new Error('not taken again')
      const mine = await finishJob(tx, held, { kind: 'done', indexed: true }, at)
      if (!mine) throw new Error('not held')
    })
    expect(await findJob(database.db, held.id)).toMatchObject({
      status: 'done',
      attempts: 2,
      lastError: null,
      finishedAt: at,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })

    // A job that is done is no longer anyone's to end.
    expect(await finishJob(database.db, held, { kind: 'dead', error: 'late' }, at)).toBe(false)
    expect((await findJob(database.db, held.id))?.status).toBe('done')
  })

  test('counts a job dead on its fifth failed attempt, and its document failed', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/queue-dead.md',
      'Queue dead',
      '# Dead\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const held = { id: job?.id ?? '', worker: 'w_four' }
    await database.pool.query(
      `update jobs set status = 'running', attempts = 5, locked_by = 'w_four', locked_at = now() where id = $1`,
      [held.id],
    )
    await database.pool.query(`update documents set index_status = 'indexing' where id = $1`, [
      doc.id,
    ])
    const at = new Date()
    expect(await finishJob(database.db, held, { kind: 'dead', error: 'five times' }, at)).toBe(true)
    expect(await findJob(database.db, held.id)).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'five times',
      finishedAt: at,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'failed', indexed_revision: null })
  })

  test('gives a stopped worker its attempt back', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/queue-release.md',
      'Queue release',
      '# Release\n\nText.',
    )
    const taken = await database.db.transaction((tx) =>
      claimJob(tx, { worker: 'w_five', now: new Date() }),
    )
    const held = { id: taken?.id ?? '', worker: 'w_five' }
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexing', indexed_revision: null })
    expect(await finishJob(database.db, held, { kind: 'released' }, new Date())).toBe(true)
    expect(await findJob(database.db, held.id)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lockedBy: null,
      finishedAt: null,
    })
    expect((await stateOf(doc.id)).index_status).toBe('pending')
  })

  test('gives back the jobs whose worker stopped saying it holds them', async () => {
    const back = await createMarkdown(
      'applications/checkout/prd/queue-stale.md',
      'Queue stale',
      '# Stale\n\nText.',
    )
    const last = await createMarkdown(
      'applications/checkout/prd/queue-stale-last.md',
      'Queue stale last',
      '# Last\n\nText.',
    )
    const [backJob] = await jobsOf(back.id)
    const [lastJob] = await jobsOf(last.id)
    // Two workers took their job and vanished: one on its first attempt, one on its last.
    await database.pool.query(
      `update jobs set status = 'running', attempts = 2, locked_by = 'w_gone', locked_at = now() - interval '2 minutes' where id = $1`,
      [backJob?.id],
    )
    await database.pool.query(
      `update jobs set status = 'running', attempts = 5, locked_by = 'w_gone', locked_at = now() - interval '2 minutes' where id = $1`,
      [lastJob?.id],
    )
    await database.pool.query(
      `update documents set index_status = 'indexing' where id = any($1::uuid[])`,
      [[back.id, last.id]],
    )
    // A job a worker holds and said so a moment ago is left alone.
    const fresh = await createMarkdown(
      'applications/checkout/prd/queue-fresh.md',
      'Queue fresh',
      '# Fresh\n\nText.',
    )
    const [freshJob] = await jobsOf(fresh.id)
    await database.pool.query(
      `update jobs set status = 'running', attempts = 1, locked_by = 'w_here', locked_at = now() where id = $1`,
      [freshJob?.id],
    )

    const now = new Date()
    const given = await releaseStaleJobs(database.db, {
      staleBefore: new Date(now.getTime() - 30_000),
      now,
    })
    expect(given.map((job) => job.payload.document_id).sort()).toEqual([back.id, last.id].sort())

    expect(await findJob(database.db, backJob?.id ?? '')).toMatchObject({
      status: 'pending',
      attempts: 2,
      lockedBy: null,
      runAt: now,
      lastError: 'The worker that held the job stopped before the job ended',
    })
    expect((await stateOf(back.id)).index_status).toBe('pending')
    expect(await findJob(database.db, lastJob?.id ?? '')).toMatchObject({
      status: 'dead',
      attempts: 5,
      finishedAt: now,
      lastError: 'The worker that held the job stopped before the job ended',
    })
    expect((await stateOf(last.id)).index_status).toBe('failed')
    expect(await findJob(database.db, freshJob?.id ?? '')).toMatchObject({
      status: 'running',
      lockedBy: 'w_here',
    })

    // Nothing is given back twice.
    expect(
      await releaseStaleJobs(database.db, { staleBefore: new Date(now.getTime() - 30_000), now }),
    ).toEqual([])
  })

  test('is told by a worker that it still holds its jobs, and tells it which it no longer does', async () => {
    const a = await createMarkdown(
      'applications/checkout/prd/queue-renew-a.md',
      'Queue renew a',
      '# A\n\nText.',
    )
    const b = await createMarkdown(
      'applications/checkout/prd/queue-renew-b.md',
      'Queue renew b',
      '# B\n\nText.',
    )
    const taken = await database.db.transaction(async (tx) => {
      const first = await claimJob(tx, { worker: 'w_six', now: new Date() })
      const second = await claimJob(tx, { worker: 'w_other', now: new Date() })
      return { first, second }
    })
    expect(taken.first?.payload.document_id).toBe(a.id)
    expect(taken.second?.payload.document_id).toBe(b.id)
    const at = new Date('2026-11-30T13:00:00.000Z')
    const renewed = await renewJobs(database.db, {
      worker: 'w_six',
      ids: [taken.first?.id ?? '', taken.second?.id ?? '', '00000000-0000-7000-8000-000000000000'],
      now: at,
    })
    expect(renewed).toHaveLength(1)
    expect(renewed[0]).toBe(taken.first?.id)
    expect((await findJob(database.db, taken.first?.id ?? ''))?.lockedAt).toEqual(at)
    expect((await findJob(database.db, taken.second?.id ?? ''))?.lockedAt).not.toEqual(at)
    expect(await renewJobs(database.db, { worker: 'w_six', ids: [], now: at })).toEqual([])
  })

  test('measures the lag of the queue on the oldest job due, and on nothing else', async () => {
    const now = new Date('2026-11-30T14:00:00.000Z')
    expect(await queueLagSeconds(database.db, now)).toBeUndefined()

    const due = await createMarkdown(
      'applications/checkout/prd/queue-lag.md',
      'Queue lag',
      '# Lag\n\nText.',
    )
    const later = await createMarkdown(
      'applications/checkout/prd/queue-lag-later.md',
      'Queue lag later',
      '# Later\n\nText.',
    )
    await database.pool.query(`update jobs set run_at = $2 where payload->>'document_id' = $1`, [
      due.id,
      new Date(now.getTime() - 75_000),
    ])
    await database.pool.query(`update jobs set run_at = $2 where payload->>'document_id' = $1`, [
      later.id,
      new Date(now.getTime() + 600_000),
    ])
    expect(await queueLagSeconds(database.db, now)).toBe(75)

    // A job a worker holds is not waiting for one.
    await database.db.transaction((tx) => claimJob(tx, { worker: 'w_seven', now: now }))
    expect(await queueLagSeconds(database.db, now)).toBeUndefined()
  })

  test('lists the jobs the newest first, by state and by document, a page at a time', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/queue-list.md',
      'Queue list',
      '# List\n\nText.',
    )
    await documents.replace(
      doc.id,
      {
        content: encode(`${header('Queue list', 'What Queue list is about.')}# List\n\nMore text.`),
      },
      alice,
      nextRequest(),
    )
    await documents.replace(
      doc.id,
      {
        content: encode(
          `${header('Queue list', 'What Queue list is about.')}# List\n\nYet more text.`,
        ),
      },
      alice,
      nextRequest(),
    )
    const jobs = await jobsOf(doc.id)
    expect(jobs).toHaveLength(3)
    // The three by this document, the newest first.
    const whole = await listJobs(database.db, { documentId: doc.id, limit: 50 })
    expect(whole.more).toBe(false)
    expect(whole.jobs.map((job) => job.id)).toEqual([...jobs].reverse().map((job) => job.id))
    expect(whole.jobs.map((job) => job.payload.revision)).toEqual([3, 2, 1])
    // A page of two, then the page after it. A page is what it was asked for: the one job more that tells of the page after is not in it.
    const first = await listJobs(database.db, { documentId: doc.id, limit: 2 })
    expect(first.more).toBe(true)
    expect(first.jobs.map((job) => job.payload.revision)).toEqual([3, 2])
    const second = await listJobs(database.db, {
      documentId: doc.id,
      limit: 2,
      before: first.jobs.at(-1)?.id,
    })
    expect(second.more).toBe(false)
    expect(second.jobs.map((job) => job.payload.revision)).toEqual([1])
    // By state: only what is dead.
    const oldest = jobs[0]
    if (oldest === undefined) throw new Error('no job')
    await database.pool.query(`update jobs set status = 'dead' where id = $1`, [oldest.id])
    // Other tests left dead jobs behind: this one is among them, and alone for its document.
    expect(
      (await listJobs(database.db, { status: 'dead', limit: 50 })).jobs.map((job) => job.id),
    ).toContain(oldest.id)
    expect(
      (await listJobs(database.db, { status: 'dead', documentId: doc.id, limit: 50 })).jobs.map(
        (job) => job.id,
      ),
    ).toEqual([oldest.id])
  })

  test('puts only a dead job back on the queue, and its document among those that wait', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/queue-retry.md',
      'Queue retry',
      '# Retry\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    // A job that waits is not put back.
    expect(await retryDeadJob(database.db, { id, now: new Date() })).toBeUndefined()
    await database.pool.query(
      `update jobs set status = 'dead', attempts = 5, last_error = 'five times', finished_at = now() where id = $1`,
      [id],
    )
    await database.pool.query(`update documents set index_status = 'failed' where id = $1`, [
      doc.id,
    ])
    const at = new Date('2026-11-30T15:00:00.000Z')
    const retried = await retryDeadJob(database.db, { id, now: at })
    expect(retried).toMatchObject({
      status: 'pending',
      attempts: 0,
      runAt: at,
      finishedAt: null,
      lastError: 'five times',
    })
    expect((await stateOf(doc.id)).index_status).toBe('pending')
    expect(await retryDeadJob(database.db, { id, now: at })).toBeUndefined()
    expect(
      await retryDeadJob(database.db, { id: '00000000-0000-7000-8000-000000000000', now: at }),
    ).toBeUndefined()
  })

  test('sets the state of a deleted document as of any other, since nothing holds its job', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/queue-deleted.md',
      'Queue deleted',
      '# Deleted\n\nText.',
    )
    const taken = await database.db.transaction((tx) =>
      claimJob(tx, { worker: 'w_eight', now: new Date() }),
    )
    const held = { id: taken?.id ?? '', worker: 'w_eight' }
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexing', indexed_revision: null })
    await documents.delete(doc.id, alice, nextRequest())
    // The job ends without writing, as the worker ends the job of a deleted document: none holds it any more.
    expect(await finishJob(database.db, held, { kind: 'done', indexed: false }, new Date())).toBe(
      true,
    )
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })

    // A dead job put back: the document waits again, deleted or not.
    await database.pool.query(`update jobs set status = 'dead', attempts = 5 where id = $1`, [
      held.id,
    ])
    await database.pool.query(`update documents set index_status = 'failed' where id = $1`, [
      doc.id,
    ])
    await database.db.transaction(async (tx) => {
      await retryDeadJob(tx, { id: held.id, now: new Date() })
    })
    expect((await stateOf(doc.id)).index_status).toBe('pending')
  })
})

describe('the worker', () => {
  test('indexes a document: the job is done, and the document says which revision the index holds', async () => {
    const target = await createMarkdown(
      'applications/checkout/prd/target.md',
      'Worker target',
      '# Target\n\nText.',
    )
    const referrer = await createMarkdown(
      'applications/checkout/runbooks/worker-referrer.md',
      'Worker referrer',
      '# Referrer\n\nSee the [target](../prd/target.md).\n',
    )
    expect(await stateOf(referrer.id)).toEqual({ index_status: 'pending', indexed_revision: null })
    expect(await rowsOf(referrer.id)).toEqual({ sections: [], links: [], chunks: [] })

    const thread = createDeriveThread()
    const log = recordingLogger()
    try {
      await drain(workerWith(thread, { logger: log.logger }))
    } finally {
      thread.end()
    }

    const [job] = await jobsOf(referrer.id)
    expect(job).toMatchObject({
      status: 'done',
      attempts: 1,
      lockedBy: null,
      lockedAt: null,
      lastError: null,
    })
    expect(job?.finishedAt).toBeDate()
    // The log says of each job what became of it: both documents of the test were indexed.
    expect(
      log
        .said()
        .filter((line) => line.msg === 'job done')
        .map((line) => line.indexed),
    ).toEqual([true, true])
    expect(log.said().some((line) => line.msg === 'job done' && line.job_id === job?.id)).toBe(true)
    expect(await stateOf(referrer.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
    const rows = await rowsOf(referrer.id)
    expect(rows.sections.map((section) => section.headingText)).toEqual(['Referrer'])
    expect(rows.links.map((link) => [link.rawTarget, link.resolvedDocumentId])).toEqual([
      ['../prd/target.md', target.id],
    ])
    expect(rows.chunks.length).toBeGreaterThan(0)
    expect(rows.chunks.every((chunk) => chunk.revision === 1)).toBe(true)
    // The document says so over HTTP too.
    const shown = (await (
      await app.request(`/v1/documents/${referrer.id}`, { headers: asAlice() })
    ).json()) as { document: { index_status: string; indexed_revision: number | null } }
    expect(shown.document).toMatchObject({ index_status: 'indexed', indexed_revision: 1 })
    // Nothing is left to do, and the queue lags on nothing.
    expect(await queueLagSeconds(database.db, new Date())).toBeUndefined()
  })

  test('passes over the jobs of revisions the document has left, without reading a byte', async () => {
    const path = 'applications/checkout/prd/worker-superseded.md'
    const first = await createMarkdown(path, 'Worker superseded', '# One\n\nThe first text.')
    const second = await documents.replace(
      first.id,
      {
        content: encode(
          `${header('Worker superseded', 'What Worker superseded is about.')}# Two\n\nThe second text.`,
        ),
      },
      alice,
      nextRequest(),
    )
    const third = await documents.replace(
      first.id,
      {
        content: encode(
          `${header('Worker superseded', 'What Worker superseded is about.')}# Three\n\nThe third text.`,
        ),
      },
      alice,
      nextRequest(),
    )
    expect(third.document.revision).toBe(3)
    expect(second.document.revision).toBe(2)
    expect(await jobsOf(first.id)).toHaveLength(3)

    const parser = scriptedDerive(realRows)
    await drain(workerWith(parser))
    expect(parser.requests).toHaveLength(1)
    expect(parser.requests[0]?.bytes.byteLength).toBeGreaterThan(0)
    expect((await jobsOf(first.id)).map((job) => job.status)).toEqual(['done', 'done', 'done'])
    expect(await stateOf(first.id)).toEqual({ index_status: 'indexed', indexed_revision: 3 })
    // Only the current version is in the index (FR-I4).
    const rows = await rowsOf(first.id)
    expect(rows.chunks.map((chunk) => chunk.revision)).toEqual([3])
    expect(rows.sections.map((section) => [section.headingText, section.revision])).toEqual([
      ['Three', 3],
    ])
  })

  test('ends the job of a deleted document without writing, and leaves the document as the deletion left it', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-deleted.md',
      'Worker deleted',
      '# Deleted\n\nText.',
    )
    await documents.delete(doc.id, alice, nextRequest())
    const parser = scriptedDerive(realRows)
    await drain(workerWith(parser))
    expect(parser.requests).toEqual([])
    expect(await jobsOf(doc.id)).toEqual([expect.objectContaining({ status: 'done', attempts: 1 })])
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
    // The document is not deleted in what the state says: a restoring brings it back and queues a job of its own.
    expect((await stateOf(doc.id)).index_status).toBe('pending')
  })

  test('ends a job without writing when its document is deleted while its file is parsed', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-deleted-midway.md',
      'Worker deleted midway',
      '# Midway\n\nText.',
    )
    const parser = scriptedDerive(async (request) => {
      await documents.delete(doc.id, alice, nextRequest())
      return realRows(request)
    })
    const log = recordingLogger()
    await drain(workerWith(parser, { logger: log.logger }))
    expect(parser.requests).toHaveLength(1)
    const [job] = await jobsOf(doc.id)
    expect(await jobsOf(doc.id)).toEqual([expect.objectContaining({ status: 'done' })])
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
    // The file gave rows, and the log says that none was written, and why. Before the review it said `indexed: true` of this job.
    expect(log.said().filter((line) => line.msg === 'job done')).toEqual([
      expect.objectContaining({ job_id: job?.id, status: 'done', indexed: false, why: 'deleted' }),
    ])
  })

  test('leaves a document deleted while its job was held saying that it waits, and not that a worker holds it', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-deleted-held.md',
      'Worker deleted held',
      '# Held\n\nText.',
    )
    const parser = scriptedDerive(async (request) => {
      await documents.delete(doc.id, alice, nextRequest())
      return realRows(request)
    })
    const log = recordingLogger()
    await drain(workerWith(parser, { logger: log.logger }))
    const [job] = await jobsOf(doc.id)
    expect(await jobsOf(doc.id)).toEqual([expect.objectContaining({ status: 'done', attempts: 1 })])
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
    expect(log.said().filter((line) => line.msg === 'job done')).toEqual([
      expect.objectContaining({ job_id: job?.id, status: 'done', indexed: false, why: 'deleted' }),
    ])
    // The deletion changed only the time of the deletion, so the state was `indexing` until the job said otherwise.
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })
    // The screen of the deleted documents reads the same over HTTP.
    const listed = await app.request(
      '/v1/documents?path=applications/checkout/prd&include_deleted=true&only_deleted=true',
      { headers: asAlice() },
    )
    const shown = (await listed.json()) as { documents: { id: string; index_status: string }[] }
    expect(shown.documents.filter((document) => document.id === doc.id)).toEqual([
      expect.objectContaining({ id: doc.id, index_status: 'pending' }),
    ])
  })

  test('and one whose worker vanished, deleted before another worker gave its job back', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-deleted-vanished.md',
      'Worker deleted vanished',
      '# Vanished\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    await database.pool.query(
      `update jobs set status = 'running', attempts = 1, locked_by = 'w_vanished', locked_at = now() - interval '1 minute' where id = $1`,
      [job?.id],
    )
    await database.pool.query(`update documents set index_status = 'indexing' where id = $1`, [
      doc.id,
    ])
    await documents.delete(doc.id, alice, nextRequest())
    // The job is given back and taken, and passed as the job of a deleted document is.
    await drain(workerWith(scriptedDerive(realRows), { leaseMs: 300 }))
    expect(await findJob(database.db, job?.id ?? '')).toMatchObject({
      status: 'done',
      attempts: 2,
      lastError: null,
    })
    expect((await stateOf(doc.id)).index_status).toBe('pending')
  })

  test('indexes a document again after a move inside its collection, where a relative link resolves from the new folder', async () => {
    const target = await createMarkdown(
      'applications/checkout/prd/worker-move-target.md',
      'Worker move target',
      '# Target\n\nText.',
    )
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-moved.md',
      'Worker moved',
      '# Moved\n\nSee the [target](./worker-move-target.md).\n',
    )
    const parser = scriptedDerive(realRows)
    await drain(workerWith(parser))
    expect((await rowsOf(doc.id)).links[0]?.resolvedDocumentId).toBe(target.id)
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })

    // Inside the collection: no version, the same revision, and a job for it.
    const moved = await documents.patch(
      doc.id,
      { path: 'applications/checkout/runbooks/worker-moved.md' },
      alice,
      nextRequest(),
    )
    expect(moved.document.revision).toBe(1)
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: 1 })
    await drain(workerWith(parser))
    // From its new folder the relative path leads nowhere.
    expect((await rowsOf(doc.id)).links[0]?.resolvedDocumentId).toBeNull()
    expect((await jobsOf(doc.id)).map((job) => job.status)).toEqual(['done', 'done'])
  })

  test('indexes a PDF by its title and its summary alone', async () => {
    const doc = (
      await documents.create(
        {
          path: 'applications/checkout/prd/worker-deck.pdf',
          content: pdfFile(),
          header: {
            schema_version: 1,
            title: 'The quarterly deck',
            type: 'runbook',
            status: 'draft',
            collection: 'applications/checkout',
            owners: ['payments-platform'],
            summary: 'Slides of the quarter.',
            runbook: {},
          },
        },
        alice,
        nextRequest(),
      )
    ).document
    await drain(workerWith(createDeriveThread()))
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
    const rows = await rowsOf(doc.id)
    expect(rows.sections).toEqual([])
    expect(rows.links).toEqual([])
    expect(rows.chunks).toEqual([expect.objectContaining({ source: 'header', revision: 1 })])
  })

  test('a file that is not in the object store fails its job five times, makes it dead, and is indexed once the file is back', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-missing.md',
      'Worker missing',
      '# Missing\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const stored = await documents.content(doc.id)
    if (stored === undefined) throw new Error('no content')
    const original = new Uint8Array(await new Response(stored.body).arrayBuffer())
    const key = blobKey(sha256Hex(original))
    await blobs.delete(key)
    // The file is not there any more: the checksum is kept by the document and compared on the read.
    expect(await blobs.get(key)).toBeUndefined()

    const parser = scriptedDerive(realRows)
    const worker = workerWith(parser, { backoff: atOnce })
    const running = worker.run()
    await until(
      async () => (await findJob(database.db, id))?.status === 'dead',
      'the job to be dead',
    )
    await stop(worker)
    await running

    expect(await findJob(database.db, id)).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'The file of version 1 is not in the object store',
    })
    expect((await findJob(database.db, id))?.finishedAt).toBeDate()
    expect(await stateOf(doc.id)).toEqual({ index_status: 'failed', indexed_revision: null })
    expect(parser.requests).toEqual([])

    // What an administrator sees, and the way out.
    const dead = (await (
      await app.request(`/v1/jobs?status=dead&document_id=${doc.id}`, { headers: asAlice() })
    ).json()) as {
      jobs: {
        id: string
        status: string
        attempts: number
        max_attempts: number
        last_error: string | null
      }[]
    }
    expect(dead.jobs).toEqual([
      expect.objectContaining({
        id,
        status: 'dead',
        attempts: 5,
        max_attempts: 5,
        document_id: doc.id,
        last_error: 'The file of version 1 is not in the object store',
      }),
    ])
    const retried = await app.request(`/v1/jobs/${id}/retry`, {
      method: 'POST',
      headers: asAlice(),
    })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toMatchObject({
      id,
      status: 'pending',
      attempts: 0,
      finished_at: null,
    })
    expect((await stateOf(doc.id)).index_status).toBe('pending')
    // Who put it back is on record.
    const events = await database.pool.query(
      `select actor, action, detail from audit_events where action = 'job.retried' and detail->'job'->>'id' = $1`,
      [id],
    )
    expect(events.rows).toEqual([
      {
        actor: 'alice',
        action: 'job.retried',
        detail: {
          job: { id, type: 'index', document_id: doc.id, revision: 1 },
          attempts: 5,
          last_error: 'The file of version 1 is not in the object store',
        },
      },
    ])

    // With the file back, the next worker finishes it, and the error is forgotten.
    await blobs.putIfAbsent(key, original)
    await drain(workerWith(parser))
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'done',
      attempts: 1,
      lastError: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  }, 60_000)

  test('a failed attempt with others left waits out its backoff, and its document waits again', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-backoff.md',
      'Worker backoff',
      '# Backoff\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    let calls = 0
    const parser = scriptedDerive(async (request) => {
      calls += 1
      if (calls === 1) return { kind: 'failed', error: 'the parser was away' }
      return realRows(request)
    })
    // The real backoff: 5 s after the first failure, at the least 2.5 s.
    const worker = workerWith(parser)
    const running = worker.run()
    await until(
      async () =>
        (await findJob(database.db, id))?.attempts === 1 &&
        (await stateOf(doc.id)).index_status === 'pending',
      'the first attempt to fail',
    )
    await stop(worker)
    await running

    const waiting = await findJob(database.db, id)
    expect(waiting).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'The file could not be indexed: the parser was away',
      finishedAt: null,
    })
    const inSeconds = ((waiting?.runAt.getTime() ?? 0) - Date.now()) / 1000
    expect(inSeconds).toBeGreaterThan(2)
    expect(inSeconds).toBeLessThanOrEqual(5)
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })
    // It does not wait for a worker yet, so the queue does not lag on it.
    expect(await queueLagSeconds(database.db, new Date())).toBeUndefined()

    // Once its time comes it is taken again, and done at its second attempt. A drain would not wait for it: it is not due yet.
    const again = workerWith(parser)
    const againRunning = again.run()
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'done',
        'the job to be done',
        15_000,
      )
    } finally {
      await stop(again)
      await againRunning
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'done',
      attempts: 2,
      lastError: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  }, 30_000)

  test('a file that passes its time limit is stopped at every attempt and ends dead, with the reason', async () => {
    // 200,000 pairs of brackets: the parser takes more than four minutes on it (D-04), in 400 KB.
    const doc = await fileWith(
      await createMarkdown(
        'applications/checkout/prd/worker-hostile.md',
        'Worker hostile',
        '# Hostile\n\nText.',
      ),
      `${'['.repeat(200_000)}${']'.repeat(200_000)}`,
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const worker = workerWith(createDeriveThread(), {
      backoff: atOnce,
      limits: { timeoutMs: 500, memoryLimitBytes: 2048 * MiB },
    })
    const began = performance.now()
    const running = worker.run()
    await until(
      async () => (await findJob(database.db, id))?.status === 'dead',
      'the job to be dead',
      30_000,
    )
    await stop(worker)
    await running
    // Five attempts of half a second each, and a new thread for each: far less than the minutes the parser would take.
    expect(performance.now() - began).toBeLessThan(15_000)

    expect(await findJob(database.db, id)).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'Indexing the file took longer than 0.5 s and was stopped',
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'failed', indexed_revision: null })
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
  }, 60_000)

  test('a file that passes its memory limit is stopped, and says so', async () => {
    // 100,000 headings in 600 KB: in a new thread the parser grows the memory of the process by 930 to 1,020 MB, and the heap of their thread by about as much.
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-heavy.md',
      'Worker heavy',
      '## h\n\n'.repeat(100_000),
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const worker = workerWith(createDeriveThread(), {
      backoff: atOnce,
      limits: { timeoutMs: 60_000, memoryLimitBytes: 256 * MiB },
    })
    const running = worker.run()
    await until(
      async () => (await findJob(database.db, id))?.status === 'dead',
      'the job to be dead',
      30_000,
      async () => `the job is ${JSON.stringify(await findJob(database.db, id))}`,
    )
    await stop(worker)
    await running
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'Indexing the file took more than 256 MB of memory and was stopped',
    })
  }, 60_000)

  test('a job that runs long keeps its lease, and is not given back while its worker lives', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-lease.md',
      'Worker lease',
      '# Lease\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    // A lease of 400 ms, said every 133 ms, for a parse of 900 ms.
    const slow = scriptedDerive((request) => after(request, 900))
    const holder = workerWith(slow, { leaseMs: 400 })
    const held = holder.run()
    await until(
      async () => (await findJob(database.db, id))?.status === 'running',
      'the job to be taken',
    )
    // Another worker looks for work meanwhile, and finds the job held.
    const other = workerWith(scriptedDerive(realRows), { leaseMs: 400 })
    const looking = other.run()
    await until(
      async () => (await findJob(database.db, id))?.status === 'done',
      'the job to be done',
    )
    await stop(holder)
    await stop(other)
    await held
    await looking
    expect(await findJob(database.db, id)).toMatchObject({ status: 'done', attempts: 1 })
  })

  test('a worker that stops gives its job back with its attempt unspent', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-stop.md',
      'Worker stop',
      '# Stop\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const parser = scriptedDerive(never)
    const worker = workerWith(parser)
    const running = worker.run()
    await until(async () => parser.requests.length === 1, 'the job to be taken')
    await stop(worker)
    await running
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lockedBy: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })

    // The next worker takes it as a job nobody touched.
    const next = scriptedDerive(realRows)
    await drain(workerWith(next))
    expect(await findJob(database.db, id)).toMatchObject({ status: 'done', attempts: 1 })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  })

  test('two workers at once share the queue, and take no job twice', async () => {
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        createMarkdown(
          `applications/checkout/prd/worker-shared-${n}.md`,
          `Worker shared ${n}`,
          `# ${n}\n\nSome text about reconciliation ${n}.\n`,
        ),
      ),
    )
    const one = createDeriveThread()
    const two = createDeriveThread()
    const first = workerWith(one)
    const second = workerWith(two)
    const running = Promise.all([first.run(), second.run()])
    try {
      await until(
        async () =>
          (await Promise.all(created.map((doc) => jobsOf(doc.id)))).every((jobs) =>
            jobs.every((job) => job.status === 'done'),
          ),
        'every job to be done',
        30_000,
      )
    } finally {
      await stop(first)
      await stop(second)
      await running
      one.end()
      two.end()
    }
    const jobs = (await Promise.all(created.map((doc) => jobsOf(doc.id)))).flat()
    expect(jobs).toHaveLength(12)
    expect(jobs.every((job) => job.attempts === 1 && job.status === 'done')).toBe(true)
    for (const doc of created)
      expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  }, 60_000)

  test('a worker that vanishes on its last attempt leaves a dead job', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-vanished.md',
      'Worker vanished',
      '# Vanished\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    await database.pool.query(
      `update jobs set status = 'running', attempts = 5, locked_by = 'w_vanished', locked_at = now() - interval '1 minute' where id = $1`,
      [job?.id],
    )
    await database.pool.query(`update documents set index_status = 'indexing' where id = $1`, [
      doc.id,
    ])
    await drain(workerWith(scriptedDerive(realRows), { leaseMs: 100 }))
    expect(await findJob(database.db, job?.id ?? '')).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'The worker that held the job stopped before the job ended',
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'failed', indexed_revision: null })
  })

  test('a worker killed mid-job: another gives the job back and indexes it', async () => {
    // A document that takes a while to read: 1.8 MB of prose under sixty headings, under the limit of 2 MiB.
    const sentence =
      'The checkout waits for the ledger when a payment is captured, and a slow ledger slows every capture. '
    const body = Array.from(
      { length: 60 },
      (_, n) => `## Part ${n}\n\n${sentence.repeat(295)}\n`,
    ).join('\n')
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-killed.md',
      'Worker killed',
      body,
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    expect(await findJob(database.db, id)).toMatchObject({ status: 'pending', attempts: 0 })

    // A worker in a process of its own, as it runs in a container.
    const child = Bun.spawn([process.execPath, 'src/main.ts'], {
      cwd: REPOSITORY,
      env: {
        NODE_ENV: 'test',
        ROLE: 'worker',
        DATABASE_URL: container.getConnectionUri(),
        S3_ENDPOINT: store.endpoint,
        S3_REGION: LOCAL_S3_REGION,
        S3_BUCKET: BUCKET,
        S3_ACCESS_KEY_ID: LOCAL_S3_CREDENTIALS.accessKeyId,
        S3_SECRET_ACCESS_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
        LOG_LEVEL: 'silent',
      },
      stdout: 'ignore',
      stderr: 'inherit',
    })
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'running',
        'the worker to take the job',
        30_000,
      )
      // Killed at once, while it holds the job: it never says the job ended.
      child.kill('SIGKILL')
      await child.exited
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'running',
      attempts: 1,
      lockedBy: expect.stringMatching(/^w_/),
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexing', indexed_revision: null })

    // The next worker gives the job back once the lease has passed, and indexes the document.
    const thread = createDeriveThread()
    const next = workerWith(thread, { leaseMs: 1_500 })
    const running = next.run()
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'done',
        'the job to be done',
        30_000,
      )
    } finally {
      await stop(next)
      await running
      thread.end()
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'done',
      attempts: 2,
      lockedBy: null,
      lastError: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
    expect((await rowsOf(doc.id)).sections).toHaveLength(60)
  }, 90_000)
})

/** An object store that cannot be reached: a port nothing listens on. */
function unreachableStore(): S3BlobStore {
  return new S3BlobStore({
    client: createS3Client({
      endpoint: 'http://127.0.0.1:1',
      region: LOCAL_S3_REGION,
      accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
      secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
      forcePathStyle: true,
      checksumMode: 'WHEN_SUPPORTED',
    }),
    bucket: BUCKET,
    region: LOCAL_S3_REGION,
    logger,
  })
}

/**
 * An object store that takes the connection and then says nothing: what a
 * store looks like behind a proxy that keeps the connection open, or on the
 * far side of a network cut that left the socket half open. `answer` may
 * write the head of an answer first, and then fall silent.
 */
async function silentStore(answer: (socket: Socket) => void = () => {}): Promise<{
  store: S3BlobStore
  close(): Promise<void>
}> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    // A socket that is ended from here reports it as an error, which is nobody's to read.
    socket.on('error', () => {})
    answer(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return {
    store: new S3BlobStore({
      client: createS3Client({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: LOCAL_S3_REGION,
        accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
        secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        forcePathStyle: true,
        checksumMode: 'WHEN_SUPPORTED',
      }),
      bucket: BUCKET,
      region: LOCAL_S3_REGION,
      logger,
    }),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * A proxy in front of the database that can fall silent: the sockets stay
 * open and nothing is forwarded any more, which is what a database behind a
 * network cut, or on the far side of a mapping a NAT dropped, looks like to a
 * client. `close()` ends the sockets, so that what waits on them fails.
 */
async function silentDatabase(): Promise<{
  url: string
  cut(): void
  close(): Promise<void>
}> {
  const target = new URL(container.getConnectionUri())
  const sockets = new Set<Socket>()
  let silent = false
  const server = createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    // A socket that is ended from here reports it as an error, which is nobody's to read.
    client.on('error', () => {})
    const upstream = connect({ port: Number(target.port), host: target.hostname })
    sockets.add(upstream)
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => {})
    upstream.on('connect', () => {
      // Past the cut, a new connection is closed at once rather than left waiting.
      if (silent) {
        client.destroy()
        upstream.destroy()
        return
      }
      client.pipe(upstream)
      upstream.pipe(client)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return {
    url: `postgres://${target.username}:${target.password}@127.0.0.1:${address.port}/${target.pathname.slice(1)}`,
    cut() {
      silent = true
      // Nothing is forwarded from here on, and nothing is closed: what was said is never answered.
      for (const socket of sockets) socket.unpipe()
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** `promise` as it settles, unless it does not within `ms`. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`not settled within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

/** Runs a worker until the job is dead, and stops it. */
async function untilDead(worker: Worker, id: string): Promise<void> {
  const running = worker.run()
  try {
    await until(
      async () => (await findJob(database.db, id))?.status === 'dead',
      'the job to be dead',
      30_000,
      async () => `the job is ${JSON.stringify(await findJob(database.db, id))}`,
    )
  } finally {
    await stop(worker)
    await running
  }
}

describe('what fails a job, and what the worker does when it cannot reach a store', () => {
  test('a version that is not in the store', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-no-version.md',
      'Worker no version',
      '# No version\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    await database.pool.query(`delete from document_versions where document_id = $1`, [doc.id])
    const parser = scriptedDerive(realRows)
    await untilDead(workerWith(parser, { backoff: atOnce }), job?.id ?? '')
    expect(await findJob(database.db, job?.id ?? '')).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'Version 1 of the document is not in the store',
    })
    expect(parser.requests).toEqual([])
    expect((await stateOf(doc.id)).index_status).toBe('failed')
  })

  test('a path that names no kind of file the indexer knows', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-unknown.md',
      'Worker unknown',
      '# Unknown\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    await database.pool.query(
      `update documents set path = 'applications/checkout/prd/worker-unknown.zzz' where id = $1`,
      [doc.id],
    )
    const parser = scriptedDerive(realRows)
    await untilDead(workerWith(parser, { backoff: atOnce }), job?.id ?? '')
    expect(await findJob(database.db, job?.id ?? '')).toMatchObject({
      status: 'dead',
      lastError:
        'The path of the document names no kind of file the indexer knows: applications/checkout/prd/worker-unknown.zzz',
    })
    expect(parser.requests).toEqual([])
  })

  test('a file that is not the one its version was written from', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-other-file.md',
      'Worker other file',
      '# Other\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const stored = await documents.content(doc.id)
    if (stored === undefined) throw new Error('no content')
    const original = new Uint8Array(await new Response(stored.body).arrayBuffer())
    const key = blobKey(sha256Hex(original))
    // Something else under the checksum of the version: a store that lost the file and got another in its place.
    await blobs.delete(key)
    await blobs.putIfAbsent(key, encode('something else altogether'))
    const parser = scriptedDerive(realRows)
    await untilDead(workerWith(parser, { backoff: atOnce }), job?.id ?? '')
    expect(await findJob(database.db, job?.id ?? '')).toMatchObject({
      status: 'dead',
      lastError: 'The file of version 1 does not match its checksum',
    })
    expect(parser.requests).toEqual([])
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
  })

  test('an object store that cannot be reached', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-store-away.md',
      'Worker store away',
      '# Away\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const parser = scriptedDerive(realRows)
    await untilDead(
      workerWith(parser, { backoff: atOnce, blobs: unreachableStore() }),
      job?.id ?? '',
    )
    expect(await findJob(database.db, job?.id ?? '')).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: expect.stringMatching(
        /^The file of version 1 could not be read from the object store: .*ECONNREFUSED/,
      ),
    })
    expect(parser.requests).toEqual([])
    expect((await stateOf(doc.id)).index_status).toBe('failed')
  }, 60_000)

  test('an object store that takes the connection and never answers: the read is ended at the time limit, and the job fails as any other', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-store-silent.md',
      'Worker store silent',
      '# Silent\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const silent = await silentStore()
    const parser = scriptedDerive(realRows)
    const log = recordingLogger()
    try {
      // The lease of the worker is said all the while, so no other worker would give the job back: without the bound the read would wait for as long as the store stays silent.
      await untilDead(
        workerWith(parser, {
          backoff: atOnce,
          blobs: silent.store,
          limits: { timeoutMs: 500, memoryLimitBytes: 2048 * MiB },
          logger: log.logger,
        }),
        id,
      )
    } finally {
      await silent.close()
    }
    // Each line says the job in the state it was left in, and not as it was taken: four attempts to be tried again, then the last.
    expect(
      log
        .said()
        .filter((line) => /job (failed|dead)/.test(line.msg as string))
        .map((line) => [line.msg, line.status]),
    ).toEqual([
      ['job failed; it is tried again', 'pending'],
      ['job failed; it is tried again', 'pending'],
      ['job failed; it is tried again', 'pending'],
      ['job failed; it is tried again', 'pending'],
      ['job dead: its last attempt failed', 'dead'],
    ])
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'The file of version 1 was not read from the object store within 0.5 s',
    })
    expect(parser.requests).toEqual([])
    expect((await stateOf(doc.id)).index_status).toBe('failed')
  }, 60_000)

  test('an object store that answers the head of the file and then falls silent: the same', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-store-truncated.md',
      'Worker store truncated',
      '# Truncated\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    // The head of an answer that promises a file of a megabyte, and then the first bytes of it.
    const silent = await silentStore((socket) =>
      socket.write(
        'HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\nETag: "silent"\r\nContent-Type: text/markdown\r\n\r\n# The beginning\n',
      ),
    )
    const parser = scriptedDerive(realRows)
    try {
      await untilDead(
        workerWith(parser, {
          backoff: atOnce,
          blobs: silent.store,
          limits: { timeoutMs: 500, memoryLimitBytes: 2048 * MiB },
        }),
        id,
      )
    } finally {
      await silent.close()
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'dead',
      attempts: 5,
      lastError: 'The file of version 1 was not read from the object store within 0.5 s',
    })
    expect(parser.requests).toEqual([])
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
  }, 60_000)

  test('a worker that stops while the read waits for the store gives its job back at once', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-store-stop.md',
      'Worker store stop',
      '# Stop\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const silent = await silentStore()
    const worker = workerWith(scriptedDerive(realRows), { blobs: silent.store })
    const running = worker.run()
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'running',
        'the job to be taken',
      )
      // Far within the time limit of the job, which the limits of the test set at a minute: the read is ended, and not waited for.
      await within(5_000, worker.stop())
    } finally {
      // Let the read fail for a worker that did not stop, so that the test ends.
      await silent.close()
      await running
      started.delete(worker)
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lockedBy: null,
      lastError: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })
  }, 30_000)

  test('a file that is not UTF-8 is indexed by its title and its summary alone', async () => {
    const doc = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/worker-not-utf8.txt',
          content: encode('readable text'),
          header: {
            schema_version: 1,
            title: 'Worker not UTF-8',
            type: 'runbook',
            status: 'draft',
            collection: 'applications/checkout',
            owners: ['payments-platform'],
            summary: 'A text file whose bytes are not all UTF-8.',
            runbook: {},
          },
        },
        alice,
        nextRequest(),
      )
    ).document
    await fileWith(
      doc,
      new Uint8Array([0x66, 0x6f, 0x6f, 0xff, 0xfe, 0x00, 0x81, 0x62, 0x61, 0x72]),
    )
    await drain(workerWith(createDeriveThread()))
    expect(await jobsOf(doc.id)).toEqual([expect.objectContaining({ status: 'done', attempts: 1 })])
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
    expect((await rowsOf(doc.id)).chunks).toEqual([
      expect.objectContaining({ source: 'header', revision: 1 }),
    ])
  })

  test('a document written while its file is parsed: the job is done without writing, and the new version is indexed', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-written-midway.md',
      'Worker written midway',
      '# First\n\nThe first text.',
    )
    let calls = 0
    const parser = scriptedDerive(async (request) => {
      calls += 1
      if (calls === 1) {
        await documents.replace(
          doc.id,
          {
            content: encode(
              `${header('Worker written midway', 'What Worker written midway is about.')}# Second\n\nThe second text.`,
            ),
          },
          alice,
          nextRequest(),
        )
      }
      return realRows(request)
    })
    const log = recordingLogger()
    await drain(workerWith(parser, { logger: log.logger }))
    expect(calls).toBe(2)
    const jobs = await jobsOf(doc.id)
    expect(jobs.map((job) => [job.status, job.attempts])).toEqual([
      ['done', 1],
      ['done', 1],
    ])
    expect(log.said().filter((line) => line.msg === 'job done')).toEqual([
      expect.objectContaining({
        job_id: jobs[0]?.id,
        status: 'done',
        indexed: false,
        why: 'superseded',
      }),
      expect.objectContaining({ job_id: jobs[1]?.id, status: 'done', indexed: true }),
    ])
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 2 })
    // Nothing of the first version stands.
    expect((await rowsOf(doc.id)).chunks.map((chunk) => chunk.revision)).toEqual([2])
    expect((await rowsOf(doc.id)).sections.map((section) => section.headingText)).toEqual([
      'Second',
    ])
  })

  test('a job the worker no longer holds is given up without a word written', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-lost.md',
      'Worker lost',
      '# Lost\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    // A parse that ends only when the worker stops it.
    let stopped = false
    let stopParse: (() => void) | undefined
    const parser: ScriptedDerive = {
      requests: [],
      derive: async (request) => {
        parser.requests.push(request)
        return await new Promise<DeriveOutcome>((resolve) => {
          stopParse = () => {
            stopped = true
            resolve({ kind: 'stopped' })
          }
        })
      },
      abort: () => stopParse?.(),
      end: () => stopParse?.(),
    }
    // A lease of 900 ms, said every 300 ms, for a job that never ends by itself.
    const worker = workerWith(parser, { leaseMs: 900 })
    const running = worker.run()
    try {
      await until(async () => parser.requests.length === 1, 'the job to be taken')
      // Another worker gave the job back and took it meanwhile, as far as the queue is concerned.
      await database.pool.query(
        `update jobs set locked_by = 'w_other', locked_at = now() where id = $1`,
        [id],
      )
      await until(async () => stopped, 'the worker to stop its parse')
      // Give the worker the time to try to end the job.
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await findJob(database.db, id)).toMatchObject({
        status: 'running',
        lockedBy: 'w_other',
        attempts: 1,
      })
      expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
    } finally {
      await stop(worker)
      await running
    }
  })

  test('and a job the worker no longer holds when its attempt failed: the failure is written nowhere either', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-lost-failed.md',
      'Worker lost failed',
      '# Lost\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const parser = scriptedDerive(async () => {
      // Another worker holds the job by the time the parser fails it, as far as the queue is concerned.
      await database.pool.query(
        `update jobs set locked_by = 'w_other', locked_at = now() where id = $1`,
        [id],
      )
      return { kind: 'failed' as const, error: 'the parser was away' }
    })
    const log = recordingLogger()
    const worker = workerWith(parser, { logger: log.logger })
    const running = worker.run()
    try {
      await until(async () => parser.requests.length === 1, 'the job to be taken')
      // Give the worker the time to try to end the job.
      await new Promise((resolve) => setTimeout(resolve, 200))
    } finally {
      await stop(worker)
      await running
    }
    // Not the failure, not the backoff, not the error: the job is another's, as it was.
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'running',
      lockedBy: 'w_other',
      attempts: 1,
      lastError: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexing', indexed_revision: null })
    expect(log.said().filter((line) => /job (failed|dead)/.test(line.msg as string))).toEqual([])
    expect(
      log.said().filter((line) => /given to another worker/.test(line.msg as string)),
    ).toHaveLength(1)
  })

  test('a worker whose store goes away while it holds a job goes on looking, and stops cleanly', async () => {
    // A connection pool of its own, so that only this worker loses the store. The test ends it itself; a run that fails before then leaves it to the end of the process.
    const own = createDatabase(container.getConnectionUri(), logger)
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-store-midway.md',
      'Worker store midway',
      '# Midway\n\nText.',
    )
    const parser = scriptedDerive((request) => after(request, 800))
    const worker = createWorker({
      database: own,
      blobs,
      derive: parser,
      logger,
      limits: GENEROUS,
      pollMs: 20,
      leaseMs: 300,
    })
    started.add(worker)
    const running = worker.run()
    await until(async () => parser.requests.length === 1, 'the job to be taken')
    await own.pool.end()
    await stop(worker)
    await running
    // The job is still held, as the worker that could not say it ended: it waits for its lease.
    expect((await jobsOf(doc.id))[0]).toMatchObject({ status: 'running', attempts: 1 })
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
  })

  test('a store that refuses to write the rows fails the attempt, and the job says what the store said', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-rows-refused.md',
      'Worker rows refused',
      '# Refused\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const parser = scriptedDerive(realRows)
    const log = recordingLogger()
    // The table of the chunks under another name: the store refuses the rows of the revision, as it refuses a value it cannot keep.
    await database.pool.query(`alter table document_chunks rename to document_chunks_away`)
    const worker = workerWith(parser, { logger: log.logger })
    const running = worker.run()
    try {
      await until(
        async () =>
          (await findJob(database.db, id))?.attempts === 1 &&
          (await stateOf(doc.id)).index_status === 'pending',
        'the first attempt to fail',
      )
    } finally {
      await database.pool.query(`alter table document_chunks_away rename to document_chunks`)
    }
    // The attempt failed as any other: the job waits out its backoff with the reason of the store, and the document waits again. Before the second review the job stayed held for its lease, and was then given back by its own worker as one whose worker had stopped, with no backoff and that in its place.
    const waiting = await findJob(database.db, id)
    expect(waiting).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError:
        'The rows of revision 1 could not be written: error: relation "document_chunks" does not exist',
    })
    expect((waiting?.runAt.getTime() ?? 0) - Date.now()).toBeGreaterThan(2_000)
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })
    expect(await rowsOf(doc.id)).toEqual({ sections: [], links: [], chunks: [] })
    expect(
      log
        .said()
        .filter((line) => /job (failed|dead)/.test(line.msg as string))
        .map((line) => [line.msg, line.status, line.error]),
    ).toEqual([
      [
        'job failed; it is tried again',
        'pending',
        'The rows of revision 1 could not be written: error: relation "document_chunks" does not exist',
      ],
    ])
    // No line says that a worker stopped, since none did.
    expect(
      log
        .said()
        .filter((line) => /worker stopped|could not look for a job/.test(line.msg as string)),
    ).toEqual([])

    // With the table back, the next attempt writes the rows, and the error is forgotten.
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'done',
        'the job to be done',
        15_000,
      )
    } finally {
      await stop(worker)
      await running
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'done',
      attempts: 2,
      lastError: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  }, 30_000)

  test('a store that refuses a read of the version fails the attempt the same way', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-read-refused.md',
      'Worker read refused',
      '# Refused\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const parser = scriptedDerive(realRows)
    const log = recordingLogger()
    await database.pool.query(`alter table document_versions rename to document_versions_away`)
    const worker = workerWith(parser, { logger: log.logger })
    const running = worker.run()
    try {
      await until(
        async () =>
          (await findJob(database.db, id))?.attempts === 1 &&
          (await stateOf(doc.id)).index_status === 'pending',
        'the first attempt to fail',
      )
    } finally {
      await database.pool.query(`alter table document_versions_away rename to document_versions`)
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError:
        'Version 1 of the document could not be read from the store: error: relation "document_versions" does not exist',
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })
    // Nothing was read of the file: the job failed before a byte.
    expect(parser.requests).toEqual([])
    expect(
      log.said().filter((line) => /could not look for a job/.test(line.msg as string)),
    ).toEqual([])
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'done',
        'the job to be done',
        15_000,
      )
    } finally {
      await stop(worker)
      await running
    }
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'done',
      attempts: 2,
      lastError: null,
    })
  }, 30_000)

  test('a store that stays silent: the worker cannot end what it asked, and stop() answers within its grace and says so', async () => {
    const proxy = await silentDatabase()
    // A connection pool of its own, behind the proxy, so that only this worker meets the silent store.
    const own = createDatabase(proxy.url, logger)
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-db-silent.md',
      'Worker database silent',
      '# Silent\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    // A parse that ends only when the worker stops it.
    const parser = scriptedDerive(never)
    const log = recordingLogger()
    const worker = createWorker({
      database: own,
      blobs,
      derive: parser,
      logger: log.logger,
      limits: GENEROUS,
      pollMs: 20,
      stopGraceMs: 500,
    })
    started.add(worker)
    const running = worker.run()
    try {
      await until(async () => parser.requests.length === 1, 'the job to be taken')
      proxy.cut()
      // The parse is ended at once, and the worker asks the store to take the job back; the store never answers. Before the second review stop() did not answer either, for as long as the socket stayed open, which is minutes.
      const began = performance.now()
      expect(await within(3_000, worker.stop())).toBe(false)
      expect(performance.now() - began).toBeGreaterThanOrEqual(500)
      expect(
        log.said().filter((line) => /could not stop within its grace/.test(line.msg as string)),
      ).toHaveLength(1)
      // The job is as a worker that died leaves it: held, its attempt spent, until its lease passes and another worker gives it back.
      expect(await findJob(database.db, id)).toMatchObject({
        status: 'running',
        attempts: 1,
        lastError: null,
      })
      expect(await stateOf(doc.id)).toEqual({ index_status: 'indexing', indexed_revision: null })
    } finally {
      // Let what waits for the store fail, so that the loop ends, and the test with it.
      await proxy.close()
      await running
      // The pool is not closed here: its client that was told `begin` when the store fell silent is never given back (architecture.md, 13.2), and `close()` would wait for it for good.
      started.delete(worker)
    }
  }, 30_000)

  test('the entry stops on SIGTERM although the store stays silent', async () => {
    const proxy = await silentDatabase()
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-db-silent-entry.md',
      'Worker database silent entry',
      '# Silent\n\nText.',
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    const child = Bun.spawn([process.execPath, 'src/main.ts'], {
      cwd: REPOSITORY,
      env: {
        NODE_ENV: 'test',
        ROLE: 'worker',
        DATABASE_URL: proxy.url,
        S3_ENDPOINT: store.endpoint,
        S3_REGION: LOCAL_S3_REGION,
        S3_BUCKET: BUCKET,
        S3_ACCESS_KEY_ID: LOCAL_S3_CREDENTIALS.accessKeyId,
        S3_SECRET_ACCESS_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
        LOG_LEVEL: 'silent',
      },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'running',
        'the worker to take the job',
        30_000,
      )
      proxy.cut()
      // What the stop of a container sends.
      child.kill('SIGTERM')
      // The entry waits eight seconds for a run that cannot stop, within the ten Docker gives a container before it kills it. Before the second review it waited for the socket, and was killed.
      expect(await within(15_000, child.exited)).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
      await proxy.close()
    }
  }, 60_000)

  test('a run that empties the queue once ends with the fault when the store cannot be reached', async () => {
    const nowhere = createDatabase('postgres://blueprint:blueprint@127.0.0.1:1/blueprint', logger)
    try {
      const worker = createWorker({
        database: nowhere,
        blobs,
        derive: scriptedDerive(realRows),
        logger,
        limits: GENEROUS,
      })
      await expect(worker.run({ untilEmpty: true })).rejects.toThrow(/ECONNREFUSED/)
    } finally {
      await nowhere.close()
    }
  })

  test('a worker runs once, and a run that empties the queue once answers with what it did', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-once.md',
      'Worker once',
      '# Once\n\nText.',
    )
    const parser = scriptedDerive(realRows)
    const worker = workerWith(parser)
    const running = worker.run({ untilEmpty: true })
    await expect(worker.run()).rejects.toThrow('The worker runs already')
    expect(await running).toEqual({ attempts: 1, done: 1, waiting: 0, dead: 0, givenBack: 0 })
    started.delete(worker)
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  })
})

describe('the jobs as administrators see them, and readiness', () => {
  test('the three routes need the admin scope of a service client', async () => {
    const reader = await auth.createClient(
      { name: 'jobs-reader', scopes: ['docs:read', 'docs:write'] },
      alice,
      nextRequest(),
    )
    const boss = await auth.createClient(
      { name: 'jobs-boss', scopes: ['admin'] },
      alice,
      nextRequest(),
    )
    const as = (token: string) => ({ Authorization: `Bearer ${token}` })
    for (const [method, path] of [
      ['GET', '/v1/jobs'],
      ['GET', '/v1/jobs/00000000-0000-7000-8000-000000000000'],
      ['POST', '/v1/jobs/00000000-0000-7000-8000-000000000000/retry'],
    ] as const) {
      const refused = await app.request(path, { method, headers: as(reader.token) })
      expect(refused.status, `${method} ${path}`).toBe(403)
      const allowed = await app.request(path, { method, headers: as(boss.token) })
      expect(allowed.status, `${method} ${path}`).not.toBe(403)
      expect((await app.request(path, { method })).status).toBe(401)
    }
  })

  test('lists a page a time behind its cursor, and reads one job', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/jobs-over-http.md',
      'Jobs over HTTP',
      '# HTTP\n\nText.',
    )
    const jobs = await jobsOf(doc.id)
    const listed = (await (
      await app.request(`/v1/jobs?document_id=${doc.id}`, { headers: asAlice() })
    ).json()) as {
      jobs: {
        id: string
        document_id: string
        revision: number
        type: string
        max_attempts: number
      }[]
      next_cursor: string | null
    }
    expect(listed.jobs).toEqual([
      expect.objectContaining({
        id: jobs[0]?.id,
        document_id: doc.id,
        revision: 1,
        type: 'index',
        max_attempts: 5,
      }),
    ])
    expect(listed.next_cursor).toBeNull()
    const read = await app.request(`/v1/jobs/${doc.id}`, { headers: asAlice() })
    expect(read.status).toBe(404)
    const one = await app.request(`/v1/jobs/${jobs[0]?.id}`, { headers: asAlice() })
    expect(one.status).toBe(200)
    expect(Object.keys((await one.json()) as object).sort()).toEqual([
      'attempts',
      'created_at',
      'document_id',
      'finished_at',
      'id',
      'last_error',
      'locked_at',
      'locked_by',
      'max_attempts',
      'revision',
      'run_at',
      'status',
      'type',
    ])
    const retried = await app.request(`/v1/jobs/${jobs[0]?.id}/retry`, {
      method: 'POST',
      headers: asAlice(),
    })
    expect(retried.status).toBe(409)
  })

  test('is not ready while a job has waited for a worker longer than allowed', async () => {
    const doc = await createMarkdown(
      'applications/checkout/prd/readiness-queue.md',
      'Readiness queue',
      '# Queue\n\nText.',
    )
    await database.pool.query(
      `update jobs set run_at = now() - interval '90 seconds' where payload->>'document_id' = $1`,
      [doc.id],
    )
    const readiness = createReadiness({
      database,
      objectStore: blobs,
      queue: {
        waitingSeconds: async () => queueLagSeconds(database.db, new Date()),
        maxLagSeconds: 60,
      },
      requireVersioning: false,
      logger,
    })
    const lagging = createApp({
      role: 'all',
      logger,
      readiness,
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
    const notReady = await lagging.request('/readyz')
    expect(notReady.status).toBe(503)
    const report = (await notReady.json()) as {
      status: string
      checks: { name: string; ok: boolean; detail?: string; waiting_seconds?: number }[]
    }
    expect(report.status).toBe('unavailable')
    const queue = report.checks.find((check) => check.name === 'queue')
    expect(queue?.ok).toBe(false)
    expect(queue?.waiting_seconds).toBeGreaterThanOrEqual(89)
    expect(queue?.detail).toMatch(
      /^The oldest job waiting for a worker has waited \d+ s, more than the 60 s allowed\.$/,
    )
    expect(report.checks.map((check) => check.name)).toEqual(['database', 'object store', 'queue'])

    await drain(workerWith(scriptedDerive(realRows)))
    const ready = await lagging.request('/readyz')
    expect(ready.status).toBe(200)
    expect(((await ready.json()) as { checks: { name: string; ok: boolean }[] }).checks).toEqual([
      expect.objectContaining({ name: 'database', ok: true }),
      expect.objectContaining({ name: 'object store', ok: true }),
      expect.objectContaining({ name: 'queue', ok: true }),
    ])
  })
})

describe('the script that empties the queue once', () => {
  test('stopped from the outside while it holds a job, it gives the job back with its attempt unspent', async () => {
    // A file the parser does not finish in the time limit of the script: the job is in hand for as long as the script runs.
    const doc = await fileWith(
      await createMarkdown(
        'applications/checkout/prd/worker-script.md',
        'Worker script',
        '# Script\n\nText.',
      ),
      `${'['.repeat(200_000)}${']'.repeat(200_000)}`,
    )
    const [job] = await jobsOf(doc.id)
    const id = job?.id ?? ''
    // The script, as a shell or a one-off container runs it.
    const child = Bun.spawn([process.execPath, 'scripts/worker.ts'], {
      cwd: REPOSITORY,
      env: {
        NODE_ENV: 'test',
        DATABASE_URL: container.getConnectionUri(),
        S3_ENDPOINT: store.endpoint,
        S3_REGION: LOCAL_S3_REGION,
        S3_BUCKET: BUCKET,
        S3_ACCESS_KEY_ID: LOCAL_S3_CREDENTIALS.accessKeyId,
        S3_SECRET_ACCESS_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'running',
        'the script to take the job',
        30_000,
      )
      // What the stop of a container sends, and what Ctrl-C does.
      child.kill('SIGTERM')
      expect(await child.exited).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    const out = await new Response(child.stdout).text()
    expect(out.trim()).toBe('1 job: 1 given back.')
    // Without a handler of the signal the process would have ended where it stood: the job held until its lease passed, and its attempt spent.
    expect(await findJob(database.db, id)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lockedBy: null,
    })
    expect(await stateOf(doc.id)).toEqual({ index_status: 'pending', indexed_revision: null })
  }, 60_000)

  /**
   * The script as a shell runs it, against `databaseUrl`, with what a test
   * preloads into it (a path in the repository: Bun looks a preload up by its
   * absolute path, not from the working directory).
   */
  function runScript(databaseUrl: string, preload = '') {
    return Bun.spawn(
      preload === ''
        ? [process.execPath, 'scripts/worker.ts']
        : [process.execPath, '--preload', join(REPOSITORY, preload), 'scripts/worker.ts'],
      {
        cwd: REPOSITORY,
        env: {
          NODE_ENV: 'test',
          DATABASE_URL: databaseUrl,
          S3_ENDPOINT: store.endpoint,
          S3_REGION: LOCAL_S3_REGION,
          S3_BUCKET: BUCKET,
          S3_ACCESS_KEY_ID: LOCAL_S3_CREDENTIALS.accessKeyId,
          S3_SECRET_ACCESS_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
  }

  test('a run that ends says what became of the jobs, and nothing else', async () => {
    // Before R1.D3 every run said on stderr that its pool did not close: a
    // pool that closed was read as one that did not, since both settle with
    // nothing. The line of the jobs was right, and the warning was false.
    const doc = await createMarkdown(
      'applications/checkout/prd/worker-script-run.md',
      'Worker script run',
      '# Script\n\nText.',
    )
    const child = runScript(container.getConnectionUri())
    try {
      expect(await within(60_000, child.exited)).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    expect(await new Response(child.stdout).text()).toBe('1 job: 1 done.\n')
    expect(await new Response(child.stderr).text()).toBe('')
    expect(await stateOf(doc.id)).toEqual({ index_status: 'indexed', indexed_revision: 1 })
  }, 90_000)

  test('a pool that does not end is not waited for past the grace: the script says so, and ends with the code 1', async () => {
    // What is preloaded makes the end of the pool never settle, as the end of
    // a pool whose last connection never came back.
    const child = runScript(container.getConnectionUri(), 'test/helpers/pool-that-never-ends.ts')
    try {
      // The grace is of eight seconds. Before R1.D3 the script said so, and
      // then stayed for as long as the socket did: a one-off container never
      // ended.
      expect(await within(30_000, child.exited)).toBe(1)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    expect(await new Response(child.stdout).text()).toBe('No job was due.\n')
    expect(await new Response(child.stderr).text()).toBe(
      'The connection pool did not close: the store does not answer what it was asked\n',
    )
  }, 60_000)
})

describe('the script that empties the queue once, and a store that stays silent', () => {
  /** A file the parser does not finish in the time limit of the script: the job is in hand for as long as the script runs. */
  async function jobInHand(path: string) {
    const doc = await fileWith(
      await createMarkdown(path, 'Worker script silent', '# Script\n\nText.'),
      `${'['.repeat(200_000)}${']'.repeat(200_000)}`,
    )
    const [job] = await jobsOf(doc.id)
    return job?.id ?? ''
  }

  test('stopped from the outside while it holds a job, the script ends with the code 1 and says why', async () => {
    const proxy = await silentDatabase()
    const id = await jobInHand('applications/checkout/prd/worker-script-silent.md')
    const child = Bun.spawn([process.execPath, 'scripts/worker.ts'], {
      cwd: REPOSITORY,
      env: {
        NODE_ENV: 'test',
        DATABASE_URL: proxy.url,
        S3_ENDPOINT: store.endpoint,
        S3_REGION: LOCAL_S3_REGION,
        S3_BUCKET: BUCKET,
        S3_ACCESS_KEY_ID: LOCAL_S3_CREDENTIALS.accessKeyId,
        S3_SECRET_ACCESS_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      await until(
        async () => (await findJob(database.db, id))?.status === 'running',
        'the script to take the job',
        30_000,
      )
      proxy.cut()
      child.kill('SIGTERM')
      // The worker is given five seconds to stop, and the script does not wait to be killed: before the second review it never ended.
      expect(await within(15_000, child.exited)).toBe(1)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
      await proxy.close()
    }
    const err = await new Response(child.stderr).text()
    expect(err).toContain('SIGTERM: stopping; a job in hand is given back')
    expect(err).toContain('could not stop: the store does not answer what it was asked')
    expect(await new Response(child.stdout).text()).toBe('')
    // The job is as a worker that died leaves it.
    expect(await findJob(database.db, id)).toMatchObject({ status: 'running', attempts: 1 })
  }, 60_000)

  test('refuses a backoff longer than a day before it asks anything of the store', async () => {
    // A wait that long is not a date the store keeps: the first failed job would end the run with the error of the store in place of a wait.
    const child = Bun.spawn([process.execPath, 'scripts/worker.ts', '--backoff', '90000000'], {
      cwd: REPOSITORY,
      env: { NODE_ENV: 'test' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain(
      'Usage: bun run worker [--backoff <ms>]',
    )
  })
})
