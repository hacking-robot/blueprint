import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * The check CI makes on a pull request: `scripts/contributor-agreement.ts`, run on lists
 * of its own; then on the list of the repository, which must be one it can read.
 */

/** Runs a script and returns its exit code and what it wrote. */
async function run(args: string[]) {
  const process = Bun.spawn(['bun', 'scripts/contributor-agreement.ts', ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

let directory: string

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'blueprint-agreement-'))
})

afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** A contributors.json with the given text, and the path to hand the script. */
async function listOf(text: string): Promise<string> {
  const file = path.join(directory, `${crypto.randomUUID()}.json`)
  await writeFile(file, text)
  return file
}

const nobody = '{"agreement":"CLA.md","contributors":{}}'
const octocat = '{"agreement":"CLA.md","contributors":{"octocat":"2026-12-05"}}'

describe('the contributor agreement', () => {
  test('passes the maintainer, who holds the copyright and is on no list', async () => {
    const { exitCode, stdout, stderr } = await run([
      '--author',
      'Hacking-Robot',
      '--maintainer',
      'hacking-robot',
      '--file',
      await listOf(nobody),
    ])
    expect(exitCode).toBe(0)
    expect(stderr).toBe('')
    expect(stdout).toBe(
      'Hacking-Robot maintains Blueprint and holds its copyright: no agreement is needed.\n',
    )
  })

  test('passes an account on the list, whatever the case of its login', async () => {
    const { exitCode, stdout, stderr } = await run([
      '--author',
      'OctoCat',
      '--file',
      await listOf(octocat),
    ])
    expect(exitCode).toBe(0)
    expect(stderr).toBe('')
    expect(stdout).toBe('OctoCat agreed to CLA.md on 2026-12-05.\n')
  })

  test('fails an account that is not on the list, and says how to agree', async () => {
    const { exitCode, stdout, stderr } = await run([
      '--author',
      'newcomer',
      '--file',
      await listOf(octocat),
    ])
    expect(exitCode).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('newcomer has not agreed to CLA.md.')
    // The line to add, with the date of today.
    expect(stderr).toMatch(/"newcomer": "\d{4}-\d{2}-\d{2}"/)
    expect(stderr).toContain('contributors.json')
    expect(stderr).toContain('CLA.md')
  })

  test('refuses a list that does not hold who agreed', async () => {
    const faults: Array<[string, string]> = [
      ['{', 'it is not JSON'],
      ['[]', 'it is not an object'],
      ['{"agreement":"LICENSE","contributors":{}}', '"agreement" names "LICENSE", not CLA.md'],
      ['{"agreement":"CLA.md","contributors":[]}', '"contributors" is not an object'],
      [
        '{"agreement":"CLA.md","contributors":{"not a login":"2026-12-05"}}',
        '"not a login" is not a GitHub login',
      ],
      [
        '{"agreement":"CLA.md","contributors":{"octocat":"5 December 2026"}}',
        'the date of octocat is not written YYYY-MM-DD',
      ],
      [
        '{"agreement":"CLA.md","contributors":{"octocat":20261205}}',
        'the date of octocat is not written YYYY-MM-DD',
      ],
    ]
    for (const [text, fault] of faults) {
      const { exitCode, stdout, stderr } = await run([
        '--author',
        'octocat',
        '--file',
        await listOf(text),
      ])
      expect(exitCode).toBe(1)
      expect(stdout).toBe('')
      expect(stderr).toContain('does not hold who agreed to CLA.md')
      expect(stderr).toContain(fault)
    }
  })

  test('says when the list cannot be read', async () => {
    const { exitCode, stdout, stderr } = await run([
      '--author',
      'octocat',
      '--file',
      path.join(directory, 'nowhere.json'),
    ])
    expect(exitCode).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('nowhere.json was not read')
  })

  test('reads the list of the repository, which holds who agreed', async () => {
    const { exitCode, stderr } = await run(['--author', 'octocat'])
    expect(exitCode).toBe(1)
    expect(stderr).toContain('octocat has not agreed to CLA.md.')
    expect(stderr).not.toContain('does not hold')
    const list = JSON.parse(readFileSync('contributors.json', 'utf8')) as {
      agreement: string
      contributors: Record<string, string>
    }
    expect(list.agreement).toBe('CLA.md')
  })

  test('asks for the author, and refuses what cannot be a login', async () => {
    const without = await run([])
    expect(without.exitCode).toBe(1)
    expect(without.stderr).toContain('Usage: bun scripts/contributor-agreement.ts')

    const malformed = await run(['--author', 'not a login'])
    expect(malformed.exitCode).toBe(1)
    expect(malformed.stderr).toContain(
      '--author is the GitHub login of the author of the pull request.',
    )
  })
})
