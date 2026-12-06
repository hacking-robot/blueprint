/**
 * The portal for the browser tests, as a browser opens it: the application with
 * the portal on, serving the build of the portal on its own origin, as the image
 * does (architecture.md, D-17). The services that need a store are the stand-ins
 * of the contract tests, so nothing else has to run: no Compose project and no
 * database.
 *
 * The portal is built first, for production, so that the tests read the sources
 * as they are and not a build of another day.
 *
 * Playwright starts this server before the first test and stops it after the
 * last (`webServer` of playwright.config.ts). An agent that looks at the portal
 * by hand starts it the same way: `bun test/browser/serve.ts`.
 */
import { loadPortalFiles, PORTAL_DIRECTORY } from '../../src/portal/files'
import { createTestApp } from '../helpers/app'
import { buildThePortal } from '../helpers/portal-build'
import { PORT } from './address'

await buildThePortal()
const { app } = createTestApp({ portal: loadPortalFiles('', PORTAL_DIRECTORY) })

Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  fetch: (request) => app.fetch(request),
})
console.log(`The portal and its API are on http://127.0.0.1:${PORT}`)
