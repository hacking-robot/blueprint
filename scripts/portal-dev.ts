import { ConfigError } from '../src/config'
import { type PortalDevServer, startPortalDevServer } from '../src/portal/dev-server'

// `bun scripts/portal-dev.ts`, as the Compose service `web` runs it (architecture, D-17).
//
// The dev server of the portal for `bun run dev`, which starts it when PORTAL_ENABLED is on: it
// is the dev server of Vite, it serves the files of `web/` as they are on the host, with hot
// reload, and it sends the paths of the API to the `api` container, so that the browser sees one
// origin (src/portal/dev-server.ts). It runs on the image of the dev server of the portal, which
// holds the dependencies of `web/`: the service image holds none of them.
//
//   PORTAL_DEV_DIRECTORY   the files of the portal: the `web/` of the Compose file, mounted
//   PORTAL_DEV_API_URL     the API the paths of the API are sent to: the service `api`
//   PORT                   the port it listens on: 5173

const USAGE =
  'Usage: PORTAL_DEV_DIRECTORY=<the files of the portal> PORTAL_DEV_API_URL=<the address of the API> bun scripts/portal-dev.ts'

/** Waits for the server to stop, and ends the process with the code given. */
async function stop(server: PortalDevServer, signal: string, code: number): Promise<never> {
  console.log(`the dev server of the portal stops (${signal})`)
  try {
    await server.stop()
  } finally {
    process.exit(code)
  }
}

const directory = process.env.PORTAL_DEV_DIRECTORY
const apiUrl = process.env.PORTAL_DEV_API_URL
if (directory === undefined || apiUrl === undefined) {
  console.error(USAGE)
  process.exit(1)
}

try {
  const { server, url } = await startPortalDevServer({
    directory,
    apiUrl,
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
  })
  console.log(
    `the dev server of the portal listens on ${url}/, and sends the paths of the API to ${apiUrl}`,
  )
  // Stops on Ctrl-C and on SIGTERM with the code 0, as the service does: `bun run dev` stops its
  // container with SIGTERM, and one whose process is still there when its grace is over is killed.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void stop(server, signal, 0))
  }
} catch (error) {
  // The portal has no entry page where the directory says: named as the dev server's variable that is wrong.
  if (!(error instanceof ConfigError)) throw error
  console.error(error.message)
  process.exit(1)
}
