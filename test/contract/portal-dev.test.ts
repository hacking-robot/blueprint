import { expect, spyOn, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startPortalDevServer } from '../../src/portal/dev-server'

const REPOSITORY = join(import.meta.dir, '..', '..')
/** The portal as a checkout holds it, with the configuration its dev server reads (`vite.config.ts`). */
const PORTAL = join(REPOSITORY, 'web')
const ROUTE_TREE = join(PORTAL, 'src', 'routeTree.gen.ts')
/** What the generator of the route tree makes beside a checkout, when its directory is not named for it. */
const STRAY = join(REPOSITORY, '.tanstack')

test('the dev server writes the route tree of a checkout with none inside the portal, from wherever the process runs', async () => {
  // The service `web` of Compose runs the script of the dev server from the root of the repository, as a
  // user that may write nothing there. The generator of the route tree reads its temporary directory relative
  // to the directory the process runs in, and not to the root of Vite: with the default it wrote there, and
  // wrote no route tree in the container, so the portal could not load (measured on 2026-12-05). The
  // configuration of the portal names the directory from its own files. This test runs from the root of the
  // repository too, as the container does, and on a checkout with no route tree.
  const said = [spyOn(console, 'log'), spyOn(console, 'info')].map((spy) =>
    spy.mockImplementation(() => {}),
  )
  const kept = existsSync(ROUTE_TREE) ? readFileSync(ROUTE_TREE, 'utf8') : undefined
  rmSync(ROUTE_TREE, { force: true })
  rmSync(STRAY, { recursive: true, force: true })
  try {
    const dev = await startPortalDevServer({
      directory: PORTAL,
      apiUrl: 'http://127.0.0.1:1',
      port: 0,
    })
    try {
      // The generator runs as Vite starts, before any request is answered.
      const end = performance.now() + 10_000
      while (!existsSync(ROUTE_TREE) && performance.now() < end) await Bun.sleep(50)
      expect(existsSync(ROUTE_TREE), 'the route tree is written').toBe(true)
      expect(existsSync(STRAY), 'nothing is written at the root of the repository').toBe(false)
      expect(existsSync(join(PORTAL, '.tanstack', 'tmp'))).toBe(true)
      // And what was written is the tree of the routes of the portal.
      expect(readFileSync(ROUTE_TREE, 'utf8')).toContain("from './routes/signin'")
    } finally {
      await dev.server.stop()
    }
  } finally {
    // The tree as the tests of the portal leave it, or none: `bun run typecheck` writes the generated one.
    if (kept === undefined) rmSync(ROUTE_TREE, { force: true })
    else writeFileSync(ROUTE_TREE, kept)
    rmSync(STRAY, { recursive: true, force: true })
    for (const spy of said) spy.mockRestore()
  }
})
