import { accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { booleanSetting } from '../config'

/** The profiles of `compose.yaml`: `app`, which `bun run dev` always starts, and `portal`, which it adds when the switch of the portal is on. */
export const DEV_PROFILES = { stack: 'app', portal: 'portal' } as const

/**
 * What `bun run dev` runs, for `docker`: the stack in the foreground with its
 * sources built (architecture, D-16), and under the profile of the portal as
 * well when `PORTAL_ENABLED` is on, which starts the dev server of the portal
 * (D-17). Compose starts a service under a profile only when the profile is
 * named on the command line or in `COMPOSE_PROFILES`, and reads no variable
 * into one: measured on Compose 5.0.2, `PORTAL_ENABLED=true` alone starts
 * `api` and not `web`. So the command names it, and the switch is read here
 * as the service reads it.
 *
 * A value that is not a boolean starts no profile: the API then refuses to
 * start and names the variable, which is more useful than a dev server
 * without an API behind it.
 */
export function devStackArguments(env: Record<string, string | undefined>): string[] {
  const on = booleanSetting.safeParse(env.PORTAL_ENABLED)
  return [
    'compose',
    '--profile',
    DEV_PROFILES.stack,
    ...(on.success && on.data ? ['--profile', DEV_PROFILES.portal] : []),
    'up',
    '--build',
  ]
}

/**
 * Where `docker` is, as a shell finds it: the first directory of the PATH
 * that has it ready to run. The script of `bun run dev` replaces itself with
 * it (`execve`), and `execve` takes a path: given `docker` alone it answered
 * ENOENT (measured on Bun 1.4.5). `undefined` when no directory of the path has it.
 */
export function dockerOnThePath(path: string | undefined): string | undefined {
  for (const directory of (path ?? '').split(':')) {
    if (directory === '') continue
    const candidate = join(directory, 'docker')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Not in this directory.
    }
  }
  return undefined
}
