import { parseArgs } from 'node:util'
import pino from 'pino'
import { type Config, ConfigError, loadConfig } from '../src/config'
import { createDeriveThread } from '../src/indexing/derive-thread'
import { createWorker, type WorkerSummary } from '../src/indexing/worker'
import { parseScriptArgs } from '../src/scripts/arguments'
import { S3BlobStore } from '../src/storage/blob/s3'
import { createS3Client } from '../src/storage/blob/s3-client'
import { createDatabase } from '../src/storage/db'

// `bun run worker [--backoff <ms>]`
//
// Runs a worker until no job is due, then exits and says what it did in one
// line. It is for a queue emptied once: from a shell, from a scheduled job, or
// from a one-off container, where the worker that runs for good (`ROLE=worker`)
// is not wanted. A job that waits out its backoff is not due, and is left.
//
// The limits of a job come from the environment, as for the service
// (`JOB_TIMEOUT_SECONDS`, `JOB_MEMORY_LIMIT_MB`). `--backoff` makes a failed
// job wait that many milliseconds, and no more, before it is tried again: at
// most a day, since a longer wait is not a date the store keeps.
// Stopped with Ctrl-C or SIGTERM, it stops as the service does: a job in hand
// is given back as it was taken, its attempt unspent. A store that stays
// silent is not waited for past a grace (src/main.ts stops the same way), and
// the script then ends with the code 1.
// The exit code is 0 whatever became of the jobs: a job that is dead is in the
// line, and in `GET /v1/jobs?status=dead`. It is 1 when the queue could not
// be emptied at all.

const USAGE = 'Usage: bun run worker [--backoff <ms>]'

/** The most a failed job may be told to wait: a day, in milliseconds. */
const MAX_BACKOFF_MS = 86_400_000

/**
 * How long the script waits for its worker to stop and for its pool to close.
 * A store that took a connection and stays silent never answers what it was
 * asked, and the socket is waited for until the operating system gives up,
 * which is minutes: a one-off container is not waited for that long.
 */
const STOP_GRACE_MS = 8_000

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/**
 * Whether `work` ended within `ms`. What it ended with is not read: the pool
 * closes with nothing, which is also what a wait that is over settles with, so
 * before R1.D3 every run was read as one whose pool did not close. A rejection
 * is thrown, as the work's own.
 */
async function endsWithin(ms: number, work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig()
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message)
    throw error
  }
}

const { values } = parseScriptArgs(
  () => parseArgs({ options: { backoff: { type: 'string' } }, strict: true }),
  USAGE,
)

let backoff: number | undefined
if (values.backoff !== undefined) {
  backoff = Number(values.backoff)
  if (!Number.isInteger(backoff) || backoff < 0 || backoff > MAX_BACKOFF_MS) fail(USAGE)
}

/**
 * The one line of the script: what became of the jobs it took. A job is
 * counted once, by how this run left it, however many attempts it took.
 */
function lineOf(summary: WorkerSummary): string {
  const jobs = summary.done + summary.waiting + summary.dead + summary.givenBack
  if (jobs === 0) return 'No job was due.'
  const parts: string[] = []
  if (summary.done > 0) parts.push(`${summary.done} done`)
  if (summary.waiting > 0) parts.push(`${summary.waiting} to be tried again`)
  if (summary.dead > 0) parts.push(`${summary.dead} dead`)
  if (summary.givenBack > 0) parts.push(`${summary.givenBack} given back`)
  return `${jobs} job${jobs === 1 ? '' : 's'}: ${parts.join(', ')}.`
}

const config = loadConfigOrExit()
// The script says what became of the jobs in its last line, so the worker logs nothing.
const logger = pino({ level: 'silent' })
const database = createDatabase(config.databaseUrl, logger)
const blobs = new S3BlobStore({
  client: createS3Client(config.s3),
  bucket: config.s3.bucket,
  region: config.s3.region,
  logger,
})
const derive = createDeriveThread()
const worker = createWorker({
  database,
  blobs,
  derive,
  logger,
  limits: {
    timeoutMs: config.job.timeoutSeconds * 1000,
    memoryLimitBytes: config.job.memoryLimitMb * 1024 * 1024,
  },
  ...(backoff === undefined ? {} : { backoff: () => backoff as number }),
})

/**
 * Ends what the script keeps open, and waits for none of it past a store that
 * does not answer: the script then says so and ends with the code 1. It has to
 * end itself, for the socket of the store keeps the process alive for as long
 * as the store stays silent.
 */
async function close(): Promise<void> {
  derive.end()
  if (!(await endsWithin(STOP_GRACE_MS, database.close()))) {
    fail('The connection pool did not close: the store does not answer what it was asked')
  }
}

/**
 * Stopped from the outside, the worker stops first and the job in hand is
 * given back. The process would otherwise end where it stood, and the job
 * would stay held until its lease passed, with its attempt spent: five
 * interrupts of one job would make it dead. When the loop cannot end, because
 * the store does not answer what it was asked, the script ends by itself with
 * the code 1, and does not wait to be killed.
 */
const stop = (signal: NodeJS.Signals): void => {
  console.error(`${signal}: stopping; a job in hand is given back`)
  void (async () => {
    if (await worker.stop()) {
      // The loop ends by itself once the worker has stopped; the run prints its line.
      return
    }
    console.error(
      'The worker could not stop: the store does not answer what it was asked. A job in hand waits for its lease, as the job of a worker that died',
    )
    derive.end()
    process.exit(1)
  })()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

try {
  console.log(lineOf(await worker.run({ untilEmpty: true })))
} catch (error) {
  fail(`The queue could not be emptied: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  await close()
}
