import { describe, expect, test } from 'bun:test'
import { fileOf } from '../../src/domain/documents'
import { createDeriveThread, type DeriveLimits } from '../../src/indexing/derive-thread'

/**
 * The thread that parses a revision, and the supervisor that ends it
 * (R1.9; plan.md, decision 29). No store: a file goes in, the rows or the
 * reason come out, and a file written to be hostile is stopped by the limit
 * that names it.
 */

const MiB = 1024 * 1024
const markdown = fileOf('applications/checkout/architecture.md')
if (markdown === undefined) throw new Error('a .md path names no kind of file')

const bytes = (text: string) => new TextEncoder().encode(text)
/** Limits no honest document reaches. */
const GENEROUS: DeriveLimits = { timeoutMs: 60_000, memoryLimitBytes: 2048 * MiB }
/** 200,000 pairs of brackets: the parser takes more than four minutes on it (architecture.md, D-04). */
const BRACKETS = bytes(`${'['.repeat(200_000)}${']'.repeat(200_000)}`)
/**
 * 100,000 headings in 600 KB. In a new thread the parser grows the memory of the
 * process by 930 to 1,020 MB on them, and the heap of their thread by about as
 * much (969 to 1,113 MB): macOS and Linux, Bun 1.4.5, 2026-11-30.
 */
const HEADINGS = bytes('## h\n\n'.repeat(100_000))
/** 15,000 headings in 88 KB: the thread is kept after them, since its heap is under 256 MB once collected. */
const HEADINGS_KEPT = bytes('## h\n\n'.repeat(15_000))
/** 20,000 headings in 117 KB: in a new thread they grow the memory of the process by 205 to 275 MB. */
const HEADINGS_AFTER = bytes('## h\n\n'.repeat(20_000))
const GOALS = bytes(
  '# Goals\n\nReconcile the payments of a day [daily](./daily.md) and report every difference.\n',
)

/**
 * What a test of this file gives itself. Bun gives a test five seconds unless
 * it says otherwise, and a runner of GitHub takes about three times the
 * development laptop under coverage: the first CI run of R1.9 ended a test of
 * the 100,000 headings there at its five seconds, and another passed at
 * 4,939 ms (architecture.md, section 12.3).
 */
const LONG = 60_000

describe('the thread that parses', () => {
  test(
    'gives the rows of a revision, as the pipeline derives them from the file',
    async () => {
      const thread = createDeriveThread()
      const outcome = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      expect(outcome.kind).toBe('derived')
      if (outcome.kind !== 'derived') return
      expect(outcome.derived.sections.map((section) => section.headingText)).toEqual(['Goals'])
      expect(outcome.derived.links.map((link) => link.rawTarget)).toEqual(['./daily.md'])
      expect(outcome.derived.chunks.length).toBeGreaterThan(0)
      expect(outcome.derived.unreadable).toBeUndefined()
      thread.end()
    },
    LONG,
  )

  test(
    'reads a document a second time in the thread it kept',
    async () => {
      const thread = createDeriveThread()
      const first = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      const second = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      expect(first.kind).toBe('derived')
      expect(second.kind).toBe('derived')
      if (second.kind !== 'derived') return
      expect(second.derived.sections).toHaveLength(1)
      thread.end()
    },
    LONG,
  )

  test(
    'ends a parse that passes its time limit, and parses the next document in a new thread',
    async () => {
      const thread = createDeriveThread()
      const outcome = await thread.derive(
        { bytes: BRACKETS, file: markdown },
        { timeoutMs: 300, memoryLimitBytes: 2048 * MiB },
      )
      expect(outcome.kind).toBe('timeout')
      if (outcome.kind === 'timeout') {
        // Ended by the first look past the limit: the limit at the earliest, and far from the five seconds Bun gives a test.
        expect(outcome.elapsedMs).toBeGreaterThanOrEqual(300)
        expect(outcome.elapsedMs).toBeLessThan(2_000)
      }
      const after = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      expect(after.kind).toBe('derived')
      thread.end()
    },
    LONG,
  )

  test(
    'ends a parse that makes the memory of the process grow past its limit',
    async () => {
      const thread = createDeriveThread()
      const outcome = await thread.derive(
        { bytes: HEADINGS, file: markdown },
        { timeoutMs: 60_000, memoryLimitBytes: 256 * MiB },
      )
      expect(outcome.kind).toBe('memory')
      if (outcome.kind === 'memory') {
        // Past the limit, by no more than what the parser allocates between two looks.
        expect(outcome.bytes).toBeGreaterThan(256 * MiB)
        expect(outcome.bytes).toBeLessThan(256 * MiB + 512 * MiB)
      }
      const after = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      expect(after.kind).toBe('derived')
      thread.end()
    },
    LONG,
  )

  test(
    'ends a job that takes, with what its thread kept, more than the memory limit, although the memory of the process grows by less than it',
    async () => {
      // The first job keeps its thread. The job after is measured from where that one left the
      // heap, and reuses most of it. Measured under Bun 1.4.5 on 2026-11-30, in this file's order:
      // the heap of the thread reads 230 to 250 MB on Linux and 268 to 289 MB on macOS, while the
      // memory of the process grows by 50 to 66 MB there and by nothing to 9 MB here. A limit of
      // 144 MB lies between the two on both, by at least 78 MB on either side.
      // The test this replaces gave 100,000 headings a limit of 900 MB, between numbers read on the
      // laptop alone: in a new thread the process grows by about as much as the heap of the thread
      // holds, so on Linux the job was ended by the reading in the process, which proved nothing
      // about the reading in the thread, and on the runner of GitHub both were under 900 MB, and
      // the test failed.
      const thread = createDeriveThread()
      const first = await thread.derive({ bytes: HEADINGS_KEPT, file: markdown }, GENEROUS)
      expect(first.kind).toBe('derived')
      const limit = 144 * MiB
      // How much the memory of the process grows while the job runs, read five times as often as the worker reads it.
      const before = process.memoryUsage().rss
      let peak = before
      const watch = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss)
      }, 5)
      const outcome = await thread.derive(
        { bytes: HEADINGS_AFTER, file: markdown },
        { timeoutMs: 60_000, memoryLimitBytes: limit },
      )
      clearInterval(watch)
      expect(outcome.kind).toBe('memory')
      if (outcome.kind !== 'memory') return
      // Over the limit by what the heap of the thread holds.
      expect(outcome.bytes).toBeGreaterThan(limit)
      // And under it by what the memory of the process grew: the reading in the worker's thread had nothing to end the job for. With the reading in the thread removed from the entry, this job is derived, on macOS and on Linux.
      expect(peak - before).toBeLessThan(limit)
      // The thread that held that heap was ended with the job.
      const after = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      expect(after.kind).toBe('derived')
      thread.end()
    },
    LONG,
  )

  test(
    'a job that stays within the limit is kept for the job after, and the heap of its thread is read without a collection in between',
    async () => {
      const thread = createDeriveThread()
      // A document of 80 KB: the heap of its thread holds about 100 to 105 MB once it is read.
      const small = bytes(`# Small\n\n${'The checkout waits for the ledger. '.repeat(2_000)}\n`)
      const within = { timeoutMs: 60_000, memoryLimitBytes: 256 * MiB }
      const first = await thread.derive({ bytes: small, file: markdown }, within)
      expect(first.kind).toBe('derived')
      const second = await thread.derive({ bytes: small, file: markdown }, within)
      expect(second.kind).toBe('derived')
      thread.end()
    },
    LONG,
  )

  test(
    'a document that passes neither limit is derived under limits it stays within',
    async () => {
      const thread = createDeriveThread()
      // The headings grow the process by less than 2 GB, and take about a second.
      const outcome = await thread.derive({ bytes: HEADINGS, file: markdown }, GENEROUS)
      expect(outcome.kind).toBe('derived')
      if (outcome.kind === 'derived') expect(outcome.derived.sections).toHaveLength(100_000)
      thread.end()
    },
    LONG,
  )

  test(
    'answers stopped to a parse it is told to stop, and to one it is told to stop before it starts',
    async () => {
      const thread = createDeriveThread()
      const parse = thread.derive({ bytes: BRACKETS, file: markdown }, GENEROUS)
      // Give the thread the time to take the job, then stop it.
      await new Promise((resolve) => setTimeout(resolve, 300))
      thread.abort()
      expect((await parse).kind).toBe('stopped')

      const next = thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      thread.abort()
      expect((await next).kind).toBe('stopped')

      // Nothing of that keeps it from working afterwards.
      const after = await thread.derive({ bytes: GOALS, file: markdown }, GENEROUS)
      expect(after.kind).toBe('derived')
      thread.end()
    },
    LONG,
  )

  test(
    'a parse that is stopped has given its memory back',
    async () => {
      const thread = createDeriveThread()
      await thread.derive(
        { bytes: HEADINGS, file: markdown },
        { timeoutMs: 60_000, memoryLimitBytes: 64 * MiB },
      )
      // The thread was ended; the memory it took goes with it.
      await new Promise((resolve) => setTimeout(resolve, 500))
      const settled = process.memoryUsage().rss
      await thread.derive(
        { bytes: HEADINGS, file: markdown },
        { timeoutMs: 60_000, memoryLimitBytes: 64 * MiB },
      )
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(process.memoryUsage().rss).toBeLessThan(settled + 64 * MiB)
      thread.end()
    },
    LONG,
  )
  test(
    'answers failed for a thread that never says it is ready, in the time a thread is given to load',
    async () => {
      const thread = createDeriveThread({
        entry: new URL('../helpers/threads/never-ready.ts', import.meta.url),
        startMs: 300,
      })
      const began = performance.now()
      const outcome = await thread.derive(
        { bytes: GOALS, file: markdown },
        { timeoutMs: 300, memoryLimitBytes: 2048 * MiB },
      )
      expect(outcome).toEqual({
        kind: 'failed',
        error:
          'The thread of the parser could not be loaded: it did not say it was ready within 300 ms',
      })
      // It waited for the time it was given, and no longer.
      expect(performance.now() - began).toBeGreaterThanOrEqual(300)
      expect(performance.now() - began).toBeLessThan(5_000)
    },
    LONG,
  )

  test(
    'waits for a thread that is slow to load, whatever the time limit of the job',
    async () => {
      // The thread says it is ready 600 ms after it starts, and the job is given 300 ms: on the runner of GitHub a cold thread took 500 to 800 ms.
      const thread = createDeriveThread({
        entry: new URL('../helpers/threads/slow-ready.ts', import.meta.url),
      })
      const outcome = await thread.derive(
        { bytes: GOALS, file: markdown },
        { timeoutMs: 300, memoryLimitBytes: 2048 * MiB },
      )
      expect(outcome.kind).toBe('derived')
      thread.end()
    },
    LONG,
  )

  test('answers failed for a thread that throws while it loads, and for one that throws while a job runs', async () => {
    const loading = createDeriveThread({
      entry: new URL('../helpers/threads/fails-to-load.ts', import.meta.url),
    })
    // What Bun hands over is the text it prints, with the source above the error; the error and where it was thrown are kept, on one line.
    expect(await loading.derive({ bytes: GOALS, file: markdown }, GENEROUS)).toEqual({
      kind: 'failed',
      error: `The thread of the parser could not be loaded: error: the pipeline could not be loaded at ${new URL('../helpers/threads/fails-to-load.ts', import.meta.url).pathname}:2:11`,
    })
    const running = createDeriveThread({
      entry: new URL('../helpers/threads/fails-on-a-message.ts', import.meta.url),
    })
    const outcome = await running.derive({ bytes: GOALS, file: markdown }, GENEROUS)
    expect(outcome).toMatchObject({ kind: 'failed' })
    if (outcome.kind === 'failed') {
      expect(outcome.error).toContain('a fault in the thread')
      // One line, for `last_error`, and not the source of the thread.
      expect(outcome.error).not.toMatch(/\n/)
      expect(outcome.error).not.toContain('throw new Error')
    }
  })

  test('says why a thread could not be loaded, which is all a dead job has to say of it', async () => {
    // Every job would end dead with the same words when the entry cannot be loaded in an image: the words have to name the fault. Before the second review all three said the same, and nothing else.
    const missing = createDeriveThread({
      entry: new URL('../helpers/threads/no-such-entry.ts', import.meta.url),
    })
    const outcome = await missing.derive({ bytes: GOALS, file: markdown }, GENEROUS)
    expect(outcome).toEqual({
      kind: 'failed',
      error: `The thread of the parser could not be loaded: BuildMessage: ModuleNotFound resolving "${new URL('../helpers/threads/no-such-entry.ts', import.meta.url).pathname}" (entry point)`,
    })
    missing.end()
  })

  test(
    'is not thrown at, whatever happens to its thread',
    async () => {
      const thread = createDeriveThread({
        entry: new URL('../helpers/threads/fails-to-load.ts', import.meta.url),
      })
      await expect(
        thread.derive({ bytes: GOALS, file: markdown }, GENEROUS),
      ).resolves.toMatchObject({
        kind: 'failed',
      })
      thread.end()
    },
    LONG,
  )
})
