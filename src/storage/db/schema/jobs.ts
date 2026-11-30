import { index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

/** The states of a job (D-11). The worker that moves a job between them arrives with R1.9; until then every job is `pending`. */
export const jobStatuses = ['pending', 'running', 'done', 'dead'] as const
export type JobStatus = (typeof jobStatuses)[number]

/**
 * The queue: a row is a unit of work a worker claims with
 * `FOR UPDATE SKIP LOCKED` (D-11). A document's indexing job is committed in
 * the same transaction as its version, so that no acknowledged version is
 * ever left without one, and a crash before the commit leaves neither.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status', { enum: jobStatuses }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** When a worker may take the job. Later than now while a retry waits out its backoff. */
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    /** When a worker took the job, and which one. Null while no worker holds it. */
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: text('locked_by'),
    /** Why the last attempt failed. Kept with a job that is dead, so that the cause can be read. */
    lastError: text('last_error'),
  },
  // What a worker asks for: the pending jobs whose time has come, oldest first.
  (table) => [index('jobs_pending_idx').on(table.status, table.runAt)],
)
