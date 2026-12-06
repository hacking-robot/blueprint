import { describe, expect, test } from 'bun:test'
import { createApiClient, ifMatch, type Principal, principalOf } from '../src/api/client'
import {
  ApiProblemError,
  ApiProtocolError,
  ApiRedirectedError,
  ApiUnreachableError,
} from '../src/api/problems'
import {
  type Answer,
  EVERY_SCOPE,
  fakeFetch,
  opaqueredirect,
  principal,
  problem,
} from './helpers/fake-fetch'

const ORIGIN = 'https://api.example'
const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='

const signedIn = () => ALICE

/** A client over a `fetch` that answers as given. */
function over(answer: Answer) {
  const wire = fakeFetch(answer)
  return {
    wire,
    client: createApiClient({ apiOrigin: ORIGIN, authorization: signedIn, fetch: wire.fetch }),
  }
}

describe('the client of the API', () => {
  test('reads a file with the fetch of the browser when it is given none of its own', async () => {
    const before = globalThis.fetch
    const asked: { url: string; init: RequestInit | undefined }[] = []
    const browser = async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      asked.push({ url: input instanceof Request ? input.url : new URL(String(input)).href, init })
      return new Response('%PDF-1.4 the file')
    }
    globalThis.fetch = browser as typeof fetch
    try {
      const client = createApiClient({ apiOrigin: ORIGIN, authorization: signedIn })
      const file = await client.file('/v1/documents/one/assets/spec.pdf')
      expect(await file.text()).toBe('%PDF-1.4 the file')
      expect(asked).toEqual([
        {
          url: `${ORIGIN}/v1/documents/one/assets/spec.pdf`,
          init: { redirect: 'manual', headers: { Authorization: ALICE } },
        },
      ])
    } finally {
      globalThis.fetch = before
    }
  })
  test('calls GET /v1/whoami at the origin of the API, with the credentials of the person signed in', async () => {
    const { wire, client } = over(() => principal('alice'))
    expect(await client.whoami()).toEqual({
      kind: 'human',
      name: 'alice',
      scopes: [...EVERY_SCOPE],
    })
    expect(wire.asked).toHaveLength(1)
    expect(wire.asked[0]).toMatchObject({
      url: `${ORIGIN}/v1/whoami`,
      method: 'GET',
      headers: { authorization: ALICE },
    })
  })

  test('follows no redirection, and so sends the credentials nowhere else', async () => {
    const { wire, client } = over(() => principal())
    await client.whoami()
    expect(wire.asked[0]?.redirect).toBe('manual')
  })

  test('sends no Authorization when nobody is signed in', async () => {
    const wire = fakeFetch(() => problem(401))
    const client = createApiClient({
      apiOrigin: ORIGIN,
      authorization: () => undefined,
      fetch: wire.fetch,
    })
    await client.whoami().catch(() => undefined)
    expect(wire.asked[0]?.headers.authorization).toBeUndefined()
  })

  test('sends the credentials it is given for a call, as the sign-in page checks them before keeping them', async () => {
    const { wire, client } = over(() => principal('bob'))
    expect(await client.whoami({ authorization: 'Basic Ym9iOnM=' })).toMatchObject({ name: 'bob' })
    expect(wire.asked[0]?.headers.authorization).toBe('Basic Ym9iOnM=')
  })

  test('reads the credentials at each call, so that a sign-out reaches the next one', async () => {
    let credentials: string | undefined = ALICE
    const wire = fakeFetch(() => principal())
    const client = createApiClient({
      apiOrigin: ORIGIN,
      authorization: () => credentials,
      fetch: wire.fetch,
    })
    await client.whoami()
    credentials = undefined
    await client.whoami()
    expect(wire.asked.map((asked) => asked.headers.authorization)).toEqual([ALICE, undefined])
  })

  test('throws what the API said of a refusal, with its request id', async () => {
    const { client } = over(() =>
      problem(403, {
        type: 'https://blueprint.example/problems/forbidden',
        title: 'Forbidden',
        detail: 'This route needs the docs:read scope.',
        requestId: 'req_7f3a',
      }),
    )
    let thrown: unknown
    try {
      await client.whoami()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiProblemError)
    const refusal = thrown as ApiProblemError
    expect(refusal.status).toBe(403)
    expect(refusal.message).toBe('This route needs the docs:read scope.')
    expect(refusal.requestId).toBe('req_7f3a')
    expect(refusal.problem.type).toBe('https://blueprint.example/problems/forbidden')
    expect(refusal.name).toBe('ApiProblemError')
    expect(refusal.retryAfter).toBeUndefined()
  })

  test('takes the request id from the document when the header has none', async () => {
    const { client } = over(
      () =>
        new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Not Found',
            status: 404,
            request_id: 'in-the-body',
          }),
          {
            status: 404,
            headers: { 'Content-Type': 'application/problem+json' },
          },
        ),
    )
    await expect(client.whoami()).rejects.toMatchObject({ status: 404, requestId: 'in-the-body' })
  })

  test('reads how long the API asks to wait when it answers 429', async () => {
    const { client } = over(() => problem(429, { retryAfter: '12' }))
    await expect(client.whoami()).rejects.toMatchObject({ status: 429, retryAfter: 12 })
    const { client: without } = over(() => problem(429))
    await expect(without.whoami()).rejects.toMatchObject({ status: 429, retryAfter: undefined })
  })

  test('reads Retry-After as the standard allows: a count of seconds in digits, and nothing else', async () => {
    // RFC 9110, 10.2.3: the field is a date or a count of seconds, and a recipient ignores it when it is neither.
    // Read with Number() until the third review, "5.7", "1e5" and "0x10" were seconds to wait, and an empty field was
    // 0: the sign-in page said it would try again in 0 seconds and did, at once.
    for (const retryAfter of ['0', '7', '2147483', '2592000']) {
      const { client } = over(() => problem(429, { retryAfter }))
      await expect(client.whoami(), retryAfter).rejects.toMatchObject({
        status: 429,
        retryAfter: Number(retryAfter),
      })
    }
    for (const retryAfter of ['', '5.7', '1e5', '0x10', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
      const { client } = over(() => problem(429, { retryAfter }))
      await expect(client.whoami(), JSON.stringify(retryAfter)).rejects.toMatchObject({
        status: 429,
        retryAfter: undefined,
      })
    }
  })

  test('names an API that sent the call elsewhere, and does not call that a refusal', async () => {
    // The client follows no redirection, and the browser then gives it an opaque answer: no status, no header and no
    // body (Chrome 158, 2026-12-05). Read as a refusal without a document until the third review, this was
    // "The API refused the request", with the status 0: it sends whoever reads a report to the logs of the API to
    // look for a refusal that is not there, where a server before the API, or an address answered with a move to
    // another, sent the call elsewhere.
    const { wire, client } = over(() => opaqueredirect())
    let thrown: unknown
    try {
      await client.whoami()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiRedirectedError)
    const redirected = thrown as ApiRedirectedError
    expect(redirected.name).toBe('ApiRedirectedError')
    expect(redirected.apiOrigin).toBe(ORIGIN)
    expect(redirected.message).toContain(ORIGIN)
    expect(thrown).not.toBeInstanceOf(ApiProblemError)
    expect(wire.asked[0]?.redirect).toBe('manual')
  })

  test('makes a refusal with no document into one, naming its status', async () => {
    // The two faults of the server that carry none: a body over its own limit (413), and a request not answered in time (503).
    // A `Response` made by hand has no reason phrase either, so the title is the client's own.
    for (const status of [413, 503]) {
      const { client } = over(() => new Response(null, { status }))
      await expect(client.whoami(), String(status)).rejects.toMatchObject({
        name: 'ApiProblemError',
        status,
        message: 'The API refused the request',
        problem: { type: 'about:blank', title: 'The API refused the request', status },
      })
    }
  })

  test('makes a refusal of no length into one, naming its status', async () => {
    // What a proxy answers with no page of its own: nothing, and the length says so. The client reads
    // nothing of it, and gives the refusal as nothing (openapi-fetch 0.17.0).
    const { client } = over(
      () =>
        new Response(null, {
          status: 502,
          statusText: 'Bad Gateway',
          headers: { 'Content-Length': '0' },
        }),
    )
    await expect(client.whoami()).rejects.toMatchObject({
      name: 'ApiProblemError',
      status: 502,
      message: 'Bad Gateway',
      problem: { type: 'about:blank', title: 'Bad Gateway', status: 502 },
    })
  })

  test('makes a refusal that is not JSON into one, with what it said', async () => {
    const { client } = over(
      () => new Response('<html>from a proxy</html>', { status: 502, statusText: 'Bad Gateway' }),
    )
    await expect(client.whoami()).rejects.toMatchObject({
      name: 'ApiProblemError',
      status: 502,
      problem: { title: 'Bad Gateway' },
    })
  })

  test('makes a refusal whose body is JSON but no problem document into one, naming its status', async () => {
    // A server between the portal and the API, or the API behind a version the portal does not know.
    const { client } = over(() =>
      Response.json(
        { ok: false, said: 'overloaded' },
        { status: 503, statusText: 'Service Unavailable' },
      ),
    )
    await expect(client.whoami()).rejects.toMatchObject({
      name: 'ApiProblemError',
      status: 503,
      message: 'Service Unavailable',
      problem: { type: 'about:blank', title: 'Service Unavailable', status: 503 },
    })
  })

  test('names the API when it does not answer', async () => {
    const cause = new TypeError('Failed to fetch')
    const { client } = over(() => {
      throw cause
    })
    let thrown: unknown
    try {
      await client.whoami()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiUnreachableError)
    const unreachable = thrown as ApiUnreachableError
    expect(unreachable.apiOrigin).toBe(ORIGIN)
    expect(unreachable.cause).toBe(cause)
    expect(unreachable.message).toContain(ORIGIN)
  })

  test('does not take for a principal what is not one', async () => {
    for (const value of [
      null,
      [],
      { kind: 'human' },
      { kind: 'robot', name: 'x', scopes: [] },
      { kind: 'human', name: 'x', scopes: 'docs:read' },
      { kind: 'human', name: 'x', scopes: ['admin:everything'] },
    ]) {
      const { client } = over(() => Response.json(value))
      await expect(client.whoami(), JSON.stringify(value)).rejects.toBeInstanceOf(ApiProtocolError)
    }
  })

  test('names the status of an answer that is not what the document says', async () => {
    // Until the review it said 200 whatever the answer was.
    const { client } = over(() => new Response('{"name":"alice"}', { status: 206 }))
    await expect(client.whoami()).rejects.toThrow(
      'The API answered 206, and not what its document says: the answer has no kind and name of a principal',
    )
  })

  test('does not take for an API that did not answer one that answered what is not JSON', async () => {
    // A static host that answers every path with its entry page, or a captive portal. The client read the body as
    // JSON inside its call, and the failure of that reading was taken for a call that did not complete: until the
    // second review this was an ApiUnreachableError, which says the API is not running or does not allow the portal.
    for (const answer of [
      () =>
        new Response('<!doctype html><title>Blueprint</title>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      () => new Response('Not Found', { status: 200 }),
      () =>
        new Response('{not json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]) {
      const { client } = over(answer)
      await expect(client.whoami()).rejects.toBeInstanceOf(ApiProtocolError)
      await expect(client.whoami()).rejects.toThrow(
        'The API answered 200, and not what its document says: the answer is not JSON',
      )
    }
    // A body that stops arriving on its way is an answer that did not complete.
    const cut = new Response(
      new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(new TypeError('terminated')),
      }),
      { status: 200 },
    )
    const { client } = over(() => cut)
    await expect(client.whoami()).rejects.toBeInstanceOf(ApiUnreachableError)
  })
})

describe('what the client knows of the document of the API', () => {
  test('a service client is a principal too, with its scopes', () => {
    const service: Principal = { kind: 'service', name: 'my-pipeline', scopes: ['docs:read'] }
    expect(principalOf(service)).toEqual(service)
  })

  test('the If-Match of a write is the ETag the API gives a revision', () => {
    expect(ifMatch({ id: '0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10', revision: 3 })).toBe(
      '"0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10-r3"',
    )
  })
})
