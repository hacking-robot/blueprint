import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError } from '../../src/config'
import { startPortalDevServer } from '../../src/portal/dev-server'
import { API_PATHS } from '../../src/portal/paths'

const ENTRY = '<!doctype html>\n<html lang="en">\n  <title>Blueprint</title>\n</html>\n'
const SCRIPT = 'console.log("app")\n'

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
    if (path === '/v1/slow') {
      asked.push(echo)
      await Bun.sleep(SLOW_MS)
      return Response.json({ ...echo, path })
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') echo.body = await request.text()
    asked.push(echo)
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
      // Ten megabytes declared, a hundred bytes sent, and the socket closed: the API is asked nothing.
      asked = []
      await leave(
        port,
        `POST /v1/documents HTTP/1.1\r\nHost: localhost:5173\r\nContent-Type: application/json\r\nContent-Length: 10000000\r\n\r\n${'a'.repeat(100)}`,
        100,
      )
      await Bun.sleep(300)
      expect(asked).toEqual([])
      // The caller leaves while the API takes its time to answer.
      await leave(port, 'GET /v1/slow HTTP/1.1\r\nHost: localhost:5173\r\n\r\n', 100)
      await Bun.sleep(SLOW_MS + 300)
      expect(asked.map((request) => new URL(request.url).pathname)).toEqual(['/v1/slow'])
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

  test('names the switch when the portal has no entry page in the directory', () => {
    const empty = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-empty-'))
    try {
      let thrown: unknown
      try {
        startPortalDevServer({ directory: empty, apiUrl: 'http://127.0.0.1:1', port: 0 })
      } catch (error) {
        thrown = error
      }
      expect((thrown as ConfigError).issues.map((issue) => issue.name)).toEqual(['PORTAL_ENABLED'])
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})
