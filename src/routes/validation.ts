import type { Hook } from '@hono/standard-validator'
import type { MiddlewareHandler, ValidationTargets } from 'hono'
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
    // Hono names the body's target `json`. Callers see `body`.
    const root = target === 'json' ? 'body' : target
    const issues: ProblemIssue[] = result.error.map((issue) => ({
      path: [root, ...(issue.path ?? []).map(String)].join('.'),
      message: issue.message,
    }))
    return problemResponse(problems.requestValidation(issues), {
      requestId: c.get('requestId'),
      instance: c.req.path,
    })
  }
}

const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\b/
const WITHOUT_BODY = new Set(['GET', 'HEAD', 'OPTIONS'])

/** For a route that reads a body: anything but JSON is refused before the body is parsed. */
export function jsonOnly(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (WITHOUT_BODY.has(c.req.method)) return await next()
    if (!JSON_TYPE.test(c.req.header('Content-Type') ?? '')) throw problems.unsupportedMediaType()
    await next()
  }
}
