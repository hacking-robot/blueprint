import type { Principal } from '../../src/domain/auth/principal'
import {
  type JobPage,
  type JobStatus,
  type JobView,
  jobCursorAfter,
  jobInCursor,
  MAX_JOB_ATTEMPTS,
  NOT_A_JOB_CURSOR,
} from '../../src/domain/jobs'
import { problems } from '../../src/domain/problems'
import { EXAMPLES } from '../../src/routes/openapi'
import type { JobListRequest, JobService } from '../../src/services/job/service'

/** A retry as the stand-in was asked to make it. */
export interface AskedRetry {
  readonly id: string
  readonly by: Principal
  readonly requestId: string
}

export interface FakeJobs {
  service: JobService
  /** The jobs the stand-in holds, the most recently created first as the list answers. */
  jobs: JobView[]
  /** The clock of the stand-in: what `created_at` and `run_at` a retry gets. */
  now: Date
  /** Every retry the stand-in was asked for. */
  retries: AskedRetry[]
  /** How many times the stand-in was asked for a list, a job or a retry. */
  calls: { list: JobListRequest[]; get: string[]; retry: string[] }
}

/**
 * A stand-in for the service of jobs, which holds jobs in memory: the done
 * job of the examples and the dead one unless a test gives others. It applies
 * the rules of the list as the real service does: the filters, the order by
 * creation, the page after a cursor, and what may be retried.
 */
export function fakeJobService(
  initial: readonly JobView[] = [EXAMPLES.job, EXAMPLES.deadJob],
): FakeJobs {
  const fake: FakeJobs = {
    jobs: [...initial],
    now: new Date('2026-11-29T20:41:02.000Z'),
    retries: [],
    calls: { list: [], get: [], retry: [] },
    service: {
      async list(request: JobListRequest): Promise<JobPage> {
        fake.calls.list.push(request)
        const before = request.cursor === undefined ? undefined : jobInCursor(request.cursor)
        if (request.cursor !== undefined && before === undefined) {
          throw problems.requestValidation([{ path: 'query.cursor', message: NOT_A_JOB_CURSOR }])
        }
        const limit = request.limit ?? 50
        const matching = fake.jobs.filter(
          (job) =>
            (request.status === undefined || job.status === request.status) &&
            (request.documentId === undefined || job.document_id === request.documentId) &&
            (before === undefined || job.id.toLowerCase() < before),
        )
        const page = matching.slice(0, limit)
        const last = page.at(-1)
        return {
          jobs: page,
          next_cursor:
            matching.length > limit && last !== undefined ? jobCursorAfter(last.id) : null,
        }
      },
      async get(id: string): Promise<JobView | undefined> {
        fake.calls.get.push(id)
        return fake.jobs.find((job) => job.id === id.toLowerCase())
      },
      async retry(
        id: string,
        by: Principal,
        requestId: string,
      ): Promise<JobView | 'not-dead' | undefined> {
        fake.calls.retry.push(id)
        const at = fake.jobs.findIndex((job) => job.id === id.toLowerCase())
        const found = fake.jobs[at]
        if (found === undefined) return undefined
        if (found.status !== 'dead') return 'not-dead'
        const retried: JobView = {
          ...found,
          status: 'pending',
          attempts: 0,
          max_attempts: MAX_JOB_ATTEMPTS,
          run_at: fake.now.toISOString(),
          locked_at: null,
          locked_by: null,
          finished_at: null,
        }
        fake.jobs[at] = retried
        fake.retries.push({ id: found.id, by, requestId })
        return retried
      },
    },
  }
  return fake
}

/** A job as the stand-in holds it, with what a test names and the rest as a job that waits. */
export function aJob(
  fields: Partial<JobView> & Pick<JobView, 'id' | 'document_id'>,
  status: JobStatus = 'pending',
): JobView {
  return {
    type: 'index',
    status,
    attempts: 0,
    max_attempts: MAX_JOB_ATTEMPTS,
    revision: 1,
    created_at: '2026-11-29T20:50:00.000Z',
    run_at: '2026-11-29T20:50:00.000Z',
    locked_at: null,
    locked_by: null,
    finished_at: null,
    last_error: null,
    ...fields,
  }
}
