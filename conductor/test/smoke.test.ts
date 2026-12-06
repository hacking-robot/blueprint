import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The conductor as a folder of the repository (plan.md, section 2): a package
 * of its own, outside the workspaces, with a lockfile of its own, and with
 * what is local kept out of git. This is the first test of the folder: it
 * runs from the repository's root, where `bun test` finds every test, as from
 * the folder.
 */

/** The folder of the conductor, and the repository around it. */
const FOLDER = join(import.meta.dir, '..')
const REPOSITORY = join(FOLDER, '..')

/** What a manifest and a lockfile of Bun are read as. A lockfile is text with trailing commas. */
type Manifest = { name: string; private?: boolean }
type Lockfile = { workspaces: Record<string, { name: string }> }

const lockfileAt = async (path: string): Promise<Lockfile> =>
  Bun.JSON5.parse(await Bun.file(path).text()) as Lockfile

/**
 * Whether the rules of git keep a path out of a commit, as `git check-ignore`
 * answers it from a directory. Git answers 0 for a path it ignores and 1 for
 * one it does not; anything else is git not answering, which is not read as
 * "kept in".
 */
function ignoredByGit(path: string, from: string = FOLDER): boolean {
  const answer = Bun.spawnSync(['git', 'check-ignore', '--quiet', '--no-index', path], {
    cwd: from,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if (answer.exitCode !== 0 && answer.exitCode !== 1) {
    throw new Error(`git did not say whether ${path} is ignored: it exited with ${answer.exitCode}`)
  }
  return answer.exitCode === 0
}

describe('the folder of the conductor', () => {
  test('is a private package, outside the workspaces of the repository', async () => {
    const manifest: Manifest = await Bun.file(join(FOLDER, 'package.json')).json()
    expect(manifest.private).toBe(true)
    const root = await lockfileAt(join(REPOSITORY, 'bun.lock'))
    expect(Object.keys(root.workspaces)).not.toContain('conductor')
  })

  test('has a lockfile of its own, which git keeps in', async () => {
    const manifest: Manifest = await Bun.file(join(FOLDER, 'package.json')).json()
    const own = await lockfileAt(join(FOLDER, 'bun.lock'))
    expect(Object.keys(own.workspaces)).toEqual([''])
    expect(own.workspaces['']?.name).toBe(manifest.name)
    expect(ignoredByGit('bun.lock')).toBe(false)
  })

  test('keeps its environment, its install and its scratch out of git', () => {
    for (const path of ['.env', '.env.production', 'node_modules/', '.scratch/notes.md']) {
      expect(ignoredByGit(path)).toBe(true)
    }
    expect(ignoredByGit('.env.example')).toBe(false)
  })

  test('does not read git not answering as a path kept in', () => {
    const outside = mkdtempSync(join(tmpdir(), 'blueprint-conductor-'))
    try {
      expect(() => ignoredByGit('.env', outside)).toThrow('git did not say whether .env is ignored')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
