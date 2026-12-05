import { createApp } from './app'
import { ConfigError, loadConfig } from './config'
import { createPasswordVerifier } from './domain/auth/accounts'
import { parseStoredPassword } from './domain/auth/passwords'
import { serverBodyLimit } from './domain/documents'
import { problemResponse, problems } from './domain/problems'
import { createDeriveThread, type Derive } from './indexing/derive-thread'
import { createWorker, type Worker, type WorkerSummary } from './indexing/worker'
import { createLogger, type Logger } from './obs/logger'
import { loadPortalFiles, type PortalFiles } from './portal/files'
import { createAssetService } from './services/asset/service'
import { createAuditService } from './services/audit/service'
import { createAuthService } from './services/auth/service'
import { createCollectionService } from './services/collection/service'
import { createDocumentService } from './services/document/service'
import { createJobService } from './services/job/service'
import { createSearchService } from './services/search/service'
import { S3BlobStore } from './storage/blob/s3'
import { createS3Client } from './storage/blob/s3-client'
import { createDatabase, type Database } from './storage/db'
import { queueLagSeconds } from './storage/db/jobs'
import { createReadiness } from './storage/readiness'

/**
 * Seconds a connection may stay silent before it is closed. Bun's default of
 * 10 also covers a handler that has not answered yet, which is short for a
 * slow upload; this matches the request timeout of the application.
 */
const IDLE_TIMEOUT_SECONDS = 30

const MiB = 1024 * 1024

/** What one run of the entry leaves running in the process. */
interface Running {
  readonly server: ReturnType<typeof Bun.serve> | undefined
  readonly worker: Worker | undefined
  /** The thread the worker parses in, which is ended with the worker. */
  readonly derive: Derive | undefined
  readonly database: Database
  /** The loop of the worker, which ends when the worker is stopped. */
  readonly workerLoop: Promise<WorkerSummary> | undefined
  readonly logger: Logger
}

/**
 * The run of the entry that is live in the process, if any.
 *
 * Under Bun's hot reload, which the Compose file starts the API with
 * (`bun --hot`), the entry runs again in the same process when a source file
 * changes, and what the run before left keeps running. Without more, every
 * edit would start another worker and another connection pool beside the ones
 * before: seen in the container stack on 2026-11-30, three workers after two
 * edits and none of them stopped. So a run stops what the run before left
 * before it starts anything.
 */
interface ProcessState {
  live: Running | undefined
  /** Whether the handlers of the process are registered, which needs doing once. */
  handlers: boolean
}

const STATE = Symbol.for('blueprint.entry')
const ofProcess = globalThis as unknown as Record<symbol, ProcessState | undefined>
const state: ProcessState = ofProcess[STATE] ?? { live: undefined, handlers: false }
ofProcess[STATE] = state

/** Reads what the start of the process needs, or stops it with every problem listed. */
function orExit<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
      process.exit(1)
    }
    throw error
  }
}

/**
 * How long the entry waits for a run to stop, the worker, the server and the
 * connection pool together. A store that took a connection and stays silent
 * never answers what it was asked, and the socket is waited for until the
 * operating system gives up, which is minutes: longer than a container is
 * given between `SIGTERM` and `SIGKILL`. Past the grace the process stops all
 * the same, and the log says what it did not wait for. A run on stores that
 * answer stops in well under a second.
 */
const STOP_GRACE_MS = 8_000

/** Stops what a run left running, each part as `stopRunning` says, but none past `deadline` (a time from `performance.now()`). */
async function stopRunning(run: Running, deadline: number): Promise<void> {
  const logger = run.logger
  /** Awaits `work` unless it has not ended by the deadline; then it says so and ends. */
  const bounded = async <T>(what: string, work: Promise<T> | undefined): Promise<void> => {
    if (work === undefined) return
    const left = deadline - performance.now()
    if (left <= 0) {
      logger.warn({ part: what }, 'it was not waited for: the grace of the stop is over')
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const ended = work.then(
      () => false,
      (error: unknown) => {
        // A part that fails to stop does not keep the others from stopping, nor the process from ending.
        logger.warn({ part: what, err: error }, 'it did not stop cleanly')
        return false
      },
    )
    const late = await Promise.race([
      ended,
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), left)
      }),
    ])
    clearTimeout(timer)
    if (late) {
      logger.warn(
        { part: what },
        'it did not stop within the grace of the stop: the store does not answer what it was asked',
      )
    }
  }
  // The worker first: a job in hand is given back at once, for the next worker to take.
  await bounded('the worker', run.worker?.stop())
  run.derive?.end()
  if (run.server !== undefined) await bounded('the server', run.server.stop())
  await bounded('the database', run.database.close())
  await bounded('the worker', run.workerLoop)
}

async function main(): Promise<void> {
  const config = orExit(() => loadConfig())
  const logger = createLogger(config)

  // The handlers of the process, once: a reload runs the entry again in the same process.
  if (!state.handlers) {
    state.handlers = true
    process.on('unhandledRejection', (reason) => {
      logger.error({ err: reason }, 'unhandled rejection')
    })
  }

  // What the run before left, when the entry runs again under the hot reload.
  const before = state.live
  state.live = undefined
  if (before !== undefined) {
    logger.info('stopping what the run before left: the sources changed')
    await stopRunning(before, performance.now() + STOP_GRACE_MS)
  }

  // The portal's files are looked for at the start of a process that serves them: the switch on
  // without the files is a configuration problem, as a variable that is missing is. The worker
  // opens no port, so the switch is nothing to it (D-17).
  const portal: PortalFiles | undefined =
    config.portal.enabled && config.role !== 'worker'
      ? orExit(() => loadPortalFiles(config.portal.apiBaseUrl))
      : undefined

  const database = createDatabase(config.databaseUrl, logger)
  const verifyPassword = createPasswordVerifier(
    config.auth.basicUsers.map((user) => ({
      name: user.name,
      password: parseStoredPassword(user.passwordHash),
    })),
  )
  const auth = createAuthService({ database, logger })
  const collections = createCollectionService({ database })
  const blobs = new S3BlobStore({
    client: createS3Client(config.s3),
    bucket: config.s3.bucket,
    region: config.s3.region,
    logger,
  })
  const documents = createDocumentService({
    database,
    blobs,
    documentBytes: config.limits.documentBytes,
    retentionDeletedDays: config.retentionDeletedDays,
    publicBaseUrl: config.publicBaseUrl,
    logger,
  })
  const assets = createAssetService({
    database,
    blobs,
    assetBytes: config.limits.assetBytes,
    retentionDeletedDays: config.retentionDeletedDays,
    logger,
  })
  // The worker that takes jobs from the queue and indexes documents (D-11): a process of its own with ROLE=worker, inside the API with ROLE=all, and never with ROLE=api.
  const derive = createDeriveThread()
  const worker =
    config.role === 'api'
      ? undefined
      : createWorker({
          database,
          blobs,
          derive,
          logger,
          limits: {
            timeoutMs: config.job.timeoutSeconds * 1000,
            memoryLimitBytes: config.job.memoryLimitMb * MiB,
          },
        })
  const readiness = createReadiness({
    database,
    objectStore: blobs,
    queue: {
      waitingSeconds: async () => queueLagSeconds(database.db, new Date()),
      maxLagSeconds: config.queueMaxLagSeconds,
    },
    requireVersioning: config.s3.requireVersioning,
    logger,
  })
  const app = createApp({
    role: config.role,
    logger,
    readiness,
    auth,
    collections,
    documents,
    assets,
    jobs: createJobService({ database }),
    search: createSearchService({ database }),
    audit: createAuditService({ database }),
    verifyPassword,
    documentBytes: config.limits.documentBytes,
    assetBytes: config.limits.assetBytes,
    publicBaseUrl: config.publicBaseUrl,
    portal,
  })

  // The worker role opens no port: it has no request to answer, and it is alive while its process is.
  const server =
    config.role === 'worker'
      ? undefined
      : Bun.serve({
          port: config.port,
          idleTimeout: IDLE_TIMEOUT_SECONDS,
          // A backstop above the document and asset upload limits the application sets itself (D-02). Above it Bun answers 413 on its own, without problem details.
          maxRequestBodySize: serverBodyLimit(
            config.limits.documentBytes,
            config.limits.assetBytes,
          ),
          fetch: app.fetch,
          // Errors here never reached the application, for example a request that is not valid HTTP.
          error: (error) => {
            logger.error({ err: error }, 'request failed before it reached the application')
            return problemResponse(problems.internal())
          },
        })

  const about = {
    env: config.nodeEnv,
    role: config.role,
    objectStore: {
      endpoint: config.s3.endpoint,
      bucket: config.s3.bucket,
      region: config.s3.region,
    },
    ai: config.ai.provider,
  }
  if (server === undefined) logger.info(about, 'the worker runs; no port is opened')
  else logger.info({ ...about, port: server.port }, 'listening')

  // The worker ends only when it is stopped; a loop that threw is a fault, and takes the process down for a fresh start.
  const workerLoop = worker?.run().catch((error: unknown): WorkerSummary => {
    logger.fatal({ err: error }, 'the worker stopped on a fault')
    process.exit(1)
  })
  const run: Running = {
    server,
    worker,
    derive: worker === undefined ? undefined : derive,
    database,
    workerLoop,
    logger,
  }
  state.live = run

  // The handlers of the signals, once per run: each stops its own run, and a run that a reload stopped has nothing left to do.
  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (state.live !== run) return
    state.live = undefined
    logger.info({ signal }, 'stopping')
    await stopRunning(run, performance.now() + STOP_GRACE_MS)
    logger.info('stopped')
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
}

await main()
