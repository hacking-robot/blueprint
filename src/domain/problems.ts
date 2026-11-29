import { HTTPException } from 'hono/http-exception'
import { PROBLEM_TYPE_BASE } from './service'

/** Kinds of problem the API reports. Each has one stable `type` URI. */
export const problemTypes = {
  requestValidation: 'request-validation',
  validation: 'validation',
  notFound: 'not-found',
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

  notFound: (what: string) =>
    new Problem({
      status: 404,
      type: problemTypes.notFound,
      title: 'Not found',
      detail: `No ${what} exists at this path or identifier.`,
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

/**
 * Turns anything a handler threw into the problem the client receives. A
 * `Problem` is passed through; any other error becomes an internal problem.
 */
export function toProblem(error: unknown): Problem {
  if (error instanceof Problem) return error
  if (error instanceof HTTPException && error.cause instanceof Problem) return error.cause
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
