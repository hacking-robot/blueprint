import type { Hook } from '@hono/standard-validator'
import type { Context, MiddlewareHandler, ValidationTargets } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppEnv } from '../domain/http'
import { type ProblemIssue, problemResponse, problems } from '../domain/problems'

/**
 * The issues of a request that does not match the API schema, as the API
 * reports them: one per field, each named from where the value was
 * (`query.limit`, `prd.initiative`). Hono names the body's target `json`;
 * callers see `body`.
 */
export function requestIssues(
  issues: readonly { path?: readonly unknown[]; message: string }[],
  target: keyof ValidationTargets,
): ProblemIssue[] {
  const root = target === 'json' ? 'body' : target
  return issues.map((issue) => ({
    path: [root, ...(issue.path ?? []).map(String)].join('.'),
    message: issue.message,
  }))
}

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
    return problemResponse(problems.requestValidation(requestIssues(result.error, target)), {
      requestId: c.get('requestId'),
      instance: c.req.path,
    })
  }
}

export const SENT_TOO_OFTEN = 'was sent more than once. Send it once'

/**
 * For a route whose query has parameters that may be sent more than once,
 * which `mayRepeat` names: every other parameter is read once, and one that
 * was sent more than once is refused in so many words. Read from the URL
 * before the query is validated, since Hono hands such a parameter over as an
 * array, which a schema that reads one value can only report as a value of
 * the wrong kind.
 */
export function sentOnce(mayRepeat: readonly string[]): MiddlewareHandler<AppEnv> {
  const repeatable = new Set(mayRepeat)
  return async (c, next) => {
    const sent = new Map<string, number>()
    for (const name of new URL(c.req.url).searchParams.keys()) {
      sent.set(name, (sent.get(name) ?? 0) + 1)
    }
    const twice = [...sent].filter(([name, times]) => times > 1 && !repeatable.has(name))
    if (twice.length > 0) {
      throw problems.requestValidation(
        twice.map(([name]) => ({ path: `query.${name}`, message: SENT_TOO_OFTEN })),
      )
    }
    await next()
  }
}

// The names of media types are case-insensitive (RFC 9110, section 8.3.1): a client may send `Multipart/Form-Data` or `Application/JSON`.
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\b/i
const MULTIPART_TYPE = /^multipart\/form-data\b/i
const WITHOUT_BODY = new Set(['GET', 'HEAD', 'OPTIONS'])

/** For a route that reads a body: anything but JSON is refused before the body is parsed. */
export function jsonOnly(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (WITHOUT_BODY.has(c.req.method)) return await next()
    if (!JSON_TYPE.test(c.req.header('Content-Type') ?? '')) {
      throw problems.unsupportedMediaType()
    }
    await next()
  }
}

/** How a document may be sent. */
export const DOCUMENT_MEDIA_TYPES =
  'Send the document as JSON, with a Content-Type of application/json, or as multipart/form-data.'

/** For a route that reads a body that is JSON or multipart: anything else is refused before the body is parsed. */
export function jsonOrMultipart(detail = DOCUMENT_MEDIA_TYPES): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const type = c.req.header('Content-Type') ?? ''
    if (!JSON_TYPE.test(type) && !MULTIPART_TYPE.test(type)) {
      throw problems.unsupportedMediaType(detail)
    }
    await next()
  }
}

export const isMultipart = (c: Context<AppEnv>): boolean =>
  MULTIPART_TYPE.test(c.req.header('Content-Type') ?? '')

/**
 * For the routes that read a body: a body over `maxSize` is refused with
 * problem details before it is buffered (D-02). One that declares its length
 * is refused from the declaration alone; one that does not is read up to the
 * limit and no further.
 *
 * `Bun.serve` has a limit of its own above this one. A body over that is
 * answered by Bun with a 413 and no body, so this one comes first wherever
 * the application reads a body.
 */
export function bodyWithin(maxSize: number): MiddlewareHandler<AppEnv> {
  return bodyLimit({
    maxSize,
    onError: () => {
      throw problems.payloadTooLarge(
        `The request body is larger than the ${maxSize} bytes the service reads`,
      )
    },
  })
}
