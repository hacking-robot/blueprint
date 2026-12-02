import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Writable } from 'node:stream'
import { PutBucketVersioningCommand, type S3Client } from '@aws-sdk/client-s3'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { type CheckName, createReadiness } from '../../src/storage/readiness'
import { createTestApp } from '../helpers/app'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/** A port nothing listens on, on the loopback interface: a connection is refused at once. */
const NOTHING_LISTENS = '127.0.0.1:1'

const ready = (name: CheckName) => ({
  name,
  ok: true,
  duration_ms: expect.any(Number),
  detail: undefined,
  versioning: undefined,
})
const notReady = (name: CheckName) => ({
  name,
  ok: false,
  duration_ms: expect.any(Number),
  versioning: undefined,
})

/** A real logger whose warning lines can be read back. */
function capturingLogger() {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk))
      callback()
    },
  })
  const logger = pino({ level: 'warn' }, stream)
  const loggedFailures = () =>
    lines
      .map((line) => JSON.parse(line) as { msg: string; check: string })
      .filter((record) => record.msg === 'readiness check failed')
      .map((record) => record.check)
  return { logger, lines, loggedFailures }
}

describe('readiness against real stores', () => {
  let postgres: StartedPostgreSqlContainer
  let s3: LocalObjectStore
  let client: S3Client
  let database: Database
  let objectStore: S3BlobStore
  const { logger, lines, loggedFailures } = capturingLogger()

  beforeAll(async () => {
    postgres = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie')
      .withDatabase('blueprint')
      .withUsername('blueprint')
      .withPassword('blueprint')
      .start()
    database = createDatabase(postgres.getConnectionUri(), logger)
    s3 = await startRustFS()
    client = createS3Client({
      endpoint: s3.endpoint,
      region: LOCAL_S3_REGION,
      forcePathStyle: true,
      accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
      secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
      checksumMode: 'WHEN_SUPPORTED',
    })
    objectStore = new S3BlobStore({ client, bucket: 'blueprint', region: LOCAL_S3_REGION, logger })
    await objectStore.ensureBucket()
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await postgres.stop()
    await s3.stop()
  }, 60_000)

  function readiness(
    requireVersioning: boolean,
    overrides: { database?: Database; objectStore?: S3BlobStore } = {},
  ) {
    return createReadiness({
      database: overrides.database ?? database,
      objectStore: overrides.objectStore ?? objectStore,
      requireVersioning,
      logger,
    })
  }

  const unreachableDatabase = () =>
    createDatabase(`postgres://blueprint:blueprint@${NOTHING_LISTENS}/blueprint`, logger)
  const unreachableObjectStore = () =>
    new S3BlobStore({
      client: createS3Client({
        endpoint: `http://${NOTHING_LISTENS}`,
        region: LOCAL_S3_REGION,
        forcePathStyle: true,
        accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
        secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        checksumMode: 'WHEN_SUPPORTED',
      }),
      bucket: 'blueprint',
      region: LOCAL_S3_REGION,
      logger,
    })

  test('is ok when both stores answer and versioning is not required', async () => {
    const report = await readiness(false).check()
    expect(report.status).toBe('ok')
    expect(report.checks).toEqual([
      ready('database'),
      { ...ready('object store'), versioning: 'none' },
    ])
  })

  test('is not ok when versioning is required and the bucket is not versioned, and says why', async () => {
    const report = await readiness(true).check()
    expect(report.status).toBe('unavailable')
    expect(report.checks[0]).toEqual(ready('database'))
    expect(report.checks[1]).toEqual({
      ...notReady('object store'),
      versioning: 'none',
      detail: 'Bucket versioning is required by configuration, but the bucket reports "none".',
    })
  })

  test('/readyz answers 503 until the bucket is versioned, then 200', async () => {
    const { app } = createTestApp({ logger, readiness: readiness(true) })
    const unavailable = await app.request('/readyz')
    expect(unavailable.status).toBe(503)
    const body = (await unavailable.json()) as { status: string }
    expect(body.status).toBe('unavailable')

    await objectStore.enableVersioning()
    const available = await app.request('/readyz')
    expect(available.status).toBe(200)
    expect(((await available.json()) as { status: string }).status).toBe('ok')
  })

  test('a bucket whose versioning is suspended does not satisfy the requirement', async () => {
    await client.send(
      new PutBucketVersioningCommand({
        Bucket: 'blueprint',
        VersioningConfiguration: { Status: 'Suspended' },
      }),
    )
    const report = await readiness(true).check()
    expect(report.status).toBe('unavailable')
    expect(report.checks[1]).toMatchObject({ ok: false, versioning: 'Suspended' })
    // Left enabled for anything that runs after this file.
    await objectStore.enableVersioning()
  })

  test('names the error code of a database that cannot be reached', async () => {
    const unreachable = unreachableDatabase()
    try {
      const report = await readiness(false, { database: unreachable }).check()
      expect(report.status).toBe('unavailable')
      expect(report.checks[0]).toEqual({ ...notReady('database'), detail: 'ECONNREFUSED' })
    } finally {
      await unreachable.close()
    }
  })

  test('reports an object store that cannot be reached', async () => {
    const report = await readiness(false, { objectStore: unreachableObjectStore() }).check()
    expect(report.status).toBe('unavailable')
    expect(report.checks[1]).toEqual({ ...notReady('object store'), detail: expect.any(String) })
  })

  test('logs a failure when it first appears, not on every probe', async () => {
    lines.length = 0
    const unreachable = unreachableDatabase()
    try {
      const probe = readiness(false, { database: unreachable })
      for (let i = 0; i < 3; i++) await probe.check()
      expect(loggedFailures()).toEqual(['database'])
    } finally {
      await unreachable.close()
    }
  })

  // ---- The queue, a dependency since R1.9 ----

  function withQueue(waitingSeconds: () => Promise<number | undefined>, maxLagSeconds = 60) {
    return createReadiness({
      database,
      objectStore,
      queue: { waitingSeconds, maxLagSeconds },
      requireVersioning: false,
      logger,
    })
  }

  test('with the queue: is ok when no job is due, and says nothing of a wait', async () => {
    const report = await withQueue(async () => undefined).check()
    expect(report.status).toBe('ok')
    // The bucket is versioned by the tests before this one.
    expect(report.checks).toEqual([
      ready('database'),
      { ...ready('object store'), versioning: 'Enabled' },
      ready('queue'),
    ])
    expect(report.checks[2]).not.toHaveProperty('waiting_seconds')
  })

  test('with the queue: is ok while the oldest job due has waited no longer than allowed, and says how long', async () => {
    const report = await withQueue(async () => 60).check()
    expect(report.status).toBe('ok')
    expect(report.checks[2]).toEqual({ ...ready('queue'), waiting_seconds: 60 })
  })

  test('with the queue: is not ok once the oldest job due has waited longer than allowed, and says both numbers', async () => {
    const report = await withQueue(async () => 75).check()
    expect(report.status).toBe('unavailable')
    expect(report.checks[2]).toEqual({
      ...notReady('queue'),
      waiting_seconds: 75,
      detail: 'The oldest job waiting for a worker has waited 75 s, more than the 60 s allowed.',
    })
    // The wait allowed is the one it is given.
    expect((await withQueue(async () => 6, 5).check()).status).toBe('unavailable')
    expect((await withQueue(async () => 5, 5).check()).status).toBe('ok')
  })

  test('with the queue: is not ok when the queue cannot be asked, and names the error', async () => {
    lines.length = 0
    const failing = withQueue(async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
    })
    const report = await failing.check()
    expect(report.status).toBe('unavailable')
    expect(report.checks[2]).toEqual({ ...notReady('queue'), detail: 'ECONNREFUSED' })
    // Logged when it first appears, and not on every probe.
    await failing.check()
    await failing.check()
    expect(loggedFailures()).toEqual(['queue'])
  })

  test('with the queue: /readyz answers 503 while the queue lags, and names the queue in its body', async () => {
    const { app } = createTestApp({ logger, readiness: withQueue(async () => 95) })
    const unavailable = await app.request('/readyz')
    expect(unavailable.status).toBe(503)
    const body = (await unavailable.json()) as {
      status: string
      checks: { name: string; ok: boolean; detail?: string; waiting_seconds?: number }[]
    }
    expect(body.status).toBe('unavailable')
    expect(body.checks.map((check) => [check.name, check.ok])).toEqual([
      ['database', true],
      ['object store', true],
      ['queue', false],
    ])
    expect(body.checks[2]).toMatchObject({
      waiting_seconds: 95,
      detail: 'The oldest job waiting for a worker has waited 95 s, more than the 60 s allowed.',
    })
  })
})
