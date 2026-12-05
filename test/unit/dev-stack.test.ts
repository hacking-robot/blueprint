import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { devStackArguments, dockerOnThePath } from '../../src/scripts/dev-stack'

/** The scripts of package.json, as `bun run` reads them. */
const scripts = (
  JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
).scripts

describe('what `bun run dev` runs', () => {
  test('is the command it always was when the portal is off', () => {
    for (const env of [
      {},
      { PORTAL_ENABLED: undefined },
      { PORTAL_ENABLED: '' },
      { PORTAL_ENABLED: '   ' },
    ]) {
      expect(devStackArguments(env)).toEqual(['compose', '--profile', 'app', 'up', '--build'])
    }
  })

  test('names the profile of the portal when the switch is on, read as the service reads it', () => {
    for (const value of ['true', '1', 'yes', 'on', 'enabled']) {
      expect(devStackArguments({ PORTAL_ENABLED: value })).toEqual([
        'compose',
        '--profile',
        'app',
        '--profile',
        'portal',
        'up',
        '--build',
      ])
    }
    // Off, and a value that is not a boolean: the API then refuses to start and names the variable.
    for (const value of ['false', '0', 'no', 'off', 'disabled', 'maybe', 'on!']) {
      expect(devStackArguments({ PORTAL_ENABLED: value })).toEqual([
        'compose',
        '--profile',
        'app',
        'up',
        '--build',
      ])
    }
  })

  test('is what `bun run dev` runs: the script of package.json becomes the command, and nothing waits between the terminal and compose', () => {
    expect(scripts.dev).toBe('bun scripts/dev.ts')
    const script = readFileSync('scripts/dev.ts', 'utf8')
    expect(script).toContain(
      'const compose = [...devStackArguments(process.env), ...process.argv.slice(2)]',
    )
    expect(script).toContain("process.execve(docker, ['docker', ...compose], environment)")
    expect(script).toContain('dockerOnThePath(process.env.PATH)')
    // A process that waited on compose and passed a signal on would send it a second interrupt, which stops the containers by force.
    expect(script).not.toMatch(/Bun\.spawn|process\.on\('SIG/)
  })

  test('gives compose what it is given after `--`, as it did before the command was a script', () => {
    // Before P2 the command stood in package.json and `bun run dev -- -d` reached compose as
    // `up --build -d`. The script built its own list and dropped the rest (the review of P2).
    // A stand-in for docker, first on the PATH, writes what it is called with. The script is run
    // in a process of its own, so this is not under the coverage.
    const where = mkdtempSync(join(tmpdir(), 'blueprint-dev-args-'))
    const captured = join(where, 'arguments.txt')
    writeFileSync(
      join(where, 'docker'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURED_IN"\nexit 7\n',
    )
    chmodSync(join(where, 'docker'), 0o755)
    try {
      const run = Bun.spawnSync([process.execPath, 'scripts/dev.ts', '-d', '--no-deps'], {
        env: {
          ...process.env,
          PATH: `${where}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
          CAPTURED_IN: captured,
          PORTAL_ENABLED: 'true',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      // The exit code is the one docker ended with: the script has become it.
      expect(run.exitCode).toBe(7)
      const given = readFileSync(captured, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
      expect(given).toEqual([
        'compose',
        '--profile',
        'app',
        '--profile',
        'portal',
        'up',
        '--build',
        '-d',
        '--no-deps',
      ])
    } finally {
      rmSync(where, { recursive: true, force: true })
    }
  })

  test('`bun run compose:down` reaches the services of every profile', () => {
    // Measured on Compose 5.0.2: `down` without a profile leaves the containers of its services running.
    const named = [...(scripts['compose:down'] ?? '').matchAll(/--profile '?([^' ]+)'?/g)].map(
      (match) => match[1],
    )
    expect(named).toContain('*')
  })
})

describe('dockerOnThePath', () => {
  const where = mkdtempSync(join(tmpdir(), 'blueprint-docker-path-'))
  const plain = join(where, 'not-executable')
  const ready = join(where, 'ready')
  for (const directory of [plain, ready]) {
    mkdirSync(directory)
    writeFileSync(join(directory, 'docker'), '#!/bin/sh\n')
  }
  // A file that is there but may not be run is passed over, as a shell does.
  chmodSync(join(plain, 'docker'), 0o644)
  chmodSync(join(ready, 'docker'), 0o755)

  test('finds docker in the first directory of the path where it may be run', () => {
    expect(dockerOnThePath(`${plain}:${ready}`)).toBe(join(ready, 'docker'))
    expect(dockerOnThePath(`${ready}:${plain}`)).toBe(join(ready, 'docker'))
    // A directory that is not there, and an empty entry, are passed over.
    expect(dockerOnThePath(`${join(where, 'missing')}::${ready}:`)).toBe(join(ready, 'docker'))
  })

  test('is nothing when no directory of the path has docker', () => {
    expect(dockerOnThePath(plain)).toBeUndefined()
    expect(dockerOnThePath('')).toBeUndefined()
    expect(dockerOnThePath(undefined)).toBeUndefined()
  })

  test('finds the docker of this machine when it is installed', () => {
    // Not a fault of the script when it is not: the message of `bun run dev` names the PATH then.
    const found = dockerOnThePath(process.env.PATH)
    console.log(`docker on the PATH of the test: ${found ?? 'none'}`)
  })

  afterAll(() => rmSync(where, { recursive: true, force: true }))
})
