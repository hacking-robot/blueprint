import { HTTPException } from 'hono/http-exception'
import { PROBLEM_TYPE_BASE, SERVICE_NAME } from './service'

/** Kinds of problem the API reports. Each has one stable `type` URI. */
export const problemTypes = {
  requestValidation: 'request-validation',
  validation: 'validation',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not-found',
  conflict: 'conflict',
  /** The `If-Match` of a write names another revision than the current one (FR-X3). */
  preconditionFailed: 'precondition-failed',
  unsupportedMediaType: 'unsupported-media-type',
  payloadTooLarge: 'payload-too-large',
  timeout: 'request-timeout',
  internal: 'internal',
} as const

export type ProblemType = (typeof problemTypes)[keyof typeof problemTypes]

export function problemTypeUri(type: ProblemType): string {
  return `${PROBLEM_TYPE_BASE}${type}`
}

export interface ProblemIssue {
  /** Path of the value, for example `query.limit` or `prd.initiative`. */
  path: string
  message: string
  /** Position in the stored file, for an issue found in a document header. */
  line?: number
  column?: number
}

interface ProblemInit {
  status: number
  type: ProblemType
  title: string
  detail?: string
  issues?: readonly ProblemIssue[]
  /** Extra response headers, such as `Retry-After`. */
  headers?: Record<string, string>
}

/** An error that is reported to the client as an RFC 9457 problem details document. */
export class Problem extends Error {
  readonly status: number
  readonly type: ProblemType
  readonly title: string
  readonly detail: string | undefined
  readonly issues: readonly ProblemIssue[] | undefined
  readonly headers: Record<string, string> | undefined

  constructor(init: ProblemInit) {
    super(init.title)
    this.name = 'Problem'
    this.status = init.status
    this.type = init.type
    this.title = init.title
    this.detail = init.detail
    this.issues = init.issues
    this.headers = init.headers
  }

  get typeUri(): string {
    return problemTypeUri(this.type)
  }
}

/** The problems a handler raises. */
export const problems = {
  /** A query, path or JSON body that does not match the API schema. */
  requestValidation: (issues: readonly ProblemIssue[]) =>
    new Problem({
      status: 400,
      type: problemTypes.requestValidation,
      title: 'Request validation failed',
      detail: 'The request does not match the API schema.',
      issues,
    }),

  /** Content that is well formed but breaks a rule, such as a document header. */
  validation: (issues: readonly ProblemIssue[], detail?: string) =>
    new Problem({
      status: 422,
      type: problemTypes.validation,
      title: 'Validation failed',
      detail,
      issues,
    }),

  /** A document header that the service refuses (FR-H2): one issue per field, each with its place in the file. */
  headerValidation: (issues: readonly ProblemIssue[]) =>
    new Problem({
      status: 422,
      type: problemTypes.validation,
      title: 'Header validation failed',
      issues,
    }),

  notFound: (what: string) =>
    new Problem({
      status: 404,
      type: problemTypes.notFound,
      title: 'Not found',
      detail: `No ${what} exists at this path or identifier.`,
    }),

  /** No credentials, or credentials that are not recognised. */
  unauthorized: (detail: string) =>
    new Problem({
      status: 401,
      type: problemTypes.unauthorized,
      title: 'Unauthorized',
      detail,
      // A Bearer challenge, never a Basic one: a Basic challenge makes a browser open its
      // own sign-in prompt, and the portal has a sign-in page instead (ui.md, section 7.7).
      headers: { 'WWW-Authenticate': `Bearer realm="${SERVICE_NAME}"` },
    }),

  /** Credentials that are valid but do not allow this route. */
  forbidden: (scope: string, held: readonly string[]) =>
    new Problem({
      status: 403,
      type: problemTypes.forbidden,
      title: 'Forbidden',
      detail:
        held.length === 0
          ? `This route needs the scope "${scope}", which the caller does not have.`
          : `This route needs the scope "${scope}". The caller has: ${held.join(', ')}.`,
    }),

  /**
   * A service client that sets the status of a document to approved. Only a
   * person may approve (FR-U7), whatever the scopes of the client. The issue
   * names the field, with its place when the header is in a file.
   */
  approvalRefused: (issue: ProblemIssue) =>
    new Problem({
      status: 403,
      type: problemTypes.forbidden,
      title: 'Forbidden',
      detail:
        'Only a person can set the status of a document to approved. A service client cannot approve a document, whatever its scopes. Leave the status as it is, and ask a person to approve in the portal',
      issues: [issue],
    }),

  /** A name or path that is already taken by a live record. */
  conflict: (detail: string) =>
    new Problem({
      status: 409,
      type: problemTypes.conflict,
      title: 'Conflict',
      detail,
    }),

  /** The `If-Match` of a write does not hold the ETag of the current revision. The detail says which revision is current. */
  preconditionFailed: (detail: string) =>
    new Problem({
      status: 412,
      type: problemTypes.preconditionFailed,
      title: 'Precondition failed',
      detail,
    }),

  /** A body in a media type the route does not read. The detail says what to send. */
  unsupportedMediaType: (
    detail = 'Send the body as JSON, with a Content-Type of application/json.',
  ) =>
    new Problem({
      status: 415,
      type: problemTypes.unsupportedMediaType,
      title: 'Unsupported media type',
      detail,
    }),

  /** A request body, or a document, over a limit of the service. The detail names the limit. */
  payloadTooLarge: (detail: string) =>
    new Problem({
      status: 413,
      type: problemTypes.payloadTooLarge,
      title: 'Payload too large',
      detail,
    }),

  timeout: () =>
    new Problem({
      status: 503,
      type: problemTypes.timeout,
      title: 'Request timeout',
      detail: 'The request took longer than the service allows.',
    }),

  /** The message of the original error is logged and never sent. */
  internal: () =>
    new Problem({
      status: 500,
      type: problemTypes.internal,
      title: 'Internal server error',
    }),
} as const

/** The HTTP statuses Hono raises on its own that have a problem type of ours. */
const httpExceptionTypes: Partial<Record<number, ProblemType>> = {
  400: problemTypes.requestValidation,
  401: problemTypes.unauthorized,
  403: problemTypes.forbidden,
  404: problemTypes.notFound,
  409: problemTypes.conflict,
  412: problemTypes.preconditionFailed,
  415: problemTypes.unsupportedMediaType,
  413: problemTypes.payloadTooLarge,
}

/**
 * Turns anything a handler threw into the problem the client receives. A
 * `Problem` is passed through. An exception Hono raised itself, such as the
 * 400 for a body that is not valid JSON, keeps its status when a problem type
 * exists for it. Any other error becomes an internal problem, and its message
 * stays in the log.
 */
export function toProblem(error: unknown): Problem {
  if (error instanceof Problem) return error
  if (error instanceof HTTPException) {
    if (error.cause instanceof Problem) return error.cause
    const status = error.status
    const type = httpExceptionTypes[status]
    if (type !== undefined) {
      // A 400 of Hono's own is about the body as a whole, such as JSON that does not parse.
      return new Problem({
        status,
        type,
        title: error.message,
        ...(status === 400 ? { issues: [{ path: 'body', message: error.message }] } : {}),
      })
    }
  }
  return problems.internal()
}

/** The body of a problem details response, as an RFC 9457 object. */
export function problemBody(
  problem: Problem,
  options: { requestId?: string; instance?: string } = {},
) {
  return {
    type: problem.typeUri,
    title: problem.title,
    status: problem.status,
    ...(problem.detail === undefined ? {} : { detail: problem.detail }),
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(options.requestId === undefined ? {} : { request_id: options.requestId }),
    ...(problem.issues === undefined ? {} : { errors: [...problem.issues] }),
  }
}

/**
 * The problem as a response. When a handler throws, the request-ID middleware
 * never reaches the point where it sets its header, so the header is set here.
 */
export function problemResponse(
  problem: Problem,
  options: { requestId?: string; instance?: string } = {},
): Response {
  const headers = new Headers(problem.headers)
  headers.set('Content-Type', 'application/problem+json')
  if (options.requestId !== undefined) headers.set('X-Request-Id', options.requestId)
  return new Response(JSON.stringify(problemBody(problem, options)), {
    status: problem.status,
    headers,
  })
}
