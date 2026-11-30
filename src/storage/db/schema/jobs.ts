import { sql } from 'drizzle-orm'
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { type IndexJobPayload, jobStatuses } from '../../../domain/jobs'

/** The states of a job (D-11). A worker claims a `pending` job as `running`; it ends `done`, or `dead` after five failed attempts (R1.9). */
export type JobStatus = (typeof jobStatuses)[number]

/**
 * The queue: a row is a unit of work a worker claims with
 * `FOR UPDATE SKIP LOCKED` (D-11). A document's indexing job is committed in
 * the same transaction as its version, so that no acknowledged version is
 * ever left without one, and a crash before the commit leaves neither.
 *
 * `attempts` is counted when a worker takes the job, so that the attempt of a
 * worker that dies is not lost. `run_at` is when a worker may take the job:
 * the moment it is queued, and later while a retry waits out its backoff.
 * `last_error` is why the last attempt failed, kept with a job that is dead
 * so that the cause can be read.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<IndexJobPayload>().notNull(),
    status: text('status', { enum: jobStatuses }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** When a worker may take the job. Later than now while a retry waits out its backoff. */
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    /** When a worker took the job, and which one. Null while no worker holds it. */
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: text('locked_by'),
    /** Why the last attempt failed. Kept with a job that is dead, so that the cause can be read. */
    lastError: text('last_error'),
    /** When the job was put on the queue. */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the job ended, done or dead. Null while it waits or runs. */
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    // What a worker asks for: the pending jobs whose time has come, oldest first. It also serves the lag of the queue.
    index('jobs_pending_idx').on(table.status, table.runAt),
    // The jobs of one document, which the list of jobs can be asked for. Done jobs are never deleted, so the table only grows.
    index('jobs_document_idx').on(sql`(${table.payload}->>'document_id')`),
  ],
)
