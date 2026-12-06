/**
 * A `fetch` for a test. It records what it was asked, in order, and answers
 * from a function: a `Response`, a thrown error for an API that does not
 * answer, or a value the caller changes between two calls.
 */
import type { PortalFetch } from '../../src/fetch'

export interface Asked {
  readonly url: string
  readonly method: string
  readonly redirect: RequestRedirect
  /** The headers as they were sent, by name in lower case. */
  readonly headers: Record<string, string>
  /** What was given to `fetch` after the request itself. */
  readonly init: RequestInit | undefined
}

export type Answer = (
  request: Request,
  init: RequestInit | undefined,
) => Response | Promise<Response>

export interface FakeFetch {
  readonly fetch: PortalFetch
  /** What was asked, in order. */
  readonly asked: Asked[]
  /** Changes what it answers from now on. */
  answerWith(answer: Answer): void
}

/**
 * `base`: where a page that asks by a relative address is, as a browser knows it from its
 * document. Without one, happy-dom refuses a relative address.
 */
export function fakeFetch(first: Answer, base = 'http://localhost'): FakeFetch {
  let answer = first
  const asked: Asked[] = []
  const fetch: PortalFetch = async (input, init) => {
    const request = new Request(
      input instanceof Request ? input : new URL(String(input), base).href,
      init,
    )
    const headers: Record<string, string> = {}
    // By name in lower case, as the API reads them. Under happy-dom `Headers` keeps the case they were sent in.
    for (const [name, value] of request.headers) headers[name.toLowerCase()] = value
    asked.push({
      url: request.url,
      method: request.method,
      redirect: request.redirect,
      headers,
      init,
    })
    return await answer(request, init)
  }
  return {
    fetch,
    asked,
    answerWith(next: Answer) {
      answer = next
    },
  }
}

/** The problem details document of the API for a refusal (RFC 9457), as `problemResponse` writes it. */
export function problem(
  status: number,
  options: {
    readonly type?: string
    readonly title?: string
    readonly detail?: string
    readonly requestId?: string
    readonly retryAfter?: string
  } = {},
): Response {
  const type = options.type ?? 'about:blank'
  const title = options.title ?? (status === 401 ? 'Unauthorized' : 'A refusal')
  const requestId = options.requestId ?? `req-${status}`
  return new Response(
    JSON.stringify({
      type,
      title,
      status,
      ...(options.detail === undefined ? {} : { detail: options.detail }),
      request_id: requestId,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/problem+json',
        'X-Request-Id': requestId,
        ...(options.retryAfter === undefined ? {} : { 'Retry-After': options.retryAfter }),
      },
    },
  )
}

/**
 * What the browser's `fetch` answers when it is told to follow no redirection
 * and the server sends one: an opaque answer, with no status, no header and no
 * body (measured in Chrome 158 on 2026-12-05, for a 301, a 302, a 307 and a
 * 308, to the same origin and to another). A `Response` cannot be made without
 * a status, so one is made to read as that.
 */
export function opaqueredirect(): Response {
  const response = new Response(null)
  for (const [name, value] of [
    ['type', 'opaqueredirect'],
    ['status', 0],
    ['ok', false],
  ] as const) {
    Object.defineProperty(response, name, { value })
  }
  return response
}

/** Every scope the API knows, as an account of a person holds them. */
export const EVERY_SCOPE = [
  'docs:read',
  'docs:write',
  'docs:delete',
  'assets:write',
  'search',
  'collections:admin',
  'admin',
] as const

/** The answer of `GET /v1/whoami` for an account of a person. */
export function principal(name = 'alice', scopes: readonly string[] = EVERY_SCOPE): Response {
  return Response.json({ kind: 'human', name, scopes })
}
