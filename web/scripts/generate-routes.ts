// Writes src/routeTree.gen.ts from the route files, without starting Vite.
// `bun run dev` and `bun run build` write it too; this is for the checks and the tests,
// which read it.

import { fileURLToPath } from 'node:url'
import { Generator, getConfig } from '@tanstack/router-generator'

const root = process.cwd()
// The temporary directory of the generator is named from this file, as vite.config.ts names it.
const config = await getConfig(
  {
    routesDirectory: './src/routes',
    tmpDir: fileURLToPath(new URL('../.tanstack/tmp', import.meta.url)),
  },
  root,
)
await new Generator({ config, root, writeRouteFiles: false }).run()
