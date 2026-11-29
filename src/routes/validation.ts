import type { Hook } from '@hono/standard-validator'
import type { ValidationTargets } from 'hono'
import type { AppEnv } from '../domain/http'
import type { ProblemIssue } from '../domain/problems'
import { problemResponse, problems } from '../domain/problems'

/**
 * Hook for hono-openapi's `validator`. Without it a failed validation returns
 * Hono's own `{ success, error, data }` body; this returns problem details
 * instead, with one issue per field.
 */
export function onInvalid<T, P extends string, Target extends keyof ValidationTargets>(
  target: Target,
): Hook<T, AppEnv, P, Target> {
  return (result, c) => {
    if (result.success) return
    const issues: ProblemIssue[] = result.error.map((issue) => ({
      path: [target, ...(issue.path ?? []).map(String)].join('.'),
      message: issue.message,
    }))
    return problemResponse(problems.requestValidation(issues), {
      requestId: c.get('requestId'),
      instance: c.req.path,
    })
  }
}
