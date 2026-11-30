import type { Logger } from 'pino'
import type { VersioningState } from './blob/s3'

export type CheckName = 'database' | 'object store' | 'queue'

/** What one dependency check found. It is sent to any caller, so it names nothing internal. */
export interface CheckReport {
  name: CheckName
  ok: boolean
  duration_ms: number
  /** Why the check is not ok, as a short code such as `ECONNREFUSED` or `NotFound`. */
  detail: string | undefined
  versioning: VersioningState | undefined
  /** For the queue (R1.9): how long the oldest job due for a worker has waited, in whole seconds. Left out when no job is due. */
  waiting_seconds?: number
}

export interface ReadinessReport {
  status: 'ok' | 'unavailable'
  checks: CheckReport[]
}

export interface Readiness {
  check(): Promise<ReadinessReport>
}

export interface ReadinessDependencies {
  /** Resolves when a query can be run, rejects otherwise. */
  database: { ping(): Promise<void> }
  /** Resolves with the bucket's settings, rejects when the bucket cannot be reached. */
  objectStore: { describeBucket(): Promise<{ versioning: VersioningState }> }
  /**
   * The queue (FR-O1; R1.9): resolves with how many seconds the oldest job
   * due for a worker has waited, or with `undefined` when no job is due. Left
   * out by a process that does not ask. The queue is not ready when a job has
   * waited longer than `maxLagSeconds`.
   */
  queue?: { waitingSeconds(): Promise<number | undefined>; maxLagSeconds: number }
  /** From `S3_REQUIRE_VERSIONING`. */
  requireVersioning: boolean
  /** Receives the full error of a failed check. The response carries only its code. */
  logger: Logger
}

interface ProbeResult {
  /** `false` when the dependency answered but is not fit to serve, such as an unversioned bucket. */
  ready: boolean
  detail?: string
  versioning?: VersioningState
  waitingSeconds?: number
}

interface ProbeOutcome {
  report: CheckReport
  error: unknown
}

const CODE = /^[A-Z][A-Z0-9_]{0,39}$/

/**
 * A short code for what went wrong: a connection error (`ECONNREFUSED`), an
 * SQLSTATE (`28P01`), or the error's name (`NotFound`). Messages are not used;
 * they can contain host names and bucket names.
 */
function failureCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'Error'
  const record = error as { name?: unknown; code?: unknown; cause?: unknown }
  const cause = typeof record.cause === 'object' && record.cause !== null ? record.cause : undefined
  const code = record.code ?? (cause as { code?: unknown } | undefined)?.code
  if (typeof code === 'string' && CODE.test(code)) return code
  return typeof record.name === 'string' && record.name !== '' ? record.name : 'Error'
}

async function run(name: CheckName, probe: () => Promise<ProbeResult>): Promise<ProbeOutcome> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  try {
    const found = await probe()
    return {
      error: undefined,
      report: {
        name,
        ok: found.ready,
        duration_ms: elapsed(),
        detail: found.detail,
        versioning: found.versioning,
        ...(found.waitingSeconds === undefined ? {} : { waiting_seconds: found.waitingSeconds }),
      },
    }
  } catch (error) {
    return {
      error,
      report: {
        name,
        ok: false,
        duration_ms: elapsed(),
        detail: failureCode(error),
        versioning: undefined,
      },
    }
  }
}

/**
 * Answers `/readyz`: can this process serve requests right now? Each
 * dependency is checked on every call; nothing is cached.
 *
 * The queue is a dependency since R1.9: a document is not findable until a
 * worker has indexed it, so a queue that no worker empties is a service that
 * cannot serve what was written to it. A job that waits out its backoff, or
 * that a worker holds, is not waiting for a worker, and does not count.
 */
export function createReadiness(deps: ReadinessDependencies): Readiness {
  const lastReported = new Map<CheckName, string>()

  const reportFailure = ({ report, error }: ProbeOutcome) => {
    // Probes arrive every few seconds. A failure is logged when it first appears and when it changes.
    const key = report.detail ?? ''
    if (lastReported.get(report.name) === key) return
    lastReported.set(report.name, key)
    deps.logger.warn(
      { check: report.name, detail: report.detail, err: error },
      'readiness check failed',
    )
  }

  return {
    async check(): Promise<ReadinessReport> {
      const queue = deps.queue
      const [database, objectStore, jobs] = await Promise.all([
        run('database', async () => {
          await deps.database.ping()
          return { ready: true }
        }),
        run('object store', async () => {
          const { versioning } = await deps.objectStore.describeBucket()
          const ready = !deps.requireVersioning || versioning === 'Enabled'
          return {
            ready,
            versioning,
            detail: ready
              ? undefined
              : `Bucket versioning is required by configuration, but the bucket reports "${versioning}".`,
          }
        }),
        queue === undefined
          ? Promise.resolve(undefined)
          : run('queue', async () => {
              const waiting = await queue.waitingSeconds()
              if (waiting === undefined) return { ready: true }
              const ready = waiting <= queue.maxLagSeconds
              return {
                ready,
                waitingSeconds: waiting,
                detail: ready
                  ? undefined
                  : `The oldest job waiting for a worker has waited ${waiting} s, more than the ${queue.maxLagSeconds} s allowed.`,
              }
            }),
      ])
      for (const outcome of [database, objectStore, jobs]) {
        if (outcome === undefined) continue
        if (!outcome.report.ok) reportFailure(outcome)
        else lastReported.delete(outcome.report.name)
      }
      const checks = [
        database.report,
        objectStore.report,
        ...(jobs === undefined ? [] : [jobs.report]),
      ]
      return {
        status: checks.every((check) => check.ok) ? 'ok' : 'unavailable',
        checks,
      }
    },
  }
}
