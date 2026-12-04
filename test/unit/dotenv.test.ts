import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** What `bun -e` sees of the variables of a `.env` file beside it, with no other environment. */
async function whatBunReadsOf(dotenv: string): Promise<Record<string, string | undefined>> {
  const where = mkdtempSync(join(tmpdir(), 'blueprint-dotenv-'))
  await Bun.write(join(where, '.env'), dotenv)
  const child = Bun.spawn(['bun', '-e', 'console.log(JSON.stringify(process.env))'], {
    cwd: where,
    // Nothing of the environment of the test: only what the file gives.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`bun -e ended with ${exitCode}: ${stderr}`)
  return JSON.parse(stdout) as Record<string, string | undefined>
}

// The quick start asks for an account entry in a `.env` file of the repository, and
// Compose and Bun both read that file: Compose for the containers, Bun for every command
// it runs on the host. They do not read quotes alike, and an entry Bun has expanded
// silently becomes the password of another account (the fourth review of R1.D3).
describe('a .env file as Bun reads it', () => {
  test('takes $ for a variable even inside single quotes, and reads double quotes with a backslash as written', async () => {
    const read = await whatBunReadsOf(
      [
        "SINGLE='scrypt$65536$8$1$salt$hash'",
        'DOLLARS=scrypt$$65536$$8$$1$$salt$$hash',
        'BACKSLASH="scrypt\\$65536\\$8\\$1\\$salt\\$hash"',
      ].join('\n'),
    )
    expect(read.SINGLE).toBe('scrypt')
    expect(read.DOLLARS).toBe('scrypt$$$$$')
    expect(read.BACKSLASH).toBe('scrypt$65536$8$1$salt$hash')
  })
})
