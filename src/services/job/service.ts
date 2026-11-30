import type { Principal } from '../../domain/auth/principal'
import { DEFAULT_PAGE_SIZE } from '../../domain/documents'
import {
  type JobPage,
  type JobStatus,
  type JobView,
  jobCursorAfter,
  jobInCursor,
  MAX_JOB_ATTEMPTS,
  NOT_A_JOB_CURSOR,
} from '../../domain/jobs'
import { problems } from '../../domain/problems'
import { auditEventFrom, recordAuditEvent } from '../../storage/db/audit'
import type { Database } from '../../storage/db/index'
import { findJob, type JobRecord, listJobs, retryDeadJob } from '../../storage/db/jobs'

/**
 * The jobs of the queue as administrators see them (prd.md, FR-I1;
 * architecture.md, section 9.3): the list, one job, and putting a dead job
 * back on the queue. The worker that takes and ends jobs is
 * `src/indexing/worker.ts`.
 */

export interface JobListRequest {
  readonly status?: JobStatus
  readonly documentId?: string
  /** The cursor of the page before, as the answer gave it. */
  readonly cursor?: string
  /** How many jobs a page holds; the default of the service when left out. */
  readonly limit?: number
}

export interface JobService {
  /**
   * A page of jobs, the most recently created first. A cursor this service
   * did not give is a 400 about `query.cursor`.
   */
  list(request: JobListRequest): Promise<JobPage>
  /** The job that has the id. */
  get(id: string): Promise<JobView | undefined>
  /**
   * Puts a dead job back on the queue, with its attempts counted again, and
   * records who did. `undefined` when no job has the id; `'not-dead'` when the
   * job is not dead, since a job that waits, runs or is done is not retried.
   */
  retry(id: string, by: Principal, requestId: string): Promise<JobView | 'not-dead' | undefined>
}

export interface JobDependencies {
  database: Database
  /** The time now. A test passes its own. */
  now?: () => Date
}

function toView(record: JobRecord): JobView {
  return {
    id: record.id,
    type: record.type,
    status: record.status,
    attempts: record.attempts,
    max_attempts: MAX_JOB_ATTEMPTS,
    document_id: record.payload.document_id,
    revision: record.payload.revision,
    created_at: record.createdAt.toISOString(),
    run_at: record.runAt.toISOString(),
    locked_at: record.lockedAt?.toISOString() ?? null,
    locked_by: record.lockedBy,
    finished_at: record.finishedAt?.toISOString() ?? null,
    last_error: record.lastError,
  }
}

export function createJobService(deps: JobDependencies): JobService {
  const now = deps.now ?? ((): Date => new Date())

  return {
    async list(request: JobListRequest): Promise<JobPage> {
      const before = request.cursor === undefined ? undefined : jobInCursor(request.cursor)
      if (request.cursor !== undefined && before === undefined) {
        throw problems.requestValidation([{ path: 'query.cursor', message: NOT_A_JOB_CURSOR }])
      }
      const limit = request.limit ?? DEFAULT_PAGE_SIZE
      const { jobs, more } = await listJobs(deps.database.db, {
        status: request.status,
        documentId: request.documentId,
        before,
        limit,
      })
      const last = jobs.at(-1)
      return {
        jobs: jobs.map(toView),
        next_cursor: more && last !== undefined ? jobCursorAfter(last.id) : null,
      }
    },

    async get(id: string): Promise<JobView | undefined> {
      const record = await findJob(deps.database.db, id)
      return record === undefined ? undefined : toView(record)
    },

    async retry(
      id: string,
      by: Principal,
      requestId: string,
    ): Promise<JobView | 'not-dead' | undefined> {
      // The job, and the event of who put it back, are written together.
      return deps.database.db.transaction(async (tx) => {
        const found = await findJob(tx, id)
        if (found === undefined) return undefined
        if (found.status !== 'dead') return 'not-dead'
        const record = await retryDeadJob(tx, { id, now: now() })
        // It was dead a moment ago in this transaction, so it is put back.
        if (record === undefined) return 'not-dead'
        await recordAuditEvent(tx, {
          ...auditEventFrom(by, requestId, 'job.retried', {
            job: {
              id: record.id,
              type: record.type,
              document_id: record.payload.document_id,
              revision: record.payload.revision,
            },
            // How many attempts it had when it died, since the count starts again.
            attempts: found.attempts,
            last_error: found.lastError,
          }),
        })
        return toView(record)
      })
    },
  }
}
