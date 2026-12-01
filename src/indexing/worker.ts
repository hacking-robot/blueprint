import type { Logger } from 'pino'
import type { DerivedDocument } from '../domain/derived'
import { fileOf } from '../domain/documents'
import { backoffMs, errorOf, MAX_JOB_ATTEMPTS } from '../domain/jobs'
import { blobKey, sha256Hex } from '../storage/blob/keys'
import type { S3BlobStore } from '../storage/blob/s3'
import { replaceDerived } from '../storage/db/derived'
import { findDocument, findVersion } from '../storage/db/documents'
import type { Database } from '../storage/db/index'
import {
  claimJob,
  finishJob,
  type JobRecord,
  releaseStaleJobs,
  renewJobs,
} from '../storage/db/jobs'
import type { Derive, DeriveLimits, DeriveOutcome } from './derive-thread'

/**
 * The worker (prd.md, FR-I1, FR-I2 and FR-I4; architecture.md, D-11 and
 * section 6.3): the process that takes jobs from the queue and indexes the
 * revision each names. It runs with `ROLE=worker`, and inside the API with
 * `ROLE=all`.
 *
 * One job at a time. A job is taken under a lease: while it runs, the worker
 * says it holds it, and a job whose worker stopped saying so for a lease is
 * given back, and tried again. An attempt that fails puts the job back with a
 * backoff; the fifth makes it dead, with its last error.
 *
 * A job is ended from outside its own code at every step that can take long:
 * the read of the file from the object store is bounded by the time limit, and
 * the file is parsed in a thread that this loop can end
 * (`derive-thread.ts`). The limits come from `JOB_TIMEOUT_SECONDS` and
 * `JOB_MEMORY_LIMIT_MB`.
 */

/**
 * How long after a worker last said it holds a job may another worker give
 * the job back. The lease says the worker is alive, whatever the job is doing,
 * so it does not follow the time limit of a job: a job whose write to the
 * store is slow keeps its lease while its worker lives.
 */
export const JOB_LEASE_MS = 30_000

/** How long a worker that found nothing to do waits before it looks again. A document is indexed within this and the time its file takes. */
export const POLL_MS = 1_000

/**
 * How long `stop()` waits for the worker to have stopped when it cannot: a
 * query of the database that never comes back, from a store that took the
 * connection and stays silent, holds the loop for as long as the operating
 * system waits on the socket, which is minutes. Beyond the grace `stop()`
 * answers all the same, and says what it left: a job in hand then waits for
 * its lease as the job of a worker that died, and nothing is written for it.
 * A worker that stops on a store that answers is done in milliseconds.
 */
export const STOP_GRACE_MS = 5_000

export interface WorkerDependencies {
  database: Database
  blobs: Pick<S3BlobStore, 'get'>
  /** The parser, which runs in a thread this loop can end. */
  derive: Derive
  logger: Logger
  /** What ends a job that overruns. */
  limits: DeriveLimits
  /** The time now. A test passes its own. */
  now?: () => Date
  /**
   * How many milliseconds a job waits before the attempt after `failed`
   * attempts: the backoff of D-11 with its jitter. A test passes a shorter
   * one.
   */
  backoff?: (failed: number) => number
  leaseMs?: number
  pollMs?: number
  /** How long `stop()` waits for a loop that a silent store holds. A test passes a short one. */
  stopGraceMs?: number
}

/** What a worker did while it ran. */
export interface WorkerSummary {
  /** How many attempts it made: each time it took a job is one, so a job tried three times is three. */
  readonly attempts: number
  /** Jobs it ended done. */
  readonly done: number
  /** Attempts that failed with another one left: each job waits out its backoff. */
  readonly waiting: number
  /** Jobs it ended dead: its last attempt failed. */
  readonly dead: number
  /** Jobs it gave back: it stopped with them in hand, or they were no longer its own. */
  readonly givenBack: number
}

export interface Worker {
  /** The name the queue knows the worker by (`locked_by`). */
  readonly id: string
  /**
   * Takes and ends jobs until `stop()` is called or, with `untilEmpty`, until
   * it looks for a job and finds none due, which empties a queue once. Answers
   * with what the worker did.
   */
  run(options?: { untilEmpty?: boolean }): Promise<WorkerSummary>
  /**
   * Stops the worker. A job in hand is given back as it was taken, its
   * attempt unspent, and the next worker takes it. Answers whether the worker
   * has stopped: at once with `true` when it does not run, and with `false`
   * after `STOP_GRACE_MS` when a query of the store it waits for never comes
   * back, which the log says too.
   */
  stop(): Promise<boolean>
}

/** What a job came to, once its file was read and parsed. */
type Work =
  | { readonly kind: 'indexed'; readonly derived: DerivedDocument }
  /** There is nothing to write: the document is at another revision, is deleted, or is gone. */
  | { readonly kind: 'passed'; readonly why: 'superseded' | 'deleted' | 'missing' }
  | { readonly kind: 'failed'; readonly error: string }
  /** The worker stops, or no longer holds the job. */
  | { readonly kind: 'stopped' }

/**
 * The read of the file of the job in hand. It is ended by the time limit of
 * the job, and by `stop()` or the loss of the job; `timedOut` says which, and
 * a read that the worker ended makes the job given back, not failed.
 */
interface Reading {
  readonly controller: AbortController
  timedOut: boolean
}

/** The job is no longer this worker's: its lease passed and another worker gave it back. */
class JobGivenAway extends Error {
  constructor(id: string) {
    super(`The job ${id} is no longer held by this worker`)
  }
}

/** The store refused the rows of a revision. Carries what it said, across the rollback of the transaction. */
class RowsRefused extends Error {
  constructor(readonly refusal: unknown) {
    super('The store refused the rows of the revision')
  }
}

const seconds = (ms: number): string => `${ms / 1000} s`

/** A parse that did not give its rows, and was not stopped by the worker itself. */
export type DeriveFailure = Exclude<DeriveOutcome, { kind: 'derived' } | { kind: 'stopped' }>

/** Why a parse that failed ended, in the words of `last_error`. */
export function failureOf(outcome: DeriveFailure, limits: DeriveLimits): string {
  if (outcome.kind === 'timeout') {
    return `Indexing the file took longer than ${seconds(limits.timeoutMs)} and was stopped`
  }
  if (outcome.kind === 'memory') {
    return `Indexing the file took more than ${Math.round(limits.memoryLimitBytes / 1024 / 1024)} MB of memory and was stopped`
  }
  return `The file could not be indexed: ${outcome.error}`
}

export function createWorker(deps: WorkerDependencies): Worker {
  const { database } = deps
  const id = `w_${workerSuffix()}`
  const clock = deps.now ?? ((): Date => new Date())
  const backoff = deps.backoff ?? backoffMs
  const leaseMs = deps.leaseMs ?? JOB_LEASE_MS
  const pollMs = deps.pollMs ?? POLL_MS
  const stopGraceMs = deps.stopGraceMs ?? STOP_GRACE_MS
  const logger = deps.logger.child({ worker: id })

  let running = false
  let whenStopped: Promise<void> | undefined
  let resolveStopped: (() => void) | undefined
  let wake: (() => void) | undefined
  /** The read of the file of the job in hand, while one waits for the store: what `stop()` ends. */
  let reading: Reading | undefined
  /** How many attempts were made. */
  let attempts = 0
  /**
   * How this worker last left each job it took, by its id: a job that was
   * tried again is counted once, by how the attempt after it ended.
   */
  const left = new Map<string, 'done' | 'waiting' | 'dead' | 'given-back'>()
  const summary = (): WorkerSummary => ({
    attempts,
    done: countLeft('done'),
    waiting: countLeft('waiting'),
    dead: countLeft('dead'),
    givenBack: countLeft('given-back'),
  })
  function countLeft(how: 'done' | 'waiting' | 'dead' | 'given-back'): number {
    let count = 0
    for (const outcome of left.values()) if (outcome === how) count += 1
    return count
  }

  /** Waits `ms`, or until `wake` is called. */
  const pause = async (ms: number): Promise<void> =>
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = undefined
        resolve()
      }, ms)
      wake = () => {
        clearTimeout(timer)
        wake = undefined
        resolve()
      }
    })

  /**
   * What names a job in a log line: as it was taken, so with the state it had
   * then, unless the line says how the job ended and gives that state.
   */
  const named = (job: JobRecord, status: JobRecord['status'] = job.status) => ({
    job_id: job.id,
    document_id: job.payload.document_id,
    revision: job.payload.revision,
    status,
    attempts: job.attempts,
  })

  /**
   * Reads the file of the revision and parses it, in the thread. The document
   * is read first: a job whose document has left the revision is done without
   * reading a byte, since nothing it would write could stand, and a job of a
   * deleted document is done the same way, since a restoring queues a job of
   * its own (R1.6). A job is never passed over because the index holds its
   * revision already: a move or a restoring queues the revision the document
   * is at, and a link written relative to the document resolves from the
   * folder it is in now.
   */
  const prepare = async (
    job: JobRecord,
    lost: { value: boolean },
    read: Reading,
  ): Promise<Work> => {
    const { document_id: documentId, revision } = job.payload
    // The document, then the version whose file the job reads. A store that refuses either read fails the attempt, as a file that cannot be read does: before the second review the error left the loop, and the job stayed held for its lease.
    let document: Awaited<ReturnType<typeof findDocument>>
    let version: Awaited<ReturnType<typeof findVersion>>
    let unreadable = 'The document of the job'
    try {
      document = await findDocument(database.db, { id: documentId })
      if (document === undefined) return { kind: 'passed', why: 'missing' }
      if (document.deletedAt !== null) return { kind: 'passed', why: 'deleted' }
      if (document.currentRevision !== revision) return { kind: 'passed', why: 'superseded' }
      // The file is the one of the version the job names, found by its checksum.
      unreadable = `Version ${revision} of the document`
      version = await findVersion(database.db, documentId, revision)
    } catch (error) {
      return {
        kind: 'failed',
        error: `${unreadable} could not be read from the store: ${errorOf(error)}`,
      }
    }
    if (version === undefined) {
      return { kind: 'failed', error: `Version ${revision} of the document is not in the store` }
    }
    const file = fileOf(document.path)
    if (file === undefined) {
      return {
        kind: 'failed',
        error: `The path of the document names no kind of file the indexer knows: ${document.path}`,
      }
    }
    if (lost.value || !running) return { kind: 'stopped' }
    // The read is bounded by the time limit too. The client has no limit of its own once it is connected, and a store that takes the connection and never answers would hold the one job at a time of this worker for as long as its lease is renewed.
    const bound = setTimeout(() => {
      read.timedOut = true
      read.controller.abort()
    }, deps.limits.timeoutMs)
    reading = read
    let bytes: Uint8Array
    try {
      const blob = await deps.blobs.get(blobKey(version.sha256), { signal: read.controller.signal })
      if (blob === undefined) {
        return {
          kind: 'failed',
          error: `The file of version ${revision} is not in the object store`,
        }
      }
      bytes = new Uint8Array(await new Response(blob.body).arrayBuffer())
    } catch (error) {
      if (read.controller.signal.aborted) {
        return read.timedOut
          ? {
              kind: 'failed',
              error: `The file of version ${revision} was not read from the object store within ${seconds(deps.limits.timeoutMs)}`,
            }
          : { kind: 'stopped' }
      }
      return {
        kind: 'failed',
        error: `The file of version ${revision} could not be read from the object store: ${errorOf(error)}`,
      }
    } finally {
      clearTimeout(bound)
      reading = undefined
    }
    // What the store gives back is what was indexed: a file that is not the one the version was written from would be indexed under wrong offsets.
    if (sha256Hex(bytes) !== version.sha256) {
      return {
        kind: 'failed',
        error: `The file of version ${revision} does not match its checksum`,
      }
    }
    if (lost.value || !running) return { kind: 'stopped' }
    const outcome = await deps.derive.derive({ bytes, file }, deps.limits)
    if (outcome.kind === 'derived') {
      if (outcome.derived.unreadable !== undefined) {
        logger.warn(
          { job_id: job.id, document_id: documentId, revision, why: outcome.derived.unreadable },
          'the file of a version could not be read as text; the document is indexed by its title and its summary',
        )
      }
      return { kind: 'indexed', derived: outcome.derived }
    }
    return outcome.kind === 'stopped'
      ? { kind: 'stopped' }
      : { kind: 'failed', error: failureOf(outcome, deps.limits) }
  }

  /**
   * Ends the job as its work says, each change in one transaction with the
   * state of its document: for a job that indexed, the rows of the revision
   * and the state `indexed` stand or fall together. When the job is no longer
   * this worker's, nothing is written.
   *
   * A store that refuses the rows fails the attempt as any other failure does
   * (D-11): the transaction is rolled back and nothing of it stands, the job
   * says what the store said, and it waits out its backoff. What the store
   * refuses about the end of the job itself is left to the loop, as before: the
   * job then waits for its lease, and is given back by the next worker.
   */
  const end = async (
    held: { id: string; worker: string },
    job: JobRecord,
    work: Work,
  ): Promise<'done' | 'waiting' | 'dead' | 'given-back'> => {
    const now = clock()

    /** Ends a failed attempt: the job waits out its backoff, or is dead when no attempt is left. */
    const fail = async (error: string): Promise<'waiting' | 'dead' | 'given-back'> => {
      const dead = job.attempts >= MAX_JOB_ATTEMPTS
      const next = new Date(now.getTime() + backoff(job.attempts))
      try {
        await database.db.transaction(async (tx) => {
          const mine = await finishJob(
            tx,
            held,
            dead ? { kind: 'dead', error } : { kind: 'retry', error, runAt: next },
            now,
          )
          if (!mine) throw new JobGivenAway(job.id)
        })
      } catch (refusal) {
        if (!(refusal instanceof JobGivenAway)) throw refusal
        return givenAway(job)
      }
      const context = { ...named(job), error }
      if (dead) logger.error({ ...context, status: 'dead' }, 'job dead: its last attempt failed')
      else logger.warn({ ...context, status: 'pending', next }, 'job failed; it is tried again')
      return dead ? 'dead' : 'waiting'
    }

    if (work.kind === 'failed') return fail(work.error)
    if (work.kind === 'stopped') {
      try {
        await database.db.transaction(async (tx) => {
          const mine = await finishJob(tx, held, { kind: 'released' }, now)
          if (!mine) throw new JobGivenAway(job.id)
        })
      } catch (refusal) {
        if (!(refusal instanceof JobGivenAway)) throw refusal
        return givenAway(job)
      }
      logger.info(named(job, 'pending'), 'job given back: the worker stops')
      return 'given-back'
    }
    let written: 'written' | 'superseded' | 'deleted' | 'missing' | 'nothing'
    try {
      written = await database.db.transaction(async (tx) => {
        // `superseded`, `deleted` or `missing`: the document changed while its file was parsed, and nothing stands to be written.
        const replaced =
          work.kind === 'indexed'
            ? await replaceDerived(tx, {
                documentId: job.payload.document_id,
                revision: job.payload.revision,
                derived: work.derived,
              }).catch((refusal: unknown) => {
                throw new RowsRefused(refusal)
              })
            : 'nothing'
        const mine = await finishJob(
          tx,
          held,
          { kind: 'done', indexed: replaced === 'written' },
          now,
        )
        if (!mine) throw new JobGivenAway(job.id)
        return replaced
      })
    } catch (refusal) {
      if (refusal instanceof JobGivenAway) return givenAway(job)
      if (!(refusal instanceof RowsRefused)) throw refusal
      return fail(
        `The rows of revision ${job.payload.revision} could not be written: ${errorOf(refusal.refusal)}`,
      )
    }
    logger.info(
      work.kind === 'indexed' && written === 'written'
        ? {
            ...named(job, 'done'),
            indexed: true,
            sections: work.derived.sections.length,
            links: work.derived.links.length,
            chunks: work.derived.chunks.length,
          }
        : {
            ...named(job, 'done'),
            indexed: false,
            // A job that had nothing to write says why it had nothing; one whose file gave rows says why they were not written.
            why: work.kind === 'passed' ? work.why : written,
          },
      'job done',
    )
    return 'done'
  }

  const givenAway = (job: JobRecord): 'given-back' => {
    logger.warn(named(job), 'the job was given to another worker; nothing was written for it')
    return 'given-back'
  }

  /** Runs one job, under its lease. */
  const take = async (job: JobRecord): Promise<void> => {
    const held = { id: job.id, worker: id }
    attempts += 1
    const began = performance.now()
    // Whether the store still has the job as held by this worker; a heartbeat that finds it does not stops the parse and the read.
    const lost = { value: false }
    const read: Reading = { controller: new AbortController(), timedOut: false }
    let finished = false
    const renew = async (): Promise<void> => {
      try {
        const mine = await renewJobs(database.db, { worker: id, ids: [job.id], now: clock() })
        // A heartbeat that answered after the job ended says nothing about the job after it.
        if (finished) return
        if (!mine.includes(job.id)) {
          lost.value = true
          read.controller.abort()
          deps.derive.abort()
        }
      } catch (error) {
        logger.warn(
          { err: error, job_id: job.id },
          'the worker could not say it holds the job; it says so again',
        )
      }
    }
    const heartbeat = setInterval(() => void renew(), Math.max(Math.floor(leaseMs / 3), 1))
    try {
      const work = await prepare(job, lost, read)
      finished = true
      const ended =
        work.kind === 'stopped' || !running
          ? await end(held, job, { kind: 'stopped' })
          : await end(held, job, work)
      left.set(job.id, ended)
    } finally {
      finished = true
      clearInterval(heartbeat)
    }
    logger.debug({ job_id: job.id, ms: Math.round(performance.now() - began) }, 'job ended')
  }

  /** Gives back the jobs whose worker stopped, then takes one job and ends it. Answers whether one was taken. */
  const tick = async (): Promise<boolean> => {
    const now = clock()
    const given = await database.db.transaction((tx) =>
      releaseStaleJobs(tx, { staleBefore: new Date(now.getTime() - leaseMs), now }),
    )
    if (given.length > 0) {
      logger.warn({ jobs: given.map((job) => named(job)) }, 'jobs given back whose worker stopped')
    }
    const job = await database.db.transaction((tx) => claimJob(tx, { worker: id, now: clock() }))
    if (job === undefined) return false
    logger.debug(named(job), 'job taken')
    await take(job)
    return true
  }

  return {
    id,

    async run(options?: { untilEmpty?: boolean }): Promise<WorkerSummary> {
      if (running) throw new Error('The worker runs already')
      running = true
      whenStopped = new Promise<void>((resolve) => {
        resolveStopped = resolve
      })
      logger.info(
        {
          timeout_ms: deps.limits.timeoutMs,
          memory_limit_mb: Math.round(deps.limits.memoryLimitBytes / 1024 / 1024),
          lease_ms: leaseMs,
          poll_ms: pollMs,
        },
        'worker started',
      )
      try {
        while (running) {
          let took = false
          try {
            took = await tick()
          } catch (error) {
            // A worker that runs for good looks again: a store that cannot be reached now may be reached at the next look, and a job that was taken and not ended waits for its lease, and is given back then. A run that empties the queue once cannot know whether it is empty while the store cannot be asked, so it ends with the fault.
            if (options?.untilEmpty) throw error
            logger.error(
              { err: error },
              'the worker could not look for a job, or could not end one; it looks again',
            )
          }
          if (!running) break
          // A job that was taken may have left another due: look at once, and wait only when nothing is due.
          if (!took) {
            // Asked to empty the queue once: nothing is due, and a job waiting out its backoff is not due.
            if (options?.untilEmpty) break
            await pause(pollMs)
          }
        }
      } finally {
        running = false
        wake?.()
        resolveStopped?.()
      }
      logger.info(summary(), 'worker stopped')
      return summary()
    },

    async stop(): Promise<boolean> {
      if (!running) return true
      running = false
      // What waits for a store is ended: the read, then the parse.
      reading?.controller.abort()
      deps.derive.abort()
      wake?.()
      const stopped = whenStopped
      if (stopped === undefined) return true
      // The loop may be held by a query of the store that never comes back: what the worker does for the job in hand is bounded, and this is what bounds the rest.
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = await Promise.race([
        stopped.then(() => false),
        new Promise<true>((resolve) => {
          timer = setTimeout(() => resolve(true), stopGraceMs)
        }),
      ])
      clearTimeout(timer)
      if (late) {
        logger.warn(
          { stop_grace_ms: stopGraceMs },
          'the worker could not stop within its grace: the store does not answer what it was asked. A job in hand waits for its lease, as the job of a worker that died',
        )
      }
      return !late
    },
  }
}

/** The end of the name of a worker: six bytes at random, so that workers started at the same moment are told apart. */
function workerSuffix(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
