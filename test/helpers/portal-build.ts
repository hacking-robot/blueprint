import { join } from 'node:path'
import { PORTAL_DIRECTORY } from '../../src/portal/files'

/**
 * Builds the portal for production, where the API looks for its files
 * (`PORTAL_DIRECTORY`). The contract tests of the build and the server of the
 * browser tests (`test/browser/serve.ts`) build it through here, so that both
 * read the build the image serves.
 *
 * For production, as the stage `portal` of the image builds it, where NODE_ENV
 * is not set and Vite chooses production. `bun test` runs with NODE_ENV=test,
 * and a build that inherits it bundles the portal as for development: until
 * the fourth review of P3, the contract tests read such a build.
 */
export async function buildThePortal(): Promise<void> {
  const built = Bun.spawn(['bun', 'run', 'build'], {
    cwd: join(PORTAL_DIRECTORY, '..'),
    env: { ...process.env, NODE_ENV: 'production' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const said = (await new Response(built.stdout).text()) + (await new Response(built.stderr).text())
  const code = await built.exited
  if (code !== 0) throw new Error(`the build of the portal ended with ${code}: ${said}`)
}
