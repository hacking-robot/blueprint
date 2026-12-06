import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { loadPortalFiles } from '../../src/portal/files'
import { contentSecurityPolicy } from '../../src/portal/policy'
import { createTestApp } from '../helpers/app'

const REPOSITORY = join(import.meta.dir, '..', '..')
/** Where the build writes, as the stage `portal` of the image does (`bun run build` in `web/`). */
const DIST = join(REPOSITORY, 'web', 'dist')
const API = 'https://api.example.com'
const IMMUTABLE = 'public, max-age=31536000, immutable'

/** The directives of a policy by name, each with what it allows. */
const directivesOf = (policy: string) =>
  new Map(
    policy.split('; ').map((directive) => {
      const [name, ...allows] = directive.split(' ')
      return [name, allows] as const
    }),
  )

/** The files of the build, by their path from its root. */
async function filesOfTheBuild(): Promise<string[]> {
  const files = await Array.fromAsync(
    new Bun.Glob('**/*').scan({ cwd: DIST, onlyFiles: true, dot: true }),
  )
  return (files ?? []).sort()
}

/** Builds the portal where the API looks for its files. */
async function buildThePortal(): Promise<void> {
  const built = Bun.spawn(['bun', 'run', 'build'], {
    cwd: join(REPOSITORY, 'web'),
    // For production, as the stage `portal` of the image builds it, where NODE_ENV is not set and Vite chooses
    // production. `bun test` runs with NODE_ENV=test, and the build inherited it until the fourth review of P3:
    // Vite bundled the portal as for development, and these tests read a build that no image serves.
    env: { ...process.env, NODE_ENV: 'production' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const said = (await new Response(built.stdout).text()) + (await new Response(built.stderr).text())
  const code = await built.exited
  if (code !== 0) throw new Error(`the build of the portal ended with ${code}: ${said}`)
}

/** The API with the portal on, serving the build. */
let api: ReturnType<typeof createTestApp>['app']

beforeAll(async () => {
  await buildThePortal()
  api = createTestApp({ portal: loadPortalFiles(API, DIST) }).app
})

describe('what the build of the portal gives the API', () => {
  test('an entry page that is asked for again on every load, and that carries the policy', async () => {
    const page = await api.request('/')
    expect(page.status).toBe(200)
    expect(page.headers.get('Content-Type')).toBe('text/html;charset=utf-8')
    expect(page.headers.get('Cache-Control')).toBe('no-cache')
    const html = await page.text()
    // The one in the page is for a host that adds no header: the same directives but for two.
    const inThePage = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)
    expect(inThePage, 'the entry page carries the policy').not.toBeNull()
    const ofThePage = directivesOf(inThePage?.[1] ?? '')
    const ofTheApi = directivesOf(contentSecurityPolicy({ apiOrigin: API }))
    expect([...ofThePage.keys()].sort()).toEqual(
      [...ofTheApi.keys()].filter((name) => name !== 'frame-ancestors').sort(),
    )
    for (const [name, allows] of ofThePage) {
      if (name === 'connect-src') {
        // A build carries no address: every secure origin, where the API gives the one it knows.
        expect(allows).toEqual(["'self'", 'https:'])
      } else {
        const ofTheServer = ofTheApi.get(name)
        if (ofTheServer === undefined) throw new Error(`the API gives no ${name}`)
        expect(allows, name).toEqual(ofTheServer)
      }
    }
  })

  test('no inline script, and nothing loaded from another origin', async () => {
    const html = await (await api.request('/')).text()
    // A script without `src` is one that runs from the page, which the policy refuses.
    const tags = html.match(/<script[^>]*>|<link[^>]*>/g) ?? []
    expect(tags.length).toBeGreaterThan(0)
    for (const tag of tags) {
      expect(tag, tag).not.toContain('nonce=')
      if (tag.startsWith('<script')) {
        expect(tag, tag).toMatch(/^<script type="module" crossorigin src="\/assets\/[^"]+">$/)
      } else {
        expect(tag, tag).toMatch(/^<link rel="[^"]+" crossorigin href="\/assets\/[^"]+">$/)
        expect(tag, tag).toMatch(/rel="(stylesheet|modulepreload|icon)"/)
      }
    }
    expect(html).not.toContain('__BLUEPRINT_NONCE__')
    // The placeholder of the portal is drawn over.
    expect(html).toContain('<div id="root">')
  })

  test('every file under assets/ is named with a hash, and is kept for a year', async () => {
    const files = (await filesOfTheBuild()).filter((file) => file.startsWith('assets/'))
    expect(files.length).toBeGreaterThan(1)
    expect(
      files.filter((file) => !/^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(file)),
    ).toEqual([])
    for (const file of files) {
      const response = await api.request(`/${file}`)
      expect(response.status, file).toBe(200)
      expect(response.headers.get('Content-Type'), file).not.toContain('text/html')
      expect(response.headers.get('Cache-Control'), file).toBe(IMMUTABLE)
      // What was built is what is sent.
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(
        new Uint8Array(await Bun.file(join(DIST, file)).arrayBuffer()),
      )
    }
  })

  test('the build is one for production, as the stage of the image makes it', async () => {
    // `bun test` runs with NODE_ENV=test, and a build that inherits it bundles the portal as for development
    // (measured on 2026-12-05: 7,936 modules against 7,930, the file of the entry at 744 KB against 508 KB, every
    // element written with the `jsxDEV` of React, which names the file of the checkout and its line). Until the
    // fourth review of P3 these tests read that build, and the suite never saw the one the image serves, where
    // NODE_ENV is not set and Vite builds for production.
    const files = (await filesOfTheBuild()).filter((file) => file.startsWith('assets/'))
    expect(files.length).toBeGreaterThan(1)
    for (const file of files) {
      const text = await Bun.file(join(DIST, file)).text()
      // The runtime of React as it is in development, and the path of the checkout on the machine that built.
      expect(text, file).not.toContain('jsxDEV')
      expect(text, file).not.toContain(REPOSITORY)
    }
  })

  test('nothing else is in the build, and nothing else is kept', async () => {
    // The entry page, the hashed assets, and no config.json: the API makes that from its setting.
    const files = await filesOfTheBuild()
    expect(files.filter((file) => file !== 'index.html' && !file.startsWith('assets/'))).toEqual([])
    expect(files.includes('index.html')).toBe(true)
    const config = await api.request('/config.json')
    expect(await config.text()).toBe(`{"apiBaseUrl":"${API}"}`)
    expect(config.headers.get('Cache-Control')).toBe('no-cache')
    // Every route of the portal answers the entry page, which is asked for again.
    for (const path of ['/signin', '/d/0192d2f0-2f47-7c46-a1f8-8d5b6c3e9a10', '/nothing-here']) {
      const response = await api.request(path)
      expect(response.status, path).toBe(200)
      expect(await response.text(), path).toContain('<div id="root">')
      expect(response.headers.get('Cache-Control'), path).toBe('no-cache')
    }
  })

  test('a hashed asset that is not in the build is the entry page, and is not kept', async () => {
    // Between two releases a page a browser kept may ask for a file the new build no longer has.
    const gone = await api.request('/assets/gone-1a2b3c4d.js')
    expect(gone.status).toBe(200)
    expect(gone.headers.get('Content-Type')).toBe('text/html;charset=utf-8')
    expect(gone.headers.get('Cache-Control')).toBe('no-cache')
  })
})
