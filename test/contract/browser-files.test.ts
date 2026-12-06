import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

const DIRECTORY = join(import.meta.dir, '..', 'browser')

describe('the files of the browser tests', () => {
  test('are named as bun test does not read, since each holds tests of Playwright', async () => {
    const files = await Array.fromAsync(
      new Bun.Glob('**/*.ts').scan({ cwd: DIRECTORY, onlyFiles: true }),
    )
    const tests = files.filter((file) => file.endsWith('.browser.ts'))
    // A check that matches nothing proves nothing: the tests are counted first.
    expect(tests.length).toBeGreaterThan(0)
    // `bun test` reads a file whose name holds `.test`, `_test_`, `.spec` or `_spec_` before its extension (Bun
    // 1.4.5), and under it a test of Playwright fails (measured: a file of eleven tests gave `0 pass, 1 fail,
    // 1 error`).
    expect(
      files.filter((file) => /(\.test|_test_|\.spec|_spec_)\.[cm]?[jt]sx?$/.test(file)),
    ).toEqual([])
  })
})
