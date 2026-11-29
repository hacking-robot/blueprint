import { describe, expect, test } from 'bun:test'
import { parseStoredPassword, verifyPassword } from '../../src/domain/auth/passwords'

/** Runs a script and returns its exit code and what it wrote. */
async function run(args: string[], input = '') {
  const process = Bun.spawn(['bun', ...args], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  process.stdin.write(input)
  process.stdin.end()
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

describe('hash-password', () => {
  test('prints an entry for AUTH_BASIC_USERS from a password on the standard input', async () => {
    const { exitCode, stdout, stderr } = await run(
      ['scripts/hash-password.ts', '--name', 'alice'],
      'correct horse battery\n',
    )
    expect(exitCode).toBe(0)
    expect(stderr).toBe('')
    expect(stdout).not.toContain('correct horse')
    const entry = stdout.trim()
    const separator = entry.indexOf(':')
    expect(entry.slice(0, separator)).toBe('alice')
    const hash = entry.slice(separator + 1)
    expect(hash.startsWith('scrypt$65536$8$1$')).toBe(true)
    expect(verifyPassword('correct horse battery', parseStoredPassword(hash))).toBe(true)
    expect(verifyPassword('wrong', parseStoredPassword(hash))).toBe(false)
  })

  test('prints only the hash without a name, and keeps a password that ends with newline characters', async () => {
    const withNewlines = await run(['scripts/hash-password.ts'], 'first\nsecond\n')
    const hash = withNewlines.stdout.trimEnd()
    expect(hash.startsWith('scrypt$')).toBe(true)
    expect(hash).not.toContain(':')
    expect(verifyPassword('first\nsecond', parseStoredPassword(hash))).toBe(true)
  })

  test('takes the cost from --cost', async () => {
    const { stdout } = await run(['scripts/hash-password.ts', '--cost', '10'], 'pw')
    expect(stdout.startsWith('scrypt$1024$8$1$')).toBe(true)
  })

  test('refuses an empty password and a cost that makes no sense', async () => {
    expect((await run(['scripts/hash-password.ts'], '\n')).exitCode).toBe(1)
    const cost = await run(['scripts/hash-password.ts', '--cost', '40'], 'pw')
    expect(cost.exitCode).toBe(1)
    expect(cost.stderr).toContain('--cost')
  })
})
