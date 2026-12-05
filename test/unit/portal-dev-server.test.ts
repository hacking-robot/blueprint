import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError } from '../../src/config'
import { startPortalDevServer } from '../../src/portal/dev-server'
import { API_PATHS } from '../../src/portal/paths'

const ENTRY = '<!doctype html>\n<html lang="en">\n  <title>Blueprint</title>\n</html>\n'
const SCRIPT = 'console.log("app")\n'
const MiB = 1024 * 1024

/** The whole answer of a socket to a request as a client writes it, read until the socket closes. */
function ask(port: number, request: string): Promise<string> {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(request))
    let received = ''
    socket.on('data', (chunk) => (received += chunk.toString()))
    socket.on('close', () => done(received))
    socket.on('error', () => done(received))
  })
}

/** Sends a request and closes the socket `afterMs`, as a browser does that leaves a page while a call is on its way. */
function leave(port: number, request: string, afterMs: number): Promise<void> {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(request)
      setTimeout(() => socket.destroy(), afterMs)
    })
    socket.on('close', () => done())
    socket.on('error', () => done())
  })
}

/**
 * Sends the head of a request and the first bytes of its body, and answers
 * what the server sent until the socket closes or `ms` has passed: what a
 * browser sees that has not sent all of its body yet.
 */
function answerWithin(port: number, head: string, first: string, ms: number): Promise<string> {
  return new Promise((done) => {
    let received = ''
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(head)
      socket.write(first)
    })
    const end = () => done(received)
    socket.on('data', (chunk) => (received += chunk.toString()))
    socket.on('close', end)
    socket.on('error', end)
    setTimeout(() => socket.destroy(), ms)
  })
}

/** A raw server on a port of its own, which answers each connection with the same bytes. */
async function answering(bytes: string[]): Promise<Server> {
  const server = createServer((socket) => {
    socket.once('data', () => socket.end(bytes.join('\r\n')))
  })
  server.listen(0, '127.0.0.1')
  await new Promise<void>((done) => server.once('listening', done))
  return server
}

const portOf = (server: Server): number => (server.address() as { port: number }).port

/** How long the API of the test takes to answer `/v1/slow`. */
const SLOW_MS = 1_500

/** The files of the portal, as a checkout has them while they are edited. */
const where = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-'))
writeFileSync(join(where, 'index.html'), ENTRY)
writeFileSync(join(where, 'app.js'), SCRIPT)
// A file of a build that names a backend. The API makes its answer from its setting, and this file is never sent.
writeFileSync(join(where, 'config.json'), '{"apiBaseUrl":"https://stale.example"}')

/** An answer of the API of the test: an echo of the method, the path with its query, every header, and the body. */
interface Echo {
  method: string
  url: string
  headers: Record<string, string>
  body: string | null
}

/** What the API was asked, in order. */
let asked: Echo[] = []
const api = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    const echo: Echo = { method: request.method, url: request.url, headers: {}, body: null }
    // Every header, with the name as the API reads it: a test holds which of them are not there.
    for (const [name, value] of request.headers) echo.headers[name] = value
    // Recorded as it arrives: a caller may go away before its body has.
    asked.push(echo)
    // As the routes of the API refuse a body over a limit: by its declaration, before any of it is read.
    if (path === '/v1/refused' && Number(request.headers.get('content-length')) > 8 * MiB)
      return new Response('refused by its declaration', { status: 413 })
    if (path === '/v1/slow') {
      await Bun.sleep(SLOW_MS)
      return Response.json({ ...echo, path })
    }
    // A file: the length of its body to a `HEAD`, as the API gives the length of a document it streams.
    if (path === '/v1/file')
      return request.method === 'HEAD'
        ? new Response(null, {
            headers: { 'Content-Type': 'text/plain', 'Content-Length': '12345' },
          })
        : new Response('x'.repeat(12345), { headers: { 'Content-Type': 'text/plain' } })
    // An answer in three parts, 150 ms apart.
    if (path === '/v1/stream')
      return new Response(
        new ReadableStream({
          async start(controller) {
            for (const part of ['first ', 'second ', 'third']) {
              controller.enqueue(new TextEncoder().encode(part))
              await Bun.sleep(150)
            }
            controller.close()
          },
        }),
        { headers: { 'Content-Type': 'text/plain' } },
      )
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      try {
        echo.body = await request.text()
      } catch (error) {
        echo.body = `the read of the body threw ${String(error)}`
      }
    }
    return Response.json({ ...echo, path })
  },
})

if (api.port === undefined) throw new Error('the API of the test opened no port')
const dev = startPortalDevServer({
  directory: where,
  apiUrl: `http://127.0.0.1:${api.port}`,
  port: 0,
})

afterAll(() => {
  dev.server.stop(true)
  api.stop(true)
  rmSync(where, { recursive: true, force: true })
})

describe('the dev server of the portal', () => {
  test('serves the files of the portal from the directory they are edited in', async () => {
    for (const path of ['/', '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10', '/admin/clients']) {
      const response = await fetch(`${dev.url}${path}`)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(ENTRY)
    }
    const script = await fetch(`${dev.url}/app.js`)
    expect(await script.text()).toBe(SCRIPT)
  })

  test('an edit shows on the next load of the page', async () => {
    const edited = `${ENTRY}<!-- edited on the host -->\n`
    writeFileSync(join(where, 'index.html'), edited)
    try {
      expect(await (await fetch(`${dev.url}/`)).text()).toBe(edited)
    } finally {
      writeFileSync(join(where, 'index.html'), ENTRY)
    }
  })

  test("sends every path that stays the API's to the API", async () => {
    for (const path of [...API_PATHS, '/v1/whoami', '/docs', '/healthz', '/readyz']) {
      const response = await fetch(`${dev.url}${path}`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ method: 'GET', path })
    }
  })

  test('sends config.json to the API, which makes it from its setting', async () => {
    const response = await fetch(`${dev.url}/config.json`)
    // The answer of the API, not the one the server would make itself for a portal that calls its own origin.
    expect(await response.json()).toMatchObject({ method: 'GET', path: '/config.json' })
  })

  test('sends every spelling that asks for config.json to the API, as the API answers each from its setting', async () => {
    // The path was compared as it was sent, and a letter or the dot encoded made the server answer
    // by itself, with an empty address, without asking the API: where the API answers the same
    // spellings from its setting (the second review of P2). A spelling that is encoded is sent as
    // the client wrote it, and the API decodes it; the dot segments that the parser of a URL folds
    // are folded before they are sent, and they are written on a socket here, as `fetch` folds them
    // before the server sees them.
    asked = []
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    for (const path of ['/%63onfig.json', '/con%66ig.json', '/config%2Ejson', '/%63onfig%2Ejson']) {
      const response = await fetch(`${dev.url}${path}`)
      expect(response.status, path).toBe(200)
      expect(await response.json(), path).toMatchObject({ method: 'GET', path })
    }
    for (const path of ['/./config.json', '/x/../config.json']) {
      const answer = await ask(
        port,
        `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
      )
      expect(answer, path).toContain('200 OK')
      expect(answer, path).toContain('"path":"/config.json"')
    }
    expect(asked).toHaveLength(6)
  })

  test('does not send the config.json of the directory under another spelling that names it', async () => {
    // `/config.json/` resolves to that file, which says another backend; it was sent as it was (the review of P2).
    const response = await fetch(`${dev.url}/config.json/`)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/html;charset=utf-8')
    expect(await response.text()).toBe(ENTRY)
  })

  test('a path the system cannot open is the entry page here too, not a 500', async () => {
    // `Bun.file` throws for a path longer than the system takes (1,024 bytes on macOS, 4,096 on
    // Linux), and Bun answered 500 and wrote the path to the log (the review of P2).
    const response = await fetch(`${dev.url}/${'a'.repeat(4_100)}`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(ENTRY)
  })

  test('answers 400 to a request whose Host header is not a host, asks the API nothing, and goes on serving', async () => {
    // Bun builds `request.url` from the `Host` header: with one that is not a host, and with none
    // at all on HTTP/1.0, it is a string that is not a URL. The server read it with `new URL` before
    // anything else, which threw: Bun's own 500, on the paths of the API as well as on the files
    // (the second review of P2). There is no path to serve and none to send on: as Bun answers 400
    // itself to an HTTP/1.1 request without a `Host` header.
    asked = []
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    for (const [version, host] of [
      ['HTTP/1.1', 'Host: ]\r\n'],
      ['HTTP/1.1', 'Host: a b\r\n'],
      ['HTTP/1.1', 'Host:\r\n'],
      ['HTTP/1.1', 'Host: a/b\r\n'],
      ['HTTP/1.1', 'Host: a@b\r\n'],
      ['HTTP/1.1', 'Host: %zz\r\n'],
      ['HTTP/1.1', 'Host: [\r\n'],
      ['HTTP/1.0', ''],
    ]) {
      for (const path of ['/', '/config.json', '/v1/whoami']) {
        const sent = `${host || `${version} without a Host header`} ${path}`
        const answer = await ask(port, `GET ${path} ${version}\r\n${host}Connection: close\r\n\r\n`)
        expect(answer.split('\r\n')[0], sent).toMatch(/^HTTP\/1\.[01] 400 /)
        expect(answer, sent).toContain('Bad Request')
      }
    }
    expect(asked).toEqual([])
    // And it goes on serving the files, and sending to the API.
    expect(await (await fetch(`${dev.url}/`)).text()).toBe(ENTRY)
    expect((await fetch(`${dev.url}/v1/whoami`)).status).toBe(200)
  })

  test('sends the method, the headers, the query and the body as they came', async () => {
    asked = []
    const response = await fetch(`${dev.url}/v1/documents?path=x%2Fy`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer a-token-of-a-client',
        'Content-Type': 'application/json',
        'If-Match': '"rev-3"',
        'X-Request-Id': 'req_of_the_portal',
      },
      body: JSON.stringify({ path: 'x/y', content: 'a header' }),
    })
    expect(response.status).toBe(200)
    expect(asked).toHaveLength(1)
    const [sent] = asked
    expect(sent).toMatchObject({
      method: 'POST',
      headers: {
        authorization: 'Bearer a-token-of-a-client',
        'content-type': 'application/json',
        'if-match': '"rev-3"',
        'x-request-id': 'req_of_the_portal',
      },
      body: JSON.stringify({ path: 'x/y', content: 'a header' }),
    })
    const url = new URL(sent?.url ?? 'http://invalid')
    expect(url.pathname).toBe('/v1/documents')
    expect(url.search).toBe('?path=x%2Fy')
    // The request reached the API at its own address.
    expect(url.host).toBe(`127.0.0.1:${api.port}`)
  })

  test('sends a HEAD as a HEAD', async () => {
    asked = []
    const response = await fetch(`${dev.url}/v1/whoami`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(asked.map((request) => request.method)).toEqual(['HEAD'])
  })

  test('sends a write to a path of the portal to the API, which answers that no route is there', async () => {
    const response = await fetch(`${dev.url}/d/123`, { method: 'PUT', body: 'x' })
    expect(await response.json()).toMatchObject({ method: 'PUT', path: '/d/123' })
  })

  test('sends no header of the connection, and none that the Connection header names', async () => {
    // A proxy takes out the headers of the connection and those its `Connection` header names (RFC
    // 9110, 7.6.1). The second half was not done until the third review of P2: a header named there,
    // and `Proxy-Connection`, reached the API.
    asked = []
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    const answer = await ask(
      port,
      [
        'GET /v1/whoami HTTP/1.1',
        'Host: localhost:5173',
        'Authorization: Bearer a-token-of-a-client',
        'Connection: close, X-For-The-Connection',
        'X-For-The-Connection: for the connection alone',
        'Keep-Alive: timeout=5',
        'Proxy-Connection: keep-alive',
        'Upgrade: websocket',
        'X-Kept: a header of the request',
        '',
        '',
      ].join('\r\n'),
    )
    expect(answer).toContain('200 OK')
    const headers = asked[0]?.headers ?? {}
    const names = Object.keys(headers)
    for (const name of ['x-for-the-connection', 'proxy-connection', 'keep-alive', 'upgrade']) {
      expect(names, name).not.toContain(name)
    }
    // `Connection` itself is the one of the API's own connection: what the caller named there did not pass.
    expect(headers.connection ?? '').not.toContain('X-For-The-Connection')
    for (const name of ['authorization', 'x-kept']) expect(names, name).toContain(name)
  })

  test('passes a body on as it arrives, so that the API refuses one over a limit before it has all arrived', async () => {
    // The body was read whole before any of it was sent on, until the fourth review of P2. The routes of
    // the API refuse a body over their limit from its declaration alone, before reading it (`bodyWithin`),
    // and their server cuts one over its own limit at the first byte; behind a server that reads whole,
    // the browser uploaded all of it first and `web` held it, where the API reads none of a body it
    // refuses that way. (An upload body under the upload limit the API reads whole, then may refuse
    // file by file: that one arrives whole on both, as the tests of the stack measured.)
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    // 64 MiB declared and one sent; the rest never, as a browser sends none once it has its answer.
    const answer = await answerWithin(
      port,
      `POST /v1/refused HTTP/1.1\r\nHost: localhost:5173\r\nContent-Type: application/octet-stream\r\nConnection: close\r\nContent-Length: ${64 * MiB}\r\n\r\n`,
      'a'.repeat(MiB),
      3_000,
    )
    expect(answer.split('\r\n')[0]).toMatch(/^HTTP\/1\.1 413 /)
    expect(answer).toContain('refused by its declaration')
  }, 10_000)

  test("sets no limit of its own on a body: the limit of the API's server is what cuts one, as when the API is called straight", async () => {
    // The dev server set none, so Bun's default stood, 128 MiB, where the API makes its limit from its
    // settings (101 MiB with the default ones). A body between the two was read whole and sent on for the
    // API's server to refuse, and above the default the dev server refused what an API with a larger
    // limit for assets takes.
    const limited = Bun.serve({
      port: 0,
      maxRequestBodySize: MiB,
      async fetch(request) {
        return new Response(String((await request.arrayBuffer()).byteLength))
      },
    })
    if (limited.port === undefined) throw new Error('the API of the test opened no port')
    const inFront = startPortalDevServer({
      directory: where,
      apiUrl: `http://127.0.0.1:${limited.port}`,
      port: 0,
    })
    try {
      const { port } = inFront.server
      if (port === undefined) throw new Error('the dev server of the test opened no port')
      // Over the limit of the API's server: its 413, as soon as the head has arrived.
      const over = await answerWithin(
        port,
        `POST /v1/echo HTTP/1.1\r\nHost: localhost:5173\r\nContent-Type: application/octet-stream\r\nConnection: close\r\nContent-Length: ${2 * MiB}\r\n\r\n`,
        'a'.repeat(1024),
        3_000,
      )
      expect(over.split('\r\n')[0]).toMatch(/^HTTP\/1\.1 413 /)
      // Under it: read whole there.
      const under = await fetch(`http://127.0.0.1:${port}/v1/echo`, {
        method: 'POST',
        body: 'b'.repeat(512 * 1024),
      })
      expect(await under.text()).toBe(String(512 * 1024))
    } finally {
      inFront.server.stop(true)
      limited.stop(true)
    }
  }, 10_000)

  test('sends the API the length the caller declared, and a body in chunks without one', async () => {
    // The API refuses a body over a limit by its declaration when it is called straight: the length it
    // reads behind the dev server is the one the caller sent. A body in chunks has no length: read whole
    // to be sent with one, as until the fourth review of P2, it was held like every other body; it goes
    // on in chunks now, and the API reads it up to its limit, as it reads one sent straight.
    asked = []
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    const declared = 2 * MiB
    const answer = await ask(
      port,
      `POST /v1/echo HTTP/1.1\r\nHost: localhost:5173\r\nContent-Type: application/octet-stream\r\nConnection: close\r\nContent-Length: ${declared}\r\n\r\n${'a'.repeat(declared)}`,
    )
    expect(answer).toContain('200 OK')
    expect(asked.at(-1)?.headers['content-length']).toBe(String(declared))
    expect(asked.at(-1)?.body).toBe('a'.repeat(declared))
    asked = []
    const chunks = ['b'.repeat(700), 'c'.repeat(300), '']
    const chunked = await ask(
      port,
      `POST /v1/echo HTTP/1.1\r\nHost: localhost:5173\r\nContent-Type: application/octet-stream\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n${chunks.map((chunk) => `${chunk.length.toString(16)}\r\n${chunk}\r\n`).join('')}`,
    )
    expect(chunked).toContain('200 OK')
    expect(asked.at(-1)?.headers['transfer-encoding']).toBe('chunked')
    expect(asked.at(-1)?.headers['content-length']).toBeUndefined()
    expect(asked.at(-1)?.body).toBe('b'.repeat(700) + 'c'.repeat(300))
  })

  test('keeps the length the API gives a HEAD, and streams an answer that streams', async () => {
    // Both go through the answer the dev server makes of the API's, without the headers of the connection
    // the API answered on.
    const head = await fetch(`${dev.url}/v1/file`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('Content-Length')).toBe('12345')
    expect(await head.text()).toBe('')
    const get = await fetch(`${dev.url}/v1/file`)
    expect(get.headers.get('Content-Length')).toBe('12345')
    expect((await get.text()).length).toBe(12345)

    const streamed = await fetch(`${dev.url}/v1/stream`)
    const reader = streamed.body?.getReader()
    if (reader === undefined) throw new Error('the answer has no body')
    const start = performance.now()
    const decoder = new TextDecoder()
    const first = await reader.read()
    const firstAt = performance.now() - start
    let rest = ''
    for (let part = await reader.read(); part.done !== true; part = await reader.read())
      rest += decoder.decode(part.value)
    expect(decoder.decode(first.value) + rest).toBe('first second third')
    // The first part came before the third was sent: the whole answer takes 450 ms to make.
    expect(firstAt).toBeLessThan(380)
  })

  test('gives the browser the answer of the API without the headers of the connection the API answered on', async () => {
    // The other direction of the rule the third review of P2 held for a request (RFC 9110, 7.6.1): a
    // proxy takes out of an answer the header that names the connection and every field it names, and
    // `Keep-Alive`, `Proxy-Connection` and `Trailer` with them. They all reached the browser. The
    // answer is made anew for that, so a header that stands twice must stay two lines.
    const crafted = await answering([
      'HTTP/1.1 200 OK',
      'Content-Type: text/plain',
      'Connection: close, X-For-The-Answer',
      'X-For-The-Answer: for the connection alone',
      'Keep-Alive: timeout=5, max=1000',
      'Proxy-Connection: keep-alive',
      'Trailer: X-Checksum',
      'X-Kept: a header of the answer',
      'Set-Cookie: first=1; Path=/',
      'Set-Cookie: second=2; Path=/',
      'Content-Length: 2',
      '',
      'ok',
      '',
    ])
    const inFront = startPortalDevServer({
      directory: where,
      apiUrl: `http://127.0.0.1:${portOf(crafted)}`,
      port: 0,
    })
    try {
      const { port } = inFront.server
      if (port === undefined) throw new Error('the dev server of the test opened no port')
      const answer = await ask(
        port,
        'GET /v1/whoami HTTP/1.1\r\nHost: localhost:5173\r\nConnection: close\r\n\r\n',
      )
      const [head = '', body = ''] = answer.split('\r\n\r\n')
      const lines = head.split('\r\n').map((line) => line.toLowerCase())
      expect(lines[0]).toMatch(/^http\/1\.1 200 /)
      expect(body).toBe('ok')
      for (const name of ['x-for-the-answer', 'keep-alive', 'proxy-connection', 'trailer'])
        expect(
          lines.some((line) => line.startsWith(`${name}:`)),
          name,
        ).toBe(false)
      // `Connection` is the one of the browser's own connection, which names none of the fields.
      expect(lines.filter((line) => line.startsWith('connection:')).join(' ')).not.toContain(
        'x-for-the-answer',
      )
      expect(lines).toContain('x-kept: a header of the answer')
      expect(lines.filter((line) => line.startsWith('set-cookie:'))).toEqual([
        'set-cookie: first=1; path=/',
        'set-cookie: second=2; path=/',
      ])
    } finally {
      inFront.server.stop(true)
      crafted.close()
    }
  })

  test('blames the API for nothing, and logs nothing, when the caller goes away', async () => {
    // Until the third review of P2 each of these wrote "the API did not answer at …" to the log of
    // the dev server: measured in the container of the stack, one line for an upload cut off and
    // one for a page left while a call was on its way. The read of the body fails when the caller's
    // body stops arriving, and the call fails when its connection closes while the API answers:
    // Bun ends the request in both, and there is nobody left to answer. A server of the API that
    // is really down is still named (the test below).
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    try {
      // Ten megabytes declared, a hundred bytes sent, and the socket closed. The API is asked as the body
      // starts, as it is when a browser calls it straight, and the read of the body fails there as the
      // caller's did: until the fourth review of P2 the body was read whole first, and this reached the API
      // never. Nothing in it is a failure of the API.
      asked = []
      await leave(
        port,
        `POST /v1/documents HTTP/1.1\r\nHost: localhost:5173\r\nContent-Type: application/json\r\nContent-Length: 10000000\r\n\r\n${'a'.repeat(100)}`,
        100,
      )
      await Bun.sleep(300)
      expect(asked.map((request) => request.url)).toHaveLength(1)
      expect(String(asked[0]?.body)).toContain('the read of the body threw')
      // The caller leaves while the API takes its time to answer.
      await leave(port, 'GET /v1/slow HTTP/1.1\r\nHost: localhost:5173\r\n\r\n', 100)
      await Bun.sleep(SLOW_MS + 300)
      expect(asked.map((request) => new URL(request.url).pathname)).toEqual([
        '/v1/documents',
        '/v1/slow',
      ])
      expect(logged).not.toHaveBeenCalled()
    } finally {
      logged.mockRestore()
    }
    // And it goes on serving, and sending to the API.
    expect(await (await fetch(`${dev.url}/`)).text()).toBe(ENTRY)
    expect((await fetch(`${dev.url}/v1/whoami`)).status).toBe(200)
  }, 30_000)

  test('answers 502, naming the API, when the API does not answer', async () => {
    // A port that was free a moment ago, and nothing listens on.
    const closed = Bun.serve({ port: 0, fetch: () => new Response() })
    const { port } = closed
    closed.stop(true)
    if (port === undefined) throw new Error('no port for an API that does not answer')
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const alone = startPortalDevServer({
        directory: where,
        apiUrl: `http://127.0.0.1:${port}`,
        port: 0,
      })
      try {
        const response = await fetch(`${alone.url}/v1/whoami`)
        expect(response.status).toBe(502)
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        expect(await response.text()).toContain(`http://127.0.0.1:${port}`)
        // And the files of the portal are still served.
        expect(await (await fetch(`${alone.url}/`)).text()).toBe(ENTRY)
      } finally {
        alone.server.stop(true)
      }
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toContain('the API did not answer')
    } finally {
      logged.mockRestore()
    }
  })
})

describe('the dev server of the portal at its start', () => {
  test('names the address of the API when it is not an http or https URL, and opens no port', () => {
    // `api:3000` is a URL, of the scheme `api`: not an address a request can be sent to.
    for (const apiUrl of ['api:3000', 'localhost:3000', 'ftp://api:3000', '']) {
      let thrown: unknown
      let started: { server: { port: number | undefined } } | undefined
      try {
        started = startPortalDevServer({ directory: where, apiUrl, port: 0 })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(ConfigError)
      expect((thrown as ConfigError).issues).toEqual([
        { name: 'PORTAL_DEV_API_URL', message: `must be an http or https URL: ${apiUrl}` },
      ])
      expect(started).toBeUndefined()
    }
  })

  test('names its directory when it has no entry page in it, as the service names its switch', () => {
    // The message of the service was used as it was, until the fourth review of P2: it named
    // `PORTAL_ENABLED`, a variable the dev server never reads, and advised what the image carries.
    const empty = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-empty-'))
    try {
      let thrown: unknown
      try {
        startPortalDevServer({ directory: empty, apiUrl: 'http://127.0.0.1:1', port: 0 })
      } catch (error) {
        thrown = error
      }
      const issues = (thrown as ConfigError).issues
      expect(issues.map((issue) => issue.name)).toEqual(['PORTAL_DEV_DIRECTORY'])
      expect(issues[0]?.message).toContain(`there is no index.html at ${empty}`)
      expect(issues[0]?.message).not.toContain('PORTAL_ENABLED')
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})
