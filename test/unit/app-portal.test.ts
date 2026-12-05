import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ConfigError } from '../../src/config'
import { problemTypes } from '../../src/domain/problems'
import type { Logger } from '../../src/obs/logger'
import { loadPortalFiles, PORTAL_DIRECTORY, type PortalFiles } from '../../src/portal/files'
import { API_PATHS, isApiPath } from '../../src/portal/paths'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'

/** The entry page of the portal, as the fixture holds it. */
const ENTRY = '<!doctype html>\n<html lang="en">\n  <title>Blueprint</title>\n</html>\n'
/** What the file outside the files of the portal says. No answer may carry it. */
const OUTSIDE = 'a file outside the files of the portal'

/**
 * The whole answer of a socket to a request as a client writes it, read until
 * the socket closes. A `Request` cannot stand in for this: it resolves a
 * plain `..`, folds a doubled slash, and gives its URL whatever `Host` header
 * it is given.
 */
function ask(port: number, request: string): Promise<string> {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(request))
    let received = ''
    socket.on('data', (chunk) => (received += chunk.toString()))
    socket.on('close', () => done(received))
    socket.on('error', () => done(received))
  })
}

/** The answer of a socket to a plain `GET` of a path. */
const get = (port: number, target: string) =>
  ask(port, `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)

/** A directory with the files of a portal, and a file outside them. */
const where = mkdtempSync(join(tmpdir(), 'blueprint-portal-'))
const directory = resolve(where, 'portal')
mkdirSync(join(directory, 'assets'), { recursive: true })
mkdirSync(join(where, 'outside'))
writeFileSync(join(directory, 'index.html'), ENTRY)
writeFileSync(join(directory, 'assets', 'app-7f3a9c.js'), 'console.log("app")\n')
// Files as the build of the portal names them, with a hash of their content of eight characters.
writeFileSync(join(directory, 'assets', 'app-1a2b3c4d.js'), 'console.log("hashed")\n')
writeFileSync(join(directory, 'assets', 'index-CihXewK1.css'), 'body { color: red }\n')
writeFileSync(join(directory, 'with space.txt'), 'spaced\n')
// A file of the build that names a backend: the API makes the file from its setting instead.
writeFileSync(join(directory, 'config.json'), '{"apiBaseUrl":"https://stale.example"}')
writeFileSync(join(where, 'outside', 'secret.txt'), OUTSIDE)

/**
 * The files of the portal as a process holds them, from the files of this
 * test and what it overrides: loaded as the service loads them, which is where
 * the policy of their answers is made.
 */
const filesOf = (overrides: Partial<PortalFiles> = {}): PortalFiles =>
  loadPortalFiles(overrides.apiBaseUrl ?? '', overrides.directory ?? directory)

/** The application with the portal on. */
const portal = (overrides: Partial<PortalFiles> = {}) =>
  createTestApp({ portal: filesOf(overrides) }).app
const alice = { Authorization: basicCredentials('alice', HUMANS.alice) }

/** Holds a response to the 404 of a route that does not exist, which names the path asked for. */
async function expectNoRoute(response: Response, path: string) {
  expect(response.status).toBe(404)
  expect(response.headers.get('Content-Type')).toBe('application/problem+json')
  expect(await response.json()).toMatchObject({
    type: `https://blueprint.example/problems/${problemTypes.notFound}`,
    detail: 'No route exists at this path or identifier.',
    instance: path,
  })
}

afterAll(() => rmSync(where, { recursive: true, force: true }))

describe("the paths that stay the API's", () => {
  test('are the five the documents name', () => {
    expect(API_PATHS).toEqual(['/v1', '/docs', '/mcp', '/healthz', '/readyz'])
  })

  test('a path is one of them, or lies under one of them', () => {
    for (const path of [
      '/v1',
      '/v1/',
      '/v1/whoami',
      '/docs',
      '/docs/',
      '/docs/x',
      '/mcp',
      '/mcp/x',
      '/healthz',
      '/readyz',
    ]) {
      expect(isApiPath(path)).toBe(true)
    }
    for (const path of [
      '/',
      '/d/123',
      '/v10',
      '/v1x/whoami',
      '/V1/whoami',
      '/docsx',
      '/config.json',
      '/mydocs',
      '/healthz2',
    ]) {
      expect(isApiPath(path)).toBe(false)
    }
  })
})

describe('the portal switched off', () => {
  test('/ answers 404, as a route that does not exist', async () => {
    await expectNoRoute(await createTestApp().app.request('/'), '/')
  })

  test('nothing of the portal is served, and no handler of it is registered', async () => {
    const { app } = createTestApp()
    await expectNoRoute(await app.request('/config.json'), '/config.json')
    await expectNoRoute(await app.request('/d/123'), '/d/123')
    // The switch adds one registration, a middleware on every path, last of all. It is counted, not
    // named: its handler has no name, and a test that looked for one by name could not fail.
    const shape = (routes: typeof app.routes) => routes.map(({ method, path }) => [method, path])
    const switchedOn = shape(portal().routes)
    expect(switchedOn.slice(0, -1)).toEqual(shape(app.routes))
    expect(switchedOn.at(-1)).toEqual(['ALL', '/*'])
  })
})

/** The policy of a page served by the portal that calls its own origin, directive for directive. */
const POLICY =
  "base-uri 'self'; connect-src 'self'; default-src 'self'; font-src 'self'; form-action 'self'; " +
  "frame-ancestors 'self'; img-src 'self' data: blob:; object-src 'none'; script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'"

/** The directives of a policy by name, each with what it allows. */
const directivesOf = (policy: string) =>
  new Map(
    policy.split('; ').map((directive) => {
      const [name, ...allows] = directive.split(' ')
      return [name, allows] as const
    }),
  )

describe('the content security policy of the pages', () => {
  test('every answer for the portal carries it, and an answer of the API does not', async () => {
    const app = portal()
    const answers: [string, RequestInit | undefined][] = [
      ['/', undefined],
      ['/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10?v=2', undefined],
      ['/assets/app-7f3a9c.js', undefined],
      ['/config.json', undefined],
      ['/', { method: 'HEAD' }],
      ['/config.json', { method: 'HEAD' }],
    ]
    for (const [path, init] of answers) {
      const response = await app.request(path, init)
      expect(response.status, `${init?.method ?? 'GET'} ${path}`).toBe(200)
      expect(
        response.headers.get('Content-Security-Policy'),
        `${init?.method ?? 'GET'} ${path}`,
      ).toBe(POLICY)
    }
    // Asked with the validator it holds: the 304 carries it as the 200 does.
    const etag = (await app.request('/')).headers.get('ETag') ?? ''
    const held = await app.request('/', { headers: { 'If-None-Match': etag } })
    expect(held.status).toBe(304)
    expect(held.headers.get('Content-Security-Policy')).toBe(POLICY)
    // A route of the API answers as it does with the portal off: no policy of the portal on it. The
    // reference page of the API (`/docs`) has a policy of its own, which names the CDN of Scalar.
    for (const path of ['/v1/whoami', '/healthz']) {
      const response = await app.request(path, { headers: alice })
      expect(response.headers.get('Content-Security-Policy'), path).toBeNull()
    }
    const reference = await app.request('/docs')
    expect(reference.headers.get('Content-Security-Policy')).toContain('cdn.jsdelivr.net')
    expect(reference.headers.get('Content-Security-Policy')).not.toBe(POLICY)
  })

  test('runs no script and loads nothing from another origin', () => {
    const policy = directivesOf(POLICY)
    // Nothing falls back to a wider rule than the portal itself, and no directive allows every origin.
    expect(policy.get('default-src')).toEqual(["'self'"])
    expect(policy.get('script-src')).toEqual(["'self'"])
    expect([...policy.values()].flat()).not.toContain('*')
    expect([...policy.values()].flat()).not.toContain("'unsafe-eval'")
    // An inline script is not run: only the files of the build are.
    expect(policy.get('script-src')).not.toContain("'unsafe-inline'")
    expect(policy.get('object-src')).toEqual(["'none'"])
    expect(policy.get('base-uri')).toEqual(["'self'"])
    expect(policy.get('form-action')).toEqual(["'self'"])
    expect(policy.get('frame-ancestors')).toEqual(["'self'"])
  })

  test('lets styles be written into the page, which Mantine does as it draws', () => {
    expect(directivesOf(POLICY).get('style-src')).toEqual(["'self'", "'unsafe-inline'"])
  })

  test('lets a page show what the API answered, and call the API where its address says', async () => {
    expect(directivesOf(POLICY).get('img-src')).toEqual(["'self'", 'data:', 'blob:'])
    expect(directivesOf(POLICY).get('connect-src')).toEqual(["'self'"])
    const elsewhere = directivesOf(
      (await portal({ apiBaseUrl: 'https://api.example.com' }).request('/')).headers.get(
        'Content-Security-Policy',
      ) ?? '',
    )
    expect(elsewhere.get('connect-src')).toEqual(["'self'", 'https://api.example.com'])
    // Every other directive is the same.
    const own = directivesOf(POLICY)
    expect([...elsewhere.keys()].sort()).toEqual([...own.keys()].sort())
    for (const name of own.keys()) {
      if (name !== 'connect-src') expect(elsewhere.get(name), name).toEqual(own.get(name))
    }
  })
})

describe('the cache of the files', () => {
  const IMMUTABLE = 'public, max-age=31536000, immutable'

  test('a file whose name carries a hash of its content is kept for a year, and not asked for again', async () => {
    const app = portal()
    for (const path of [
      '/assets/app-1a2b3c4d.js',
      '/assets/index-CihXewK1.css',
      // Under an encoding of its name, as a browser may send it, under a trailing slash, and with `..`
      // written in the path: the same file. (A `Request` folds a plain `..` before the server reads it.)
      '/assets/app%2D1a2b3c4d.js',
      '/assets/app-1a2b3c4d.js/',
      '/assets/../assets/app-1a2b3c4d.js',
    ]) {
      const response = await app.request(path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('Content-Type'), path).not.toContain('text/html')
      expect(response.headers.get('Cache-Control'), path).toBe(IMMUTABLE)
      // The validator stays: a `HEAD` and a 304 carry the same rule.
      const head = await app.request(path, { method: 'HEAD' })
      expect(head.headers.get('Cache-Control'), path).toBe(IMMUTABLE)
      const held = await app.request(path, {
        headers: { 'If-None-Match': response.headers.get('ETag') ?? '' },
      })
      expect(held.status, path).toBe(304)
      expect(held.headers.get('Cache-Control'), path).toBe(IMMUTABLE)
    }
  })

  test('every other file is asked for again, as the entry page is', async () => {
    const app = portal()
    // The name has no hash of eight characters, or none at all, the file is not there, or the path
    // leaves `assets/`: the entry page answers, or a file that is not kept.
    for (const path of [
      '/',
      '/index.html',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10',
      '/config.json',
      '/assets/app-7f3a9c.js',
      '/assets/app.js',
      '/assets/missing-1a2b3c4d.js',
      '/assets/missing-abcdefghijklmnop.js',
      '/assets/app-1a2b3c4d.js.map',
      '/ASSETS/app-1a2b3c4d.js',
      '/elsewhere/app-1a2b3c4d.js',
    ]) {
      const response = await app.request(path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('Cache-Control'), path).toBe('no-cache')
    }
    expect(await (await app.request('/assets/app-1a2b3c4d.js.map')).text()).toBe(ENTRY)
  })
})

describe('the portal switched on', () => {
  test('/ answers the entry page, with the headers of every route and no caching', async () => {
    const response = await portal().request('/')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/html;charset=utf-8')
    expect(response.headers.get('Cache-Control')).toBe('no-cache')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(response.headers.get('X-Request-Id')).toMatch(/^[\da-f-]{36}$/)
    expect(await response.text()).toBe(ENTRY)
  })

  test('every route of the portal answers the entry page', async () => {
    const app = portal()
    // The routes of ui.md, section 12, and a path that is nobody's.
    for (const path of [
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10/v/4',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10/edit',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10/header',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10/versions',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10/assets',
      '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10/activity',
      '/search?q=replication',
      '/c/applications',
      '/c/applications/checkout?path=prd',
      '/new',
      '/admin/collections',
      '/nothing-here',
      '/nothing/here/',
    ]) {
      const response = await app.request(path)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(ENTRY)
    }
  })

  test('a file of the portal is sent with its type', async () => {
    const script = await portal().request('/assets/app-7f3a9c.js')
    expect(script.status).toBe(200)
    expect(script.headers.get('Content-Type')).toBe('text/javascript;charset=utf-8')
    expect(script.headers.get('Cache-Control')).toBe('no-cache')
    expect(await script.text()).toBe('console.log("app")\n')
    // The name of a file is decoded once, as a browser sends it.
    const spaced = await portal().request('/with%20space.txt')
    expect(spaced.status).toBe(200)
    expect(await spaced.text()).toBe('spaced\n')
    // The entry page under its own name.
    expect(await (await portal().request('/index.html')).text()).toBe(ENTRY)
  })

  test('a file that is not there is the entry page, as a route is', async () => {
    const response = await portal().request('/assets/missing-9a8b.js')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/html;charset=utf-8')
    expect(await response.text()).toBe(ENTRY)
  })

  test('config.json carries the backend address, empty when the portal calls its own origin', async () => {
    const own = await portal().request('/config.json')
    expect(own.status).toBe(200)
    expect(own.headers.get('Content-Type')).toBe('application/json; charset=utf-8')
    expect(own.headers.get('Cache-Control')).toBe('no-cache')
    // Small, and made from a setting: it is sent whole each time.
    expect(own.headers.get('ETag')).toBeNull()
    expect(await own.json()).toEqual({ apiBaseUrl: '' })

    const elsewhere = await portal({ apiBaseUrl: 'https://api.example.com' }).request(
      '/config.json',
    )
    expect(await elsewhere.json()).toEqual({ apiBaseUrl: 'https://api.example.com' })
  })

  test('config.json is made from the setting, and never read from the files of the build', async () => {
    // The fixture has a config.json of its own, which names another backend.
    const response = await portal({ apiBaseUrl: 'https://api.example.com' }).request('/config.json')
    expect(await response.text()).not.toContain('stale.example')
  })

  test('the config.json of the directory is not sent under another spelling that names it', async () => {
    // Each of these names the config.json of the fixture, once resolved, and that file says another
    // backend. They were served as they were, with that address (the review of P2). The URL parser
    // folds a `%2e%2e` into the path, so `/x/%2e%2e/config.json` is the one path that asks for the config.
    const app = portal({ apiBaseUrl: 'https://api.example.com' })
    for (const path of [
      '/config.json/',
      '//config.json',
      '///config.json',
      '/config.json/.',
      '/%2fconfig.json',
      '/config.json%2f',
      '/Config.json/',
    ]) {
      const response = await app.request(path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('Content-Type'), path).toBe('text/html;charset=utf-8')
      expect(await response.text(), path).toBe(ENTRY)
    }
    // The one spelling that asks for the config gets the one made from the setting.
    const asked = await app.request('/config.json')
    expect(await asked.text()).toBe('{"apiBaseUrl":"https://api.example.com"}')
  })

  test('a path the system cannot open is the entry page, not a 500', async () => {
    // `Bun.file` throws for a path longer than the system takes: 1,024 bytes on macOS and 4,096 on
    // Linux. The lengths are over the one and over the other, so that each system tells the answer
    // that was, a 500, from the one that is (the review of P2).
    const app = portal()
    for (const length of [1_100, 4_100, 20_000]) {
      const response = await app.request(`/${'a'.repeat(length)}`)
      expect(response.status, `a path of ${length}`).toBe(200)
      expect(await response.text()).toBe(ENTRY)
    }
  })

  test('HEAD answers the headers of the GET and no body', async () => {
    const page = await portal().request('/', { method: 'HEAD' })
    expect(page.status).toBe(200)
    expect(page.headers.get('Content-Type')).toBe('text/html;charset=utf-8')
    expect(page.headers.get('Content-Length')).toBe(String(Buffer.byteLength(ENTRY)))
    expect(page.headers.get('ETag')).toBeTruthy()
    expect(await page.text()).toBe('')
    const config = await portal().request('/config.json', { method: 'HEAD' })
    expect(config.status).toBe(200)
    expect(config.headers.get('Content-Length')).toBe(
      String(Buffer.byteLength('{"apiBaseUrl":""}')),
    )
    expect(await config.text()).toBe('')
  })

  test('a validator makes a second read cheap', async () => {
    const app = portal()
    const first = await app.request('/')
    const etag = first.headers.get('ETag') ?? ''
    expect(etag).toMatch(/^"[\da-f]+-[\da-f]+"$/)
    const again = await app.request('/', { headers: { 'If-None-Match': etag } })
    expect(again.status).toBe(304)
    expect(again.headers.get('ETag')).toBe(etag)
    expect(again.headers.get('Cache-Control')).toBe('no-cache')
    expect(await again.text()).toBe('')
    // The list may hold several, compared without regard to weakness, and `*` is any file (RFC 9110, 13.1.2).
    for (const held of [`W/${etag}`, `"other", ${etag}`, '*']) {
      expect((await app.request('/', { headers: { 'If-None-Match': held } })).status).toBe(304)
    }
    expect(
      (await app.request('/', { method: 'HEAD', headers: { 'If-None-Match': etag } })).status,
    ).toBe(304)
    expect((await app.request('/', { headers: { 'If-None-Match': '"other"' } })).status).toBe(200)
    // The validator of another file is not this one's.
    const script = await app.request('/assets/app-7f3a9c.js', {
      headers: { 'If-None-Match': etag },
    })
    expect(script.status).toBe(200)
    expect(script.headers.get('ETag')).not.toBe(etag)
  })

  test('the validator follows the file', async () => {
    const before = (await portal().request('/')).headers.get('ETag') ?? ''
    const changed = `${ENTRY}<!-- changed -->\n`
    writeFileSync(join(directory, 'index.html'), changed)
    try {
      const response = await portal().request('/', { headers: { 'If-None-Match': before } })
      expect(response.status).toBe(200)
      expect(response.headers.get('ETag')).not.toBe(before)
      expect(await response.text()).toBe(changed)
    } finally {
      writeFileSync(join(directory, 'index.html'), ENTRY)
    }
  })

  test('the paths of the API stay routes of the API', async () => {
    const app = portal()
    // A route of the API answers as it does with the portal off.
    const refused = await app.request('/v1/whoami')
    expect(refused.status).toBe(401)
    expect(refused.headers.get('Content-Type')).toBe('application/problem+json')
    const signedIn = await app.request('/v1/whoami', { headers: alice })
    expect(signedIn.status).toBe(200)
    expect(await signedIn.text()).toBe(
      await (await createTestApp().app.request('/v1/whoami', { headers: alice })).text(),
    )
    // Under a path of the API, a route that does not exist is the API's 404, not the entry page.
    await expectNoRoute(
      await app.request('/v1/nothing-here', { headers: alice }),
      '/v1/nothing-here',
    )
    // Also when the spelling was sent in a form that decodes to a path of the API.
    await expectNoRoute(await app.request('/v1%2Fnothing-here'), '/v1%2Fnothing-here')
    await expectNoRoute(await app.request('/docs/'), '/docs/')
    await expectNoRoute(await app.request('/docs/anything'), '/docs/anything')
    await expectNoRoute(await app.request('/healthz/x'), '/healthz/x')
    await expectNoRoute(await app.request('/readyz/x'), '/readyz/x')
    // `/mcp` is a route of R2, built by nothing yet: it stays the API's 404.
    await expectNoRoute(await app.request('/mcp'), '/mcp')
    await expectNoRoute(await app.request('/mcp/x'), '/mcp/x')
    // And the routes that exist answer as the API.
    const docs = await app.request('/docs')
    expect(docs.status).toBe(200)
    expect(docs.headers.get('Content-Type')).toContain('text/html')
    expect(await docs.text()).not.toBe(ENTRY)
    expect(await (await app.request('/healthz')).json()).toMatchObject({ status: 'ok' })
    expect((await app.request('/readyz')).status).toBe(200)
    expect((await app.request('/v1/openapi.json')).status).toBe(200)
  })

  test("a write is never the portal's: the API answers 404, as with the portal off", async () => {
    const app = portal()
    for (const [method, path] of [
      ['POST', '/'],
      ['POST', '/d/123'],
      ['PUT', '/d/123'],
      ['PATCH', '/config.json'],
      ['DELETE', '/assets/app-7f3a9c.js'],
    ] as const) {
      await expectNoRoute(await app.request(path, { method, body: 'x' }), path)
    }
  })

  test('nothing outside the files of the portal is sent', async () => {
    const app = portal()
    // A `..` written with an encoded slash reaches the handler as it was sent, and so does a
    // doubled one: without the guard each names the file outside.
    for (const path of [
      '/../outside/secret.txt',
      '/%2e%2e/outside/secret.txt',
      '/..%2foutside%2fsecret.txt',
      '/%2e%2e%2foutside%2fsecret.txt',
      '/assets/..%2f..%2foutside%2fsecret.txt',
      '/assets/%2e%2e%2f%2e%2e%2foutside%2fsecret.txt',
      '/x/%2e%2e/%2e%2e/outside/secret.txt',
      '/..%5coutside%5csecret.txt',
      '/%252e%252e/outside/secret.txt',
    ]) {
      const response = await app.request(path)
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toBe(ENTRY)
      expect(text).not.toContain(OUTSIDE)
    }
  })

  test('a path that cannot be the name of a file is the entry page', async () => {
    // An encoding that is not valid, and a NUL byte, which Bun refuses in the path of a file.
    for (const path of ['/%zz', '/a%00b', '/assets/%E0%A4%A']) {
      const response = await portal().request(path)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(ENTRY)
    }
  })

  test('a request on a socket is answered the same', async () => {
    // `app.request` makes a `Request`, whose URL resolves a plain `..`. On a socket the request
    // line arrives as the client wrote it.
    const app = portal()
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    const { port } = server
    if (port === undefined) throw new Error('the server of the test opened no port')
    try {
      for (const target of [
        '/assets/..%2f..%2foutside%2fsecret.txt',
        '/..%2foutside%2fsecret.txt',
        '/../outside/secret.txt',
        '/%2e%2e/outside/secret.txt',
        '/assets/../../outside/secret.txt',
      ]) {
        const answer = await get(port, target)
        expect(answer).toContain('200 OK')
        expect(answer).toContain(ENTRY.trim())
        expect(answer).not.toContain(OUTSIDE)
      }
      const page = await get(port, '/')
      expect(page).toContain(ENTRY.trim())
      expect(page.toLowerCase()).toContain(`content-length: ${Buffer.byteLength(ENTRY)}`)
      expect(page).toMatch(/^X-Request-Id: [\da-f-]{36}/m)
      expect(page).toContain('X-Content-Type-Options: nosniff')
      // A doubled slash and a trailing one reach the handler as they were sent, and name the
      // config.json of the directory, which says another backend and is never sent.
      for (const target of ['//config.json', '/config.json/', '/%2fconfig.json']) {
        const answer = await get(port, target)
        expect(answer, target).toContain('200 OK')
        expect(answer, target).toContain(ENTRY.trim())
        expect(answer, target).not.toContain('stale.example')
      }
      // A path longer than the system takes to open one, 4,096 bytes in the image.
      const long = await get(port, `/${'a'.repeat(16_000)}`)
      expect(long).toContain('200 OK')
      expect(long).toContain(ENTRY.trim())
      // Bun gives no length to a body it must not send: the answer names it.
      const head = await ask(
        port,
        'HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
      )
      expect(head).toContain('200 OK')
      expect(head.toLowerCase()).toContain(`content-length: ${Buffer.byteLength(ENTRY)}`)
      expect(head.endsWith('\r\n\r\n')).toBe(true)
      expect(head).not.toContain('Blueprint')
    } finally {
      server.stop(true)
    }
  })

  test("a request whose Host header is not a host is the API's 404, as with the portal off, and nothing is logged at error", async () => {
    // Bun builds `request.url` from the `Host` header: with one that is not a host, and with none
    // at all on HTTP/1.0, it is a string that is not a URL. The middleware of the portal read it
    // with `new URL`, which threw: a 500 where the API answers 404 with the portal off, and a line
    // at `error` for each request (the second review of P2). A `Request` cannot be given such a
    // header: its URL is the one it was made with.
    const errors: string[] = []
    const logger = {
      child: () => logger,
      debug() {},
      info() {},
      warn() {},
      error(fields: unknown, message?: string) {
        errors.push(message ?? String(fields))
      },
    } as unknown as Logger
    const server = Bun.serve({
      port: 0,
      fetch: createTestApp({ portal: filesOf(), logger }).app.fetch,
    })
    const { port } = server
    if (port === undefined) throw new Error('the server of the test opened no port')
    try {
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
        for (const path of ['/', '/config.json', '/d/123']) {
          const sent = `${host || `${version} without a Host header`} ${path}`
          const answer = await ask(
            port,
            `GET ${path} ${version}\r\n${host}Connection: close\r\n\r\n`,
          )
          expect(answer.split('\r\n')[0], sent).toMatch(/^HTTP\/1\.[01] 404 /)
          expect(answer, sent).toContain('application/problem+json')
          // Nothing of the portal is sent to a request whose URL cannot be read.
          expect(answer, sent).not.toContain('<title>Blueprint</title>')
        }
      }
      // Each was a line at `error`, with the stack of a `TypeError`.
      expect(errors).toEqual([])
      // And the portal is served after them.
      expect(await get(port, '/')).toContain(ENTRY.trim())
    } finally {
      server.stop(true)
    }
  })

  test('a Range is answered with the part asked for, by Bun', async () => {
    // Measured on Bun 1.4.5: a file sent under Bun.serve is asked for by bytes. The validator and
    // the headers of the whole answer are there as well.
    const server = Bun.serve({ port: 0, fetch: portal().fetch })
    const { port } = server
    if (port === undefined) throw new Error('the server of the test opened no port')
    try {
      const response = await fetch(`http://127.0.0.1:${port}/assets/app-7f3a9c.js`, {
        headers: { Range: 'bytes=0-6' },
      })
      expect(response.status).toBe(206)
      expect(response.headers.get('Content-Range')).toBe('bytes 0-6/19')
      expect(response.headers.get('Cache-Control')).toBe('no-cache')
      expect(response.headers.get('ETag')).toMatch(/^"[\da-f]+-[\da-f]+"$/)
      expect(await response.text()).toBe('console')
    } finally {
      server.stop(true)
    }
  })

  test('the document of the API is the same as with the portal off', async () => {
    const off = await (await createTestApp().app.request('/v1/openapi.json')).text()
    const on = await (await portal().request('/v1/openapi.json')).text()
    expect(on).toBe(off)
  })
})

describe('loadPortalFiles', () => {
  test('gives the directory of the files, the address of the backend, and the policy that allows the API at that address', () => {
    const files = loadPortalFiles('https://api.example.com', join(where, 'portal'))
    expect(files.directory).toBe(directory)
    expect(files.apiBaseUrl).toBe('https://api.example.com')
    expect(files.contentSecurityPolicy).toContain("connect-src 'self' https://api.example.com;")
  })

  test('names the origin alone of the API in the policy, and none when the portal calls its own', () => {
    // The address may carry a path, a query or a fragment, and a port: a page calls the origin.
    expect(
      loadPortalFiles('http://localhost:4000/blueprint?x=1#y', directory).contentSecurityPolicy,
    ).toContain("connect-src 'self' http://localhost:4000;")
    expect(loadPortalFiles('', directory).contentSecurityPolicy).toContain("connect-src 'self';")
    // Not an address: the portal is allowed its own origin, and nothing else.
    expect(loadPortalFiles('api:3000', directory).contentSecurityPolicy).toContain(
      "connect-src 'self';",
    )
  })

  test('names the switch when the portal has no entry page there', () => {
    let thrown: unknown
    try {
      loadPortalFiles('', where)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ConfigError)
    expect((thrown as ConfigError).issues).toEqual([
      { name: 'PORTAL_ENABLED', message: expect.stringContaining(where) },
    ])
    expect((thrown as ConfigError).message).toContain('PORTAL_ENABLED:')
  })

  test('looks for the files in web/dist, beside the sources of the API', () => {
    expect(PORTAL_DIRECTORY).toBe(resolve(import.meta.dir, '..', '..', 'web', 'dist'))
  })
})
