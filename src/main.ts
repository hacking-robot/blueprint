import { createApp } from './app'
import { type Config, ConfigError, loadConfig } from './config'
import { createPasswordVerifier } from './domain/auth/accounts'
import { parseStoredPassword } from './domain/auth/passwords'
import { serverBodyLimit } from './domain/documents'
import { problemResponse, problems } from './domain/problems'
import { createDeriveThread, type Derive } from './indexing/derive-thread'
import { createWorker, type Worker, type WorkerSummary } from './indexing/worker'
import { createLogger } from './obs/logger'
import { createAuthService } from './services/auth/service'
import { createCollectionService } from './services/collection/service'
import { createDocumentService } from './services/document/service'
import { createJobService } from './services/job/service'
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

function loadConfigOrExit(): Config {
  try {
    return loadConfig()
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
      process.exit(1)
    }
    throw error
  }
}

/** Stops what a run left running. The worker first: a job in hand is given back at once, for the next worker to take. */
async function stopRunning(run: Running): Promise<void> {
  await run.worker?.stop()
  run.derive?.end()
  if (run.server !== undefined) await run.server.stop()
  await run.database.close()
  await run.workerLoop
}

async function main(): Promise<void> {
  const config = loadConfigOrExit()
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
    await stopRunning(before)
  }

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
    jobs: createJobService({ database }),
    verifyPassword,
    documentBytes: config.limits.documentBytes,
    publicBaseUrl: config.publicBaseUrl,
  })

  // The worker role opens no port: it has no request to answer, and it is alive while its process is.
  const server =
    config.role === 'worker'
      ? undefined
      : Bun.serve({
          port: config.port,
          idleTimeout: IDLE_TIMEOUT_SECONDS,
          // A backstop above the limit the application sets itself (D-02). Above it Bun answers 413 on its own, without problem details.
          maxRequestBodySize: serverBodyLimit(config.limits.documentBytes),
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
  }
  state.live = run

  // The handlers of the signals, once per run: each stops its own run, and a run that a reload stopped has nothing left to do.
  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (state.live !== run) return
    state.live = undefined
    logger.info({ signal }, 'stopping')
    await stopRunning(run)
    logger.info('stopped')
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
}

await main()
