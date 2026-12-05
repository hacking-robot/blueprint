// `bun run dev`
//
// The local stack in the foreground, in containers (architecture, D-16), and with
// it the dev server of the portal when PORTAL_ENABLED is on (D-17): what runs is
// `docker compose --profile app up --build`, and `--profile portal` besides when the
// switch is on. Compose starts a service under a profile only when the profile is
// named, and reads no variable into one, so the command cannot stand alone in the
// scripts of package.json any more (src/scripts/dev-stack.ts).
//
// This process becomes `docker compose` (execve): nothing stays between the terminal
// and it, so Ctrl-C reaches compose as it does when the command stands alone, and the
// stack stops gracefully. A script that waited on compose and passed a signal on would
// send a second one, and a second interrupt makes compose stop the containers by force.

import { devStackArguments, dockerOnThePath } from '../src/scripts/dev-stack'

/**
 * Replaces this process by a program. Bun 1.4.5 has it (measured), and the
 * types of that version do not name it.
 */
declare global {
  namespace NodeJS {
    interface Process {
      execve(file: string, args: string[], env: Record<string, string>): never
    }
  }
}

/** The environment of this process without the entries that have no value, as `execve` takes it. */
const environment = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
)

const docker = dockerOnThePath(process.env.PATH)
if (docker === undefined) {
  console.error('bun run dev runs docker compose, and no directory of the PATH has docker.')
  console.error(`PATH: ${process.env.PATH ?? ''}`)
  process.exit(1)
}

try {
  process.execve(docker, ['docker', ...devStackArguments(process.env)], environment)
} catch (error) {
  console.error(
    `bun run dev could not run ${docker}: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exit(1)
}
