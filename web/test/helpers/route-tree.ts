// Writes src/routeTree.gen.ts from the route files, as the plugin of Vite does at dev and at
// build. A test that goes through the router writes it first, and then reads it.

import { resolve } from 'node:path'
import { Generator, getConfig } from '@tanstack/router-generator'

export const PORTAL = resolve(import.meta.dir, '..', '..')

export async function writeRouteTree(): Promise<void> {
  const config = await getConfig({ routesDirectory: './src/routes' }, PORTAL)
  await new Generator({ config, root: PORTAL, writeRouteFiles: false }).run()
}
