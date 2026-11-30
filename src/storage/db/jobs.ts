import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, sql } from 'drizzle-orm'
import { newId } from '../../domain/ids'
import { type IndexJobPayload, type JobStatus, MAX_JOB_ATTEMPTS } from '../../domain/jobs'
import type { Executor } from './index'
import { documents, jobs } from './schema'

/**
 * The queue (architecture.md, D-11 and section 9.3): a table of jobs that
 * workers take with `FOR UPDATE SKIP LOCKED`.
 *
 * Every change of a job that a worker holds says which worker holds it, so
 * that a worker writes only over a job that is still its own: a job whose
 * worker stopped may have been given to another. Each change also sets the
 * state of the document of the job (FR-I2), in the same statement group:
 * `pending` while a job waits, `indexing` while a worker holds it, `indexed`
 * once its rows stand in the store, and `failed` when its job is dead.
 */

/** A job as the service reads it. */
export interface JobRecord {
  readonly id: string
  readonly type: 'index'
  readonly payload: IndexJobPayload
  readonly status: JobStatus
  readonly attempts: number
  readonly runAt: Date
  /** When a worker took the job. Null while no worker holds it. */
  readonly lockedAt: Date | null
  readonly lockedBy: string | null
  readonly lastError: string | null
  readonly createdAt: Date
  /** When the job ended, done or dead. Null while it waits or runs. */
  readonly finishedAt: Date | null
}

type JobRow = typeof jobs.$inferSelect

function toJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    type: row.type as 'index',
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    runAt: row.runAt,
    lockedAt: row.lockedAt,
    lockedBy: row.lockedBy,
    lastError: row.lastError,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
  }
}

/**
 * Puts a job on the queue, to be taken as soon as a worker is free (D-11).
 * Called inside the transaction of the write that needs the work, so that
 * the two are committed together or not at all. Answers the id of the job.
 */
export async function enqueue(
  db: Executor,
  job: { type: 'index'; payload: IndexJobPayload },
): Promise<string> {
  const id = newId()
  await db.insert(jobs).values({ id, type: job.type, payload: job.payload })
  return id
}

/** The job that has the id, if any. */
export async function findJob(db: Executor, id: string): Promise<JobRecord | undefined> {
  const rows = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1)
  return rows[0] === undefined ? undefined : toJob(rows[0])
}

/** The condition of a job that `worker` still holds. */
const heldBy = (id: string, worker: string) =>
  and(eq(jobs.id, id), eq(jobs.status, 'running'), eq(jobs.lockedBy, worker))

/**
 * Takes for a worker the oldest job that is due: `pending`, and whose time
 * has come. Nothing when no such job is free, since a job another worker
 * holds is skipped and not waited for (D-11).
 *
 * The attempt is counted here, when the job is taken, and not when it fails:
 * a worker that dies never says that its attempt failed, and the attempt must
 * not be free. The document of the job shows `indexing` from here, while it is
 * at the revision of the job. In the transaction of the caller.
 */
export async function claimJob(
  db: Executor,
  options: { worker: string; now: Date },
): Promise<JobRecord | undefined> {
  const due = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.status, 'pending'), lte(jobs.runAt, options.now)))
    .orderBy(asc(jobs.runAt), asc(jobs.id))
    .limit(1)
    .for('update', { skipLocked: true })
  const rows = await db
    .update(jobs)
    .set({
      status: 'running',
      lockedAt: options.now,
      lockedBy: options.worker,
      attempts: sql`${jobs.attempts} + 1`,
    })
    .where(inArray(jobs.id, due))
    .returning()
  const row = rows[0]
  if (row === undefined) return undefined
  await db
    .update(documents)
    .set({ indexStatus: 'indexing' })
    .where(
      and(
        eq(documents.id, row.payload.document_id),
        eq(documents.currentRevision, row.payload.revision),
        isNull(documents.deletedAt),
      ),
    )
  return toJob(row)
}

/**
 * Says that a worker still holds the jobs it has: the time it took each is
 * set to now, from which another worker measures whether it stopped (the
 * lease). Answers the ids the worker still holds: one it no longer holds was
 * given away, and what the worker does for it from here is not kept.
 */
export async function renewJobs(
  db: Executor,
  options: { worker: string; ids: readonly string[]; now: Date },
): Promise<string[]> {
  if (options.ids.length === 0) return []
  const rows = await db
    .update(jobs)
    .set({ lockedAt: options.now })
    .where(
      and(
        inArray(jobs.id, [...options.ids]),
        eq(jobs.status, 'running'),
        eq(jobs.lockedBy, options.worker),
      ),
    )
    .returning({ id: jobs.id })
  return rows.map((row) => row.id)
}

const LOST = 'The worker that held the job stopped before the job ended'

/**
 * Gives back the jobs whose worker stopped saying it holds them: taken
 * before `staleBefore`, which is a lease past. One whose lost attempt was its
 * last is dead, and its document `failed`; each other is due again at once,
 * and its document waits again. Answers the jobs that were given back.
 *
 * Two workers may reap at once: the second waits for the rows the first
 * holds, and then finds them no longer running.
 */
export async function releaseStaleJobs(
  db: Executor,
  options: { staleBefore: Date; now: Date },
): Promise<JobRecord[]> {
  const stale = and(eq(jobs.status, 'running'), lt(jobs.lockedAt, options.staleBefore))
  const dead = await db
    .update(jobs)
    .set({
      status: 'dead',
      finishedAt: options.now,
      lockedAt: null,
      lockedBy: null,
      lastError: sql`coalesce(${jobs.lastError}, ${LOST})`,
    })
    .where(and(stale, gte(jobs.attempts, MAX_JOB_ATTEMPTS)))
    .returning()
  const back = await db
    .update(jobs)
    .set({
      status: 'pending',
      runAt: options.now,
      lockedAt: null,
      lockedBy: null,
      lastError: sql`coalesce(${jobs.lastError}, ${LOST})`,
    })
    .where(stale)
    .returning()
  const given = [...dead.map(toJob), ...back.map(toJob)]
  for (const job of given) {
    await putDocumentBack(db, job.payload, job.status === 'dead' ? 'failed' : 'pending')
  }
  return given
}

/** What a worker ends a job it holds with. */
export type JobOutcome =
  /** The work is done. `indexed` when the rows of the revision were written, which the store and this change write in one transaction. */
  | { readonly kind: 'done'; readonly indexed: boolean }
  /** The attempt failed and others remain: the job waits out its backoff. */
  | { readonly kind: 'retry'; readonly error: string; readonly runAt: Date }
  /** The attempt failed and none remains. */
  | { readonly kind: 'dead'; readonly error: string }
  /** The worker stops and gives the job back as it took it: its attempt is not spent. */
  | { readonly kind: 'released' }

/**
 * Ends a job a worker holds, as `outcome` says, and sets the state of its
 * document (FR-I2). Answers whether the worker still held it: `false` when
 * the job was given away meanwhile, and then nothing was written, so the
 * caller rolls back whatever else it wrote for the job. In the transaction of
 * the caller.
 */
export async function finishJob(
  db: Executor,
  held: { id: string; worker: string },
  outcome: JobOutcome,
  now: Date,
): Promise<boolean> {
  const ended =
    outcome.kind === 'done'
      ? {
          status: 'done' as const,
          finishedAt: now,
          lockedAt: null,
          lockedBy: null,
          lastError: null,
        }
      : outcome.kind === 'dead'
        ? {
            status: 'dead' as const,
            finishedAt: now,
            lockedAt: null,
            lockedBy: null,
            lastError: outcome.error,
          }
        : outcome.kind === 'retry'
          ? {
              status: 'pending' as const,
              runAt: outcome.runAt,
              finishedAt: null,
              lockedAt: null,
              lockedBy: null,
              lastError: outcome.error,
            }
          : {
              status: 'pending' as const,
              runAt: now,
              // The attempt is given back: a worker that stops is no failure of the job.
              attempts: sql`greatest(${jobs.attempts} - 1, 0)`,
              finishedAt: null,
              lockedAt: null,
              lockedBy: null,
            }
  const rows = await db.update(jobs).set(ended).where(heldBy(held.id, held.worker)).returning()
  const row = rows[0]
  if (row === undefined) return false
  if (outcome.kind === 'done' && outcome.indexed) {
    await db
      .update(documents)
      .set({ indexStatus: 'indexed', indexedRevision: row.payload.revision })
      .where(eq(documents.id, row.payload.document_id))
  } else if (outcome.kind === 'done') {
    // Nothing was written, so the document is deleted or has left the revision. One that has left it shows the state of its newer job already, and is left alone; one that is deleted is no longer being indexed, and must not say so for as long as it stays deleted.
    await putDocumentBack(db, row.payload, 'pending')
  } else if (outcome.kind === 'dead') {
    await putDocumentBack(db, row.payload, 'failed')
  } else if (outcome.kind === 'retry' || outcome.kind === 'released') {
    await putDocumentBack(db, row.payload, 'pending')
  }
  return true
}

/**
 * Puts the document of a job back among those that wait for the indexer, or
 * marks it failed. Only a document that is at the revision of the job and
 * shows `indexing`: one that was written meanwhile waits for the job of its
 * new revision already. A deleted document is set too: nothing holds its job
 * any more, and the deletion changed only `deleted_at`, so `indexing` would
 * otherwise stay for as long as the document is deleted.
 */
async function putDocumentBack(
  db: Executor,
  payload: IndexJobPayload,
  status: 'pending' | 'failed',
): Promise<void> {
  await db
    .update(documents)
    .set({ indexStatus: status })
    .where(
      and(
        eq(documents.id, payload.document_id),
        eq(documents.currentRevision, payload.revision),
        eq(documents.indexStatus, 'indexing'),
      ),
    )
}

/**
 * Puts a dead job back on the queue, as a new one: its attempts start again
 * and it is due at once, and its document waits again, deleted or not, since
 * the state of a document follows its job. Answers the job; `undefined` when
 * no dead job has the id. In the transaction of the caller.
 */
export async function retryDeadJob(
  db: Executor,
  options: { id: string; now: Date },
): Promise<JobRecord | undefined> {
  const rows = await db
    .update(jobs)
    .set({ status: 'pending', attempts: 0, runAt: options.now, finishedAt: null })
    .where(and(eq(jobs.id, options.id), eq(jobs.status, 'dead')))
    .returning()
  const row = rows[0]
  if (row === undefined) return undefined
  await db
    .update(documents)
    .set({ indexStatus: 'pending' })
    .where(
      and(
        eq(documents.id, row.payload.document_id),
        eq(documents.currentRevision, row.payload.revision),
        eq(documents.indexStatus, 'failed'),
      ),
    )
  return toJob(row)
}

/** What a page of the list of jobs asks. */
export interface JobListPage {
  readonly status?: JobStatus
  readonly documentId?: string
  /** The page starts after the job with this id. */
  readonly before?: string
  readonly limit: number
}

/** A page of the list of jobs, and whether another page follows it. */
export interface JobListResult {
  /** At most `limit` jobs. */
  readonly jobs: JobRecord[]
  readonly more: boolean
}

/**
 * The jobs of a page, the most recently created first: a UUIDv7 orders the
 * identifiers by creation. At most `limit` jobs; `more` says whether another
 * page follows, which is read with one job more than the page and is not
 * returned.
 */
export async function listJobs(db: Executor, page: JobListPage): Promise<JobListResult> {
  const conditions = [
    page.status === undefined ? undefined : eq(jobs.status, page.status),
    page.documentId === undefined
      ? undefined
      : sql`${jobs.payload}->>'document_id' = ${page.documentId}`,
    page.before === undefined ? undefined : lt(jobs.id, page.before),
  ]
  const rows = await db
    .select()
    .from(jobs)
    .where(and(...conditions.filter((condition) => condition !== undefined)))
    .orderBy(desc(jobs.id))
    .limit(page.limit + 1)
  return { jobs: rows.slice(0, page.limit).map(toJob), more: rows.length > page.limit }
}

/**
 * When the oldest job that is due was put on the queue: `pending`, with its
 * time come, and no worker taking it. How long that job has waited is the lag
 * of the queue (FR-O1). `undefined` when no job is due: a job that waits out
 * its backoff, or that a worker holds, is not waiting for a worker.
 */
export async function oldestDueJob(db: Executor, now: Date): Promise<JobRecord | undefined> {
  const rows = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.status, 'pending'), lte(jobs.runAt, now)))
    .orderBy(asc(jobs.runAt), asc(jobs.id))
    .limit(1)
  return rows[0] === undefined ? undefined : toJob(rows[0])
}

/**
 * For how many whole seconds the oldest job due for a worker has waited: the
 * lag of the queue, which readiness reads (FR-O1). `undefined` when no job is
 * due, so that a queue that is empty or up to date is not lagging.
 */
export async function queueLagSeconds(db: Executor, now: Date): Promise<number | undefined> {
  const job = await oldestDueJob(db, now)
  return job === undefined
    ? undefined
    : Math.max(0, Math.floor((now.getTime() - job.runAt.getTime()) / 1000))
}
