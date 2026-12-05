/**
 * What the API answers when it refuses a request: a problem details document
 * (RFC 9457), `application/problem+json`, with the request id in its body and
 * in the header `X-Request-Id`. The client turns one into an error that
 * carries all of it (ui.md, section 13.3): the request id is what matches a
 * report to the logs of the service.
 */

/** One problem of the list a validation error comes with: a field, and what is wrong there. */
export interface ProblemItem {
  readonly path?: string
  readonly message: string
  readonly line?: number
  readonly column?: number
}

/** A problem details document of the API. */
export interface Problem {
  readonly type: string
  readonly title: string
  readonly status: number
  readonly detail?: string
  readonly instance?: string
  readonly request_id?: string
  readonly errors?: readonly ProblemItem[]
}

/** The document as an object, or `undefined` when it is not one. */
export function problemOf(value: unknown): Problem | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { type, title, status, detail, instance, request_id, errors } = value as Record<
    string,
    unknown
  >
  if (typeof type !== 'string' || typeof title !== 'string' || typeof status !== 'number') {
    return undefined
  }
  return {
    type,
    title,
    status,
    ...(typeof detail === 'string' ? { detail } : {}),
    ...(typeof instance === 'string' ? { instance } : {}),
    ...(typeof request_id === 'string' ? { request_id } : {}),
    ...(Array.isArray(errors) ? { errors: errors as ProblemItem[] } : {}),
  }
}

/** The API refused a request, and said why. */
export class ApiProblemError extends Error {
  override readonly name = 'ApiProblemError'
  readonly problem: Problem
  /** The id of the request in the logs of the service, from the header or from the document. */
  readonly requestId: string | undefined
  /** The seconds the API asks to wait, when it answers 429 (RFC 9110, 10.2.3). */
  readonly retryAfter: number | undefined

  constructor(
    problem: Problem,
    options: { readonly requestId?: string; readonly retryAfter?: string } = {},
  ) {
    super(problem.detail ?? problem.title)
    this.problem = problem
    this.requestId = options.requestId ?? problem.request_id
    const seconds = options.retryAfter === undefined ? Number.NaN : Number(options.retryAfter)
    this.retryAfter = Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
  }

  get status(): number {
    return this.problem.status
  }
}

/**
 * The API answered nothing. It is unreachable from where the portal is, or it
 * does not allow the origin of the portal to call it: in static hosting, that
 * is `PORTAL_ORIGINS` on the backend (ui.md, section 8).
 */
export class ApiUnreachableError extends Error {
  override readonly name = 'ApiUnreachableError'
  /** The origin the call was sent to. */
  readonly apiOrigin: string

  constructor(apiOrigin: string, options: { readonly cause?: unknown } = {}) {
    super(
      `The API did not answer at ${apiOrigin}: it is not running, or it does not allow the portal at this address to call it.`,
      options,
    )
    this.apiOrigin = apiOrigin
  }
}

/** The API answered, but not what its document says it answers. */
export class ApiProtocolError extends Error {
  override readonly name = 'ApiProtocolError'
  readonly status: number

  constructor(status: number, said: string) {
    super(`The API answered ${status}, and not what its document says: ${said}`)
    this.status = status
  }
}

/** The request id of an answer, as the API gives it. */
export function requestIdOf(response: Response): string | undefined {
  return response.headers.get('x-request-id') ?? undefined
}

/**
 * The problem document of an answer that refused the request. A status the API
 * documents always carries one; the two faults of the server that carry no
 * document (architecture.md, section 9) are made into one here, so that every
 * refusal is an `ApiProblemError`.
 */
export function refusalOf(
  response: Response,
  body: unknown,
  retryAfter: string | undefined = undefined,
): ApiProblemError {
  const problem =
    problemOf(body) ??
    ({
      type: 'about:blank',
      title: response.statusText || 'The API refused the request',
      status: response.status,
    } satisfies Problem)
  return new ApiProblemError(problem, {
    requestId: requestIdOf(response),
    ...(retryAfter === undefined ? {} : { retryAfter }),
  })
}
