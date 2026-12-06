import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError } from '../../src/config'
import { startPortalDevServer } from '../../src/portal/dev-server'
import { API_PATHS } from '../../src/portal/paths'
import { contentSecurityPolicy } from '../../src/portal/policy'
import { createTestApp } from '../helpers/app'

/** The entry page of the portal, as a checkout holds it: with the policy it carries for a host that adds no header. */
const ENTRY = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="base-uri 'self'; connect-src 'self' https:; default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'"
    />
    <title>Blueprint</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/app.js"></script>
  </body>
</html>
`
const SCRIPT = 'console.log("app")\n'
const MiB = 1024 * 1024

/** The headers of security that the API gives every route, by the names the answers carry. */
const SECURITY_HEADERS = [
  'cross-origin-resource-policy',
  'cross-origin-opener-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'strict-transport-security',
  'x-content-type-options',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection',
] as const

/** The directives of a policy by name, each with what it allows. */
const directivesOf = (policy: string) =>
  new Map(
    policy.split('; ').map((directive) => {
      const [name, ...allows] = directive.split(' ')
      return [name, allows] as const
    }),
  )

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

/** Runs `holds` until it passes, every 25 ms, and gives up after `ms` with what it last threw. */
async function until(holds: () => Promise<void>, ms = 5_000): Promise<void> {
  const end = performance.now() + ms
  let last: unknown = new Error('nothing was tried')
  while (performance.now() < end) {
    try {
      return await holds()
    } catch (error) {
      last = error
    }
    await Bun.sleep(25)
  }
  throw last
}

/** How long the API of the test takes to answer `/v1/slow`. */
const SLOW_MS = 1_500

/** The files of the portal, as a checkout has them while they are edited. */
const where = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-'))
writeFileSync(join(where, 'index.html'), ENTRY)
writeFileSync(join(where, 'app.js'), SCRIPT)
// A file of a build that names a backend. The API makes its answer from its setting, and this file is never sent.
writeFileSync(join(where, 'config.json'), '{"apiBaseUrl":"https://stale.example"}')
// A module with a fault in it, as an editor leaves one between two keystrokes.
writeFileSync(
  join(where, 'broken.tsx'),
  'export default function Broken( {\n  return <div>x</div>\n}\n',
)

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
const dev = await startPortalDevServer({
  directory: where,
  apiUrl: `http://127.0.0.1:${api.port}`,
  port: 0,
})

afterAll(async () => {
  await dev.server.stop()
  api.stop(true)
  rmSync(where, { recursive: true, force: true })
})

// What Vite says as information (a page reloaded, a page connected) is kept from the output here. What it
// says as a warning or as a fault is left to the output, and is held by the tests that look for it.
beforeEach(() => {
  spyOn(console, 'log').mockImplementation(() => {})
  spyOn(console, 'info').mockImplementation(() => {})
})

describe('the dev server of the portal', () => {
  test('serves the files of the portal from the directory they are edited in, through Vite', async () => {
    // Vite prepares what it serves: the entry page gets the client of its hot reload, and a script is
    // rewritten as a module. What the file says is in what is sent.
    for (const path of ['/', '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10', '/admin/clients']) {
      const response = await fetch(`${dev.url}${path}`)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('Content-Type'), path).toBe('text/html')
      const page = await response.text()
      expect(page, path).toContain('<title>Blueprint</title>')
      expect(page, path).toContain('<script type="module" src="/@vite/client"')
    }
    const script = await fetch(`${dev.url}/app.js`)
    expect(script.status).toBe(200)
    expect(script.headers.get('Content-Type')).toBe('text/javascript')
    expect(await script.text()).toContain(SCRIPT.trim())
    // The entry page under its own name.
    expect(await (await fetch(`${dev.url}/index.html`)).text()).toContain(
      '<title>Blueprint</title>',
    )
  })

  test('an edit shows on the next load of the page', async () => {
    const before = await Bun.file(join(where, 'index.html')).text()
    const edited = before.replace('</body>', '<!-- edited on the host --></body>')
    expect(edited).not.toBe(before)
    writeFileSync(join(where, 'index.html'), edited)
    try {
      // Vite keeps what it prepared of a page, and makes it again when its watcher sees the edit: a moment.
      await until(async () =>
        expect(await (await fetch(`${dev.url}/`)).text()).toContain('<!-- edited on the host -->'),
      )
    } finally {
      writeFileSync(join(where, 'index.html'), before)
    }
    await until(async () =>
      expect(await (await fetch(`${dev.url}/`)).text()).not.toContain(
        '<!-- edited on the host -->',
      ),
    )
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
    expect(response.headers.get('Content-Type')).toBe('text/html')
    const page = await response.text()
    expect(page).toContain('<title>Blueprint</title>')
    expect(page).not.toContain('stale.example')
  })

  test('a path the system cannot open is the entry page here too, not a 500', async () => {
    // `Bun.file` throws for a path longer than the system takes (1,024 bytes on macOS, 4,096 on
    // Linux), and Bun answered 500 and wrote the path to the log (the review of P2).
    const response = await fetch(`${dev.url}/${'a'.repeat(4_100)}`)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('<title>Blueprint</title>')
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
    expect(await (await fetch(`${dev.url}/`)).text()).toContain('<title>Blueprint</title>')
    expect((await fetch(`${dev.url}/v1/whoami`)).status).toBe(200)
  })

  test('answers a page under a host Vite does not allow with 403, sends none of the files, and still sends on to the API', async () => {
    // Vite's own protection (server.allowedHosts): a page of another site that reaches the dev server
    // by its name, as a rebound name does, gets none of its files. `localhost`, `127.0.0.1`, `::1`
    // and a name under `.localhost` are allowed. A path of the API is sent on as before, whatever the host.
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    const answer = await ask(
      port,
      `GET / HTTP/1.1\r\nHost: blueprint.example.com\r\nConnection: close\r\n\r\n`,
    )
    expect(answer.split('\r\n')[0]).toMatch(/^HTTP\/1\.[01] 403 /)
    expect(answer).toContain('Blocked request')
    expect(answer).not.toContain('<title>Blueprint</title>')
    asked = []
    expect(
      (
        await ask(
          port,
          `GET /v1/whoami HTTP/1.1\r\nHost: blueprint.example.com\r\nConnection: close\r\n\r\n`,
        )
      ).split('\r\n')[0],
    ).toMatch(/^HTTP\/1\.[01] 200 /)
    expect(asked).toHaveLength(1)
  })

  test('gives every answer the headers of security of the API, its content security policy, and a request id', async () => {
    // A page is developed under what it is served with in a deployment, where the API gives every answer
    // these (src/app.ts). The list here is held to what the API answers for the same file.
    const page = await fetch(`${dev.url}/`)
    const script = await fetch(`${dev.url}/app.js`)
    const forwarded = await fetch(`${dev.url}/v1/whoami`)
    const refused = await fetch(`${dev.url}/d/123`, { method: 'PUT', body: 'x' })
    const { app } = createTestApp({
      portal: { directory: where, apiBaseUrl: '', contentSecurityPolicy: contentSecurityPolicy() },
    })
    const ofTheApi = await app.request('/')
    for (const [name, answer] of [
      ['/', page],
      ['/app.js', script],
      ['/v1/whoami', forwarded],
      ['PUT /d/123', refused],
    ] as const) {
      for (const header of SECURITY_HEADERS) {
        expect(answer.headers.get(header), `${name}: ${header}`).toBe(ofTheApi.headers.get(header))
      }
      expect(answer.headers.get('X-Request-Id'), name).toMatch(/^[\da-f-]{36}$/)
      // A page gets the policy with a nonce (the test below); anything else the policy as the API gives it.
      if (name !== '/')
        expect(answer.headers.get('Content-Security-Policy'), name).toBe(contentSecurityPolicy())
    }
    expect(page.headers.get('Content-Security-Policy')).toContain(`script-src 'self' 'nonce-`)
    // One id per answer, and never one of another.
    const ids = await Promise.all(
      [1, 2, 3].map(async () => (await fetch(`${dev.url}/app.js`)).headers.get('X-Request-Id')),
    )
    expect(new Set(ids).size).toBe(3)
    expect(ids).not.toContain(page.headers.get('X-Request-Id'))
  })

  test('gives a page the policy with a nonce, which the tags Vite prepared carry, and not the one of the entry page', async () => {
    // Vite has inline scripts of its own in development (the client of its hot reload, the refresh runtime of
    // React), which no policy without a nonce lets run. The page carries its own policy as well (web/index.html),
    // for a host that adds no header: in development it would refuse them, and is left out.
    const response = await fetch(`${dev.url}/`)
    const policy = directivesOf(response.headers.get('Content-Security-Policy') ?? '')
    const nonce = /^'nonce-(.+)'$/.exec(policy.get('script-src')?.[1] ?? '')?.[1]
    expect(nonce, 'the policy of the page allows a nonce').toBeDefined()
    expect(policy.get('script-src')?.[0]).toBe("'self'")
    const page = await response.text()
    // Every tag Vite prepared carries it, and no placeholder is left.
    const withNonce = page.match(/<script[^>]*>/g) ?? []
    expect(withNonce.length).toBeGreaterThan(0)
    for (const tag of withNonce) expect(/nonce="([^"]*)"/.exec(tag)?.[1], tag).toBe(nonce)
    expect(page).not.toContain('__BLUEPRINT_NONCE__')
    expect(page).not.toContain('http-equiv="Content-Security-Policy"')
    // Any other answer carries the policy as the API gives it, without a nonce.
    const script = directivesOf(
      (await fetch(`${dev.url}/app.js`)).headers.get('Content-Security-Policy') ?? '',
    )
    expect(script.get('script-src')).toEqual(["'self'"])
    // A new nonce for each page.
    const again = directivesOf(
      (await fetch(`${dev.url}/`)).headers.get('Content-Security-Policy') ?? '',
    )
    expect(again.get('script-src')?.[1]).not.toBe(`'nonce-${nonce}'`)
  })

  test('sends the page whole every time, and tells a browser not to keep it: a copy of it has a nonce of the past', async () => {
    // Found by hand on 2026-12-06, in Chrome against the dev server of a copy of the stack: the page went out
    // with `no-cache` and the ETag of Vite, a browser that asked whether its copy stood was answered 304 with
    // the policy of every other answer, which has no nonce, and it kept that policy with the copy it had. On
    // every load after the first the inline script of Vite was refused, and the page stayed empty.
    const first = await fetch(`${dev.url}/`, { headers: { accept: 'text/html' } })
    expect(first.headers.get('Cache-Control')).toBe('no-store')
    const etag = first.headers.get('ETag')
    expect(etag).not.toBeNull()
    // What a browser that kept a copy sends, whatever the page said.
    const again = await fetch(`${dev.url}/`, {
      headers: { accept: 'text/html', 'if-none-match': etag ?? '' },
    })
    expect(again.status).toBe(200)
    const policy = directivesOf(again.headers.get('Content-Security-Policy') ?? '')
    const nonce = /^'nonce-(.+)'$/.exec(policy.get('script-src')?.[1] ?? '')?.[1]
    expect(nonce, 'the page sent again allows a nonce').toBeDefined()
    for (const tag of (await again.text()).match(/<script[^>]*>/g) ?? [])
      expect(/nonce="([^"]*)"/.exec(tag)?.[1], tag).toBe(nonce)
    // Anything else is answered from a copy as before: a script is sent once.
    const script = await fetch(`${dev.url}/app.js`)
    const copy = await fetch(`${dev.url}/app.js`, {
      headers: { 'if-none-match': script.headers.get('ETag') ?? '' },
    })
    expect(copy.status).toBe(304)
  })

  test('keeps what Vite makes for the browser in a directory of its own, which it removes when it stops', async () => {
    // Left to Vite, its cache (the dependencies it bundles anew for the browser) is under the `node_modules`
    // of the portal. In the container of the local stack that is the one of the image, where the server may
    // write nothing: each start wrote a fault to the log (`EACCES: permission denied, mkdir
    // '/app/web/node_modules/.vite'`, measured on 2026-12-05). Here that directory may be written by nobody,
    // as there.
    const portal = mkdtempSync(join(tmpdir(), 'blueprint-portal-readonly-'))
    // The dependencies of the fixture are those of the portal of the repository, by links to them.
    const modules = join(portal, 'node_modules')
    const installed = join(import.meta.dir, '..', '..', 'web', 'node_modules')
    mkdirSync(modules)
    symlinkSync(join(installed, 'react'), join(modules, 'react'))
    symlinkSync(join(installed, 'react-dom'), join(modules, 'react-dom'))
    writeFileSync(join(portal, 'index.html'), ENTRY.replace('/app.js', '/dep.js'))
    writeFileSync(
      join(portal, 'dep.js'),
      'import react from "react"\nimport { createRoot } from "react-dom/client"\nconsole.log(react, createRoot)\n',
    )
    chmodSync(modules, 0o555)
    const said: string[] = []
    const fault = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      said.push(parts.map(String).join(' '))
    })
    // The directories the dev servers keep, under the directory of temporary files of the system.
    const caches = () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith('blueprint-portal-vite-'))
    const before = caches()
    let own: string | undefined
    try {
      const server = await startPortalDevServer({
        directory: portal,
        apiUrl: `http://127.0.0.1:${api.port}`,
        port: 0,
      })
      try {
        // The dependencies are bundled for the browser, and served from the directory of this server alone.
        const script = await fetch(`${server.url}/dep.js`)
        expect(script.status).toBe(200)
        expect(await script.text()).toMatch(/\/deps\/react\.js/)
        expect(said.filter((line) => line.includes('EACCES'))).toEqual([])
        const made = caches().filter((name) => !before.includes(name))
        own = made[0]
        expect(own, 'a directory of its own under the directory of temporary files').toBeDefined()
        await until(async () =>
          expect(existsSync(join(tmpdir(), own ?? '', 'deps', '_metadata.json'))).toBe(true),
        )
        expect(existsSync(`${modules}/.vite`)).toBe(false)
      } finally {
        await server.server.stop()
      }
      expect(existsSync(join(tmpdir(), own ?? ''))).toBe(false)
      expect(caches()).toEqual(before)
    } finally {
      fault.mockRestore()
      chmodSync(modules, 0o755)
      rmSync(portal, { recursive: true, force: true })
    }
  })

  test('answers nothing it cannot read with a 500 or above, and goes on serving', async () => {
    // What Vite's server threw on before this one owned its own: a request line in absolute form with a URL
    // that cannot be read ended the process. Measured: every target of the request line that the parser of
    // node refuses is one this server cannot read either, and is answered 400.
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    // Vite says what it refuses at `warn` (an encoding that is not valid, a file outside its list): its
    // words are kept from the output here, and no fault is written at `error`.
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const warned = spyOn(console, 'warn').mockImplementation(() => {})
    const targets = [
      '/',
      '//',
      '///',
      '//v1/whoami',
      '/.',
      '/..',
      '/../',
      '/%2e%2e/',
      '/a/../../b',
      '/%2f',
      '/%zz',
      '/%%',
      '/a%',
      '/%E0%A4%A',
      '/%',
      '/%00',
      '/a\u0000b',
      '/\u0000',
      '/a b',
      '/a\tb',
      '/x#y',
      '/@vite/client',
      '/@fs/etc/passwd',
      '/@fs/../../etc/passwd',
      '/../../etc/passwd',
      '/..%2f..%2fetc/passwd',
      '/@id/react',
      '/node_modules/.vite/deps/_metadata.json',
      '/main.js?import',
      '/main.js??',
      '/.env',
      '/package.json',
      '/a;b',
      '/a,b',
      '/a"b',
      '/a<b',
      '/a>b',
      '/a{b}',
      '/a|b',
      '/a\\b',
      '/a^b',
      '/a`b',
      '/\u007f',
      '/\u0080',
      '/\u00e9',
      '/%C3%A9',
      '*',
      'foo',
      '.',
      '..',
      'http://',
      'http:/',
      'http://[',
      'http://[/x',
      'https://[/',
      'ftp://[/x',
      'ftp://x/y',
      '//[',
      '//[::1',
      '//[::',
      `http://localhost:${port}/v1/whoami`,
      `http://localhost:${port}/`,
      'http://example.com/v1/whoami',
      // Hosts that are URLs to the parser of this server, and that the old parser of Node refuses (it read
      // them before this one answered the absolute form as its path). `//$@]#x` is one it refuses in the
      // origin form: answered 500, in the test "answers 500 to a request whose target the stack of Vite throws on".
      'http://}/app.js',
      'https://"/x',
      'https://`/',
      'http://;/',
      'http://$/',
      `http:///${'a'.repeat(100)}`,
      `/${'a'.repeat(4_100)}`,
      `/${'../'.repeat(500)}x`,
    ]
    try {
      for (const target of targets) {
        const answer = await ask(
          port,
          `GET ${target} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`,
        )
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(answer)?.[1] ?? 'none'
        expect(status.startsWith('5'), `${JSON.stringify(target.slice(0, 40))} -> ${status}`).toBe(
          false,
        )
        expect(status, JSON.stringify(target.slice(0, 40))).not.toBe('none')
      }
    } finally {
      logged.mockRestore()
      warned.mockRestore()
    }
    expect(await (await fetch(`${dev.url}/`)).text()).toContain('<title>Blueprint</title>')
    expect((await fetch(`${dev.url}/v1/whoami`)).status).toBe(200)
  })

  test('answers a request in absolute form as the path of its URL, for a file of the portal and for the API', async () => {
    // An origin server takes the absolute form (RFC 9112, 3.2.2). Given it as it came, the stack of Vite found
    // no file in it and answered the entry page for `/app.js` (measured on Vite 8.4.1).
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    const head = (target: string) =>
      `GET ${target} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`
    for (const origin of [`http://localhost:${port}`, 'http://example.com', 'http://}']) {
      // The last is a URL to the parser of this server, and not one for a browser: no host to answer for but
      // the one of the connection.
      const answer = await ask(port, head(`${origin}/app.js`))
      expect(answer.split('\r\n')[0], origin).toMatch(/^HTTP\/1\.[01] 200 /)
      expect(answer.split('\r\n\r\n').slice(1).join('\r\n\r\n'), origin).toContain(SCRIPT)
    }
    // A path of the API is sent on as before, under whatever host the absolute form names.
    asked = []
    expect((await ask(port, head('http://example.com/v1/whoami'))).split('\r\n')[0]).toMatch(
      /^HTTP\/1\.[01] 200 /,
    )
    expect(asked).toHaveLength(1)
    expect(new URL(asked[0]?.url ?? '').pathname).toBe('/v1/whoami')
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
    const inFront = await startPortalDevServer({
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
      await inFront.server.stop()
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
    const inFront = await startPortalDevServer({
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
      await inFront.server.stop()
      crafted.close()
    }
  })

  test('ends the connection and names the fault when the answer of the API breaks off midway, and goes on serving', async () => {
    // The answer is streamed to the browser as it comes from the API. When the API's body fails halfway,
    // the stream on this side fails too: without a listener the failure is one nobody handles, and the
    // process ends. The caller gets what had arrived, and the connection closes.
    // An answer in chunks of which only the first is sent, and the connection closed: as when the API's
    // process dies while it answers.
    const broken = await answering([
      'HTTP/1.1 200 OK',
      'Content-Type: text/plain',
      'Transfer-Encoding: chunked',
      '',
      'c\r\nfirst part \r\n',
    ])
    const inFront = await startPortalDevServer({
      directory: where,
      apiUrl: `http://127.0.0.1:${portOf(broken)}`,
      port: 0,
    })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { port } = inFront.server
      if (port === undefined) throw new Error('the dev server of the test opened no port')
      const answer = await ask(
        port,
        'GET /v1/stream HTTP/1.1\r\nHost: localhost:5173\r\nConnection: close\r\n\r\n',
      )
      // No answer that is one reaches the browser: without its status line, a browser reports the call as
      // failed, and what was cut off is not taken for whole. (Bun's own `fetch` reads what comes as an
      // answer with nothing in it: read on the wire here.)
      expect(answer).not.toMatch(/^HTTP\/1\.[01] /)
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toContain('the answer of the API broke off')
    } finally {
      logged.mockRestore()
      await inFront.server.stop()
      broken.close()
    }
    expect((await fetch(`${dev.url}/app.js`)).status).toBe(200)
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
    expect(await (await fetch(`${dev.url}/`)).text()).toContain('<title>Blueprint</title>')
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
      const alone = await startPortalDevServer({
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
        expect(await (await fetch(`${alone.url}/`)).text()).toContain('<title>Blueprint</title>')
      } finally {
        await alone.server.stop()
      }
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toContain('the API did not answer')
    } finally {
      logged.mockRestore()
    }
  })
})

describe('the dev server of the portal when Vite fails', () => {
  test('answers 500 to a request whose target the stack of Vite throws on, names the fault in the log, and goes on serving', async () => {
    // The stack reads the target before any middleware, and hands one with a `#` in it to the old parser of
    // Node, which reads a path that starts with `//` as a host. `GET //$@]#x` threw there, and with Vite's own
    // server it ended the process (measured on Vite 8.4.1 and Bun 1.4.5). The URL is read here: it is a path.
    const { port } = dev.server
    if (port === undefined) throw new Error('the dev server of the test opened no port')
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const warned = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const answer = await ask(
        port,
        `GET //$@]#x HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`,
      )
      expect(answer.split('\r\n')[0]).toMatch(/^HTTP\/1\.[01] 500 /)
      expect(answer).toContain('The dev server of the portal failed on this request.')
      // No middleware of Vite ran, so nobody else wrote the fault: one line, and it names the fault.
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toMatch(
        /^the dev server of the portal failed on a request: .*Invalid URL/,
      )
    } finally {
      logged.mockRestore()
      warned.mockRestore()
    }
    expect((await fetch(`${dev.url}/app.js`)).status).toBe(200)
    expect((await fetch(`${dev.url}/v1/whoami`)).status).toBe(200)
  })

  test('answers 500 to a module Vite fails on, which Vite names in the log, and goes on serving', async () => {
    // A fault inside the stack is written to the log by the error middleware of Vite, which sends it to the
    // page as well (the overlay of the browser), and hands the request on without it. Under Vite's own server
    // the answer is 500 too. Nothing is written twice: the fault handed on is not one, and was written as "undefined".
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const warned = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const response = await fetch(`${dev.url}/broken.tsx`)
      expect(response.status).toBe(500)
      expect(await response.text()).toBe('The dev server of the portal failed on this request.\n')
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toContain('Internal server error')
    } finally {
      logged.mockRestore()
      warned.mockRestore()
    }
    expect(await (await fetch(`${dev.url}/app.js`)).text()).toContain(SCRIPT)
  })

  test('ends the connection when Vite fails after the head of the answer was sent, and goes on serving', async () => {
    // The head cannot be taken back: what was declared longer than it was written is cut off, as the answer
    // of the API is when it breaks off midway (src/portal/dev-server.ts, `write`).
    const late = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-late-fault-'))
    writeFileSync(join(late, 'index.html'), ENTRY)
    writeFileSync(join(late, 'app.js'), SCRIPT)
    writeFileSync(
      join(late, 'vite.config.mjs'),
      `export default {
  plugins: [
    {
      name: 'a-fault-after-the-head',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url !== '/half') return next()
          response.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '100' })
          response.write('half of it,')
          setTimeout(() => next(new Error('a fault after the head was sent')), 50)
        })
      },
    },
  ],
}
`,
    )
    const once = await startPortalDevServer({
      directory: late,
      apiUrl: 'http://127.0.0.1:1',
      port: 0,
    })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const warned = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const answer = await ask(
        once.server.port,
        `GET /half HTTP/1.1\r\nHost: localhost:${once.server.port}\r\nConnection: close\r\n\r\n`,
      )
      const [head = '', ...rest] = answer.split('\r\n\r\n')
      expect(head.split('\r\n')[0]).toMatch(/^HTTP\/1\.[01] 200 /)
      expect(/content-length: 100\r?$/im.test(head), head).toBe(true)
      const body = rest.join('\r\n\r\n')
      expect(body).toContain('half of it,')
      expect(body.length, body).toBeLessThan(100)
      // Written by the error middleware of Vite, once, and not again as "undefined" by this server.
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toContain('a fault after the head was sent')
      expect((await fetch(`${once.url}/app.js`)).status).toBe(200)
    } finally {
      logged.mockRestore()
      warned.mockRestore()
      await once.server.stop()
      rmSync(late, { recursive: true, force: true })
    }
  })
})

describe('the dev server of the portal at its start', () => {
  test('names the address of the API when it is not an http or https URL, and opens no port', async () => {
    // `api:3000` is a URL, of the scheme `api`: not an address a request can be sent to.
    for (const apiUrl of ['api:3000', 'localhost:3000', 'ftp://api:3000', '']) {
      let thrown: unknown
      try {
        await startPortalDevServer({ directory: where, apiUrl, port: 0 })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(ConfigError)
      expect((thrown as ConfigError).issues).toEqual([
        { name: 'PORTAL_DEV_API_URL', message: `must be an http or https URL: ${apiUrl}` },
      ])
    }
  })

  test('names its directory when it has no entry page in it, as the service names its switch', async () => {
    // The message of the service was used as it was, until the fourth review of P2: it named
    // `PORTAL_ENABLED`, a variable the dev server never reads, and advised what the image carries.
    const empty = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-empty-'))
    try {
      let thrown: unknown
      try {
        await startPortalDevServer({ directory: empty, apiUrl: 'http://127.0.0.1:1', port: 0 })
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

  test('names the port when the one asked for is taken, and opens no other', async () => {
    // 5173 is the port Compose publishes: another one would leave the browser of the developer on a port
    // where nothing answers.
    const taken = Bun.serve({ port: 0, fetch: () => new Response() })
    const { port } = taken
    if (port === undefined) throw new Error('the server of the test opened no port')
    let thrown: unknown
    try {
      await startPortalDevServer({ directory: where, apiUrl: 'http://127.0.0.1:1', port })
    } catch (error) {
      thrown = error
    }
    taken.stop(true)
    const fault = thrown as { code?: string; port?: number; message?: string }
    expect(fault.code).toBe('EADDRINUSE')
    expect(String(fault.port ?? fault.message)).toContain(String(port))
  })

  test('names the port taken and not the fault of Vite on its way out', async () => {
    // Vite is closed before the fault is thrown. A plugin that fails as it is closed must not take the place
    // of the fault the developer acts on: the port.
    const failing = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-failing-on-close-'))
    writeFileSync(join(failing, 'index.html'), ENTRY)
    writeFileSync(
      join(failing, 'vite.config.mjs'),
      `export default {
  plugins: [
    {
      name: 'a-fault-on-the-way-out',
      // What Vite awaits as it closes, alone and unguarded: a fault of it fails the closing of Vite.
      closeServer() {
        throw new Error('a fault on the way out')
      },
    },
  ],
}
`,
    )
    const taken = Bun.serve({ port: 0, fetch: () => new Response() })
    const { port } = taken
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    let thrown: unknown
    try {
      if (port === undefined) throw new Error('the server of the test opened no port')
      await startPortalDevServer({ directory: failing, apiUrl: 'http://127.0.0.1:1', port })
    } catch (error) {
      thrown = error
    } finally {
      logged.mockRestore()
      taken.stop(true)
      rmSync(failing, { recursive: true, force: true })
    }
    const fault = thrown as { code?: string }
    expect(fault.code).toBe('EADDRINUSE')
  })

  test('names the fault of Vite when its configuration makes it fail, and opens no port', async () => {
    const unconfigurable = mkdtempSync(join(tmpdir(), 'blueprint-portal-dev-unconfigurable-'))
    writeFileSync(join(unconfigurable, 'index.html'), ENTRY)
    // A plugin that fails once Vite read its configuration, after the file was loaded: Vite throws it up.
    writeFileSync(
      join(unconfigurable, 'vite.config.mjs'),
      `export default {
  plugins: [
    {
      name: 'a-fault-of-the-configuration',
      configResolved() {
        throw new Error('the configuration of the fixture is broken')
      },
    },
  ],
}
`,
    )
    // A port by its number, that is free: it is asked for, and must stay free.
    const probe = Bun.serve({ port: 0, fetch: () => new Response() })
    const port = probe.port
    probe.stop(true)
    if (port === undefined) throw new Error('the server of the test opened no port')
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const warned = spyOn(console, 'warn').mockImplementation(() => {})
    let thrown: unknown
    try {
      await startPortalDevServer({ directory: unconfigurable, apiUrl: 'http://127.0.0.1:1', port })
    } catch (error) {
      thrown = error
    } finally {
      logged.mockRestore()
      warned.mockRestore()
      rmSync(unconfigurable, { recursive: true, force: true })
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain('the configuration of the fixture is broken')
    // Nothing is written to the log: the fault is thrown to the caller, which names it.
    expect(logged).not.toHaveBeenCalled()
    expect(warned).not.toHaveBeenCalled()
    const free = Bun.serve({ port, fetch: () => new Response() })
    expect(free.port).toBe(port)
    free.stop(true)
  })

  test(`stops, and its port is free then`, async () => {
    const once = await startPortalDevServer({
      directory: where,
      apiUrl: 'http://127.0.0.1:1',
      port: 0,
    })
    // A connection kept alive, as a browser holds one.
    await fetch(`${once.url}/app.js`)
    await once.server.stop()
    const again = Bun.serve({ port: once.server.port, fetch: () => new Response() })
    again.stop(true)
  })
})
