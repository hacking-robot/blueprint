import { z } from 'zod'
import { cursorOf, valueInCursor } from './cursor'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './documents'
import { requestExample } from './reference'

/**
 * What a job is (prd.md, FR-I1 and FR-O1; architecture.md, D-11 and section
 * 9.3): a unit of work on the queue, the rules of its states and of its
 * retries, and how the API shows it.
 */

/** The states of a job (D-11). A worker takes a `pending` job as `running`, and ends it `done`, or puts it back to wait out a backoff; after five failed attempts it is `dead`. */
export const jobStatuses = ['pending', 'running', 'done', 'dead'] as const
export type JobStatus = (typeof jobStatuses)[number]

/** The jobs the service puts on the queue. A document's indexing job carries the document and the revision to index. */
export type JobType = 'index'
export interface IndexJobPayload {
  document_id: string
  revision: number
}
export type JobPayload = IndexJobPayload

/** How many attempts a job gets before it is dead (D-11: a job that fails five times is parked as dead). */
export const MAX_JOB_ATTEMPTS = 5

/**
 * The seconds a job waits before the attempt after a failure, for each number
 * of failures so far: 5, 30, 120, 600. Exponential (D-11), and long enough
 * that a job survives a short outage of the object store or of the database
 * without ending dead.
 */
export const JOB_BACKOFF_SECONDS = [5, 30, 120, 600] as const

/**
 * How long a job waits before its next attempt, in milliseconds, after
 * `failed` attempts. Between half of the wait and the whole of it, at random,
 * so that jobs that failed together, by an outage, do not all retry together.
 */
export function backoffMs(failed: number, random: () => number = Math.random): number {
  const longest = JOB_BACKOFF_SECONDS.length
  const seconds =
    JOB_BACKOFF_SECONDS[Math.min(Math.max(failed, 1), longest) - 1] ?? JOB_BACKOFF_SECONDS[0]
  const fraction = Math.min(Math.max(random(), 0), 1)
  return Math.round(seconds * (0.5 + 0.5 * fraction) * 1000)
}

/** The most a worker keeps of why an attempt failed. An error can carry a long stack; the first characters say enough. */
export const MAX_ERROR_LENGTH = 1000

/**
 * Why an attempt failed, for `last_error`: the name and the message of the
 * error, on one line, cut to the length the store keeps.
 *
 * An error that wraps another, as its `cause`, is read as the one it wraps:
 * the query builder wraps the error of PostgreSQL in its own, whose message is
 * the text of the statement, and what the store said of it comes last, where
 * the length would cut it. The cause is the reason; the wrapper is where it
 * was caught.
 */
export function errorOf(error: unknown): string {
  let at = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    const cause = at instanceof Error ? at.cause : undefined
    if (!(cause instanceof Error) || cause === at) break
    at = cause
  }
  const text = at instanceof Error ? `${at.name}: ${at.message}` : String(at)
  return cut(text.replaceAll(/\s+/g, ' ').trim())
}

/** How many errors one may wrap before the first is read: a cause that leads in a circle ends the walk. */
const MAX_CAUSE_DEPTH = 16

/** `text` cut to the length the store keeps, with an ellipsis to say so. */
function cut(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text
}

// ---- What the API shows ----

/** A job as the API shows it (section 9.3). */
export const jobSchema = z
  .object({
    id: z.string().uuid(),
    type: z.literal('index'),
    status: z.enum(jobStatuses),
    attempts: z
      .number()
      .int()
      .describe('How many times a worker took the job, the attempt that runs included.'),
    max_attempts: z.number().int().describe('After this many failed attempts a job is dead.'),
    document_id: z.string().uuid().describe('The document the job indexes.'),
    revision: z.number().int().describe('The revision of the document the job indexes.'),
    created_at: z.iso.datetime().describe('When a write put the job on the queue.'),
    run_at: z.iso
      .datetime()
      .describe(
        'When a worker may take the job. Later than now while a retry waits out its backoff.',
      ),
    locked_at: z.iso
      .datetime()
      .nullable()
      .describe('When a worker took the job. Null while no worker holds it.'),
    locked_by: z
      .string()
      .nullable()
      .describe('The worker that holds the job. Null while none does.'),
    finished_at: z.iso
      .datetime()
      .nullable()
      .describe('When the job ended, done or dead. Null while it waits or runs.'),
    last_error: z
      .string()
      .nullable()
      .describe(
        'Why the last attempt failed. Kept while the job is retried and with a job that is dead; null once it is done.',
      ),
  })
  .meta({ ref: 'Job' })

export const jobListSchema = z
  .object({
    jobs: z.array(jobSchema),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        'What to send as cursor for the page after, when more jobs follow. Null after the last.',
      ),
  })
  .meta({ ref: 'JobList' })

export type JobView = z.infer<typeof jobSchema>

export interface JobPage {
  readonly jobs: readonly JobView[]
  /** The cursor of the page after; `null` after the last. */
  readonly next_cursor: string | null
}

// ---- The cursor ----

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The most a cursor may be long: the job of a page names one identifier. */
export const MAX_JOB_CURSOR_LENGTH = 256

/**
 * The cursor that names where a page ended: the last job of the page. Jobs
 * are listed the newest first by their identifiers, which a UUIDv7 makes an
 * order of creation.
 */
export function jobCursorAfter(id: string): string {
  return cursorOf({ id })
}

/**
 * The job a cursor says a page ended with; `undefined` when it is no cursor
 * of this service. A cursor is the client's to send back, so it is read as
 * anything a client could write, and one that names anything but an
 * identifier is refused rather than sent to the store.
 */
export function jobInCursor(cursor: string): string | undefined {
  const value = valueInCursor(cursor)
  if (value === undefined) return undefined
  const { id } = value
  return typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : undefined
}

// ---- What the service is asked ----

export const statusParameter = z
  .enum(jobStatuses)
  .optional()
  .describe('Only the jobs in this state. Every job when left out.')

export const documentParameter = z
  .string()
  .uuid()
  .optional()
  .describe('Only the jobs of one document, by its id.')

export const limitParameter = z.coerce
  .number()
  .int('must be a whole number')
  .min(1, 'must be 1 or more')
  .max(MAX_PAGE_SIZE, `may be at most ${MAX_PAGE_SIZE}`)
  .optional()
  .describe(
    `How many jobs to return. ${DEFAULT_PAGE_SIZE} when left out; ${MAX_PAGE_SIZE} at most.`,
  )

export const cursorParameter = z
  .string()
  .min(1, 'is empty')
  .max(MAX_JOB_CURSOR_LENGTH, `is longer than ${MAX_JOB_CURSOR_LENGTH} characters`)
  .optional()
  .describe(
    'Where a page ended, as the answer gave it in next_cursor. The next page starts after the last job of that one. A first page sends none.',
  )

/** Everything `GET /v1/jobs` reads. A parameter it does not name is refused. */
export const listJobsQuery = z.strictObject({
  status: statusParameter,
  document_id: documentParameter,
  limit: limitParameter,
  cursor: cursorParameter,
})

/** What the example of the list shows for each parameter. */
export interface ListJobsExamples {
  readonly status: JobStatus
  readonly document_id: string
  readonly limit: number
  readonly cursor: string
}

/** `GET /v1/jobs` as a route validates it, with an example on each parameter. */
export const listJobsQueryShowing = (examples: ListJobsExamples) =>
  z.strictObject({
    status: requestExample(statusParameter, examples.status),
    document_id: requestExample(documentParameter, examples.document_id),
    limit: requestExample(limitParameter, examples.limit),
    cursor: requestExample(cursorParameter, examples.cursor),
  })

export const NOT_A_JOB_CURSOR =
  'is not a cursor this service gave. Send the next_cursor of an answer as it is'
