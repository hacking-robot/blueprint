import { describe, expect, spyOn, test } from 'bun:test'
import { parseArgs } from 'node:util'
import { parseScriptArgs } from '../../src/scripts/arguments'

/** Runs a script and returns its exit code and what it wrote. */
async function run(args: string[]) {
  const child = Bun.spawn(['bun', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

/** What the exit of the script looks like to the test, which cannot exit itself. */
class Exited extends Error {}

const USAGE = 'Usage: bun run example --name <name>'
const read = (args: string[]) =>
  parseScriptArgs(() => parseArgs({ args, options: { name: { type: 'string' } } }), USAGE)

describe('the options of a script', () => {
  test('are read as the parser reads them', () => {
    expect(read(['--name', 'x']).values).toEqual({ name: 'x' })
  })

  test('end the script with its usage and the reason when an option has no value, or is not one the script reads', () => {
    const exit = spyOn(process, 'exit').mockImplementation((() => {
      throw new Exited()
    }) as never)
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const [args, reason] of [
        [['--name'], "Option '--name <value>' argument missing"],
        [['--nmae', 'x'], "Unknown option '--nmae'"],
      ] as const) {
        expect(() => read([...args])).toThrow(Exited)
        expect(error).toHaveBeenLastCalledWith(`${USAGE}\n${reason}`)
      }
      expect(exit).toHaveBeenCalledTimes(2)
      expect(exit).toHaveBeenLastCalledWith(1)
    } finally {
      exit.mockRestore()
      error.mockRestore()
    }
  })
})

const USAGES = {
  client: 'Usage: bun run create-client --name <name> --scopes <scope,scope,...>',
  worker: 'Usage: bun run worker [--backoff <ms>]',
  hash: 'Usage: bun run hash-password [--name <name>] [--cost <the power of two scrypt works with, 10 to 22>]',
} as const

// Each script ends before it reads its configuration, so one sent a wrong option needs no database.
const CASES: Array<[script: string, args: string[], usage: string]> = [
  ['scripts/create-client.ts', ['--scopes'], USAGES.client],
  ['scripts/create-client.ts', ['--scope', 'docs:read'], USAGES.client],
  ['scripts/create-client.ts', ['--extra', '1'], USAGES.client],
  ['scripts/worker.ts', ['--backoff'], USAGES.worker],
  ['scripts/worker.ts', ['--once'], USAGES.worker],
  ['scripts/hash-password.ts', ['--name'], USAGES.hash],
  ['scripts/hash-password.ts', ['--nam', 'alice'], USAGES.hash],
  ['scripts/hash-password.ts', ['--cost'], USAGES.hash],
]

describe.each(CASES)('%s, sent %j', (script, args, usage) => {
  test('ends with its usage, then the reason, and with no stack trace', async () => {
    const { exitCode, stdout, stderr } = await run([script, ...args])
    expect(exitCode).toBe(1)
    expect(stdout).toBe('')
    const [option] = args
    expect(stderr.split('\n')).toEqual([usage, expect.stringContaining(option ?? ''), ''])
  }, 30_000)
})
