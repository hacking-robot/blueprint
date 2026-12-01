import type { DerivedDocument } from '../domain/derived'
import type { DocumentFile } from '../domain/documents'
import { errorOf } from '../domain/jobs'

/**
 * The thread that parses a revision (plan.md, decision 29; architecture.md,
 * section 6.3).
 *
 * The Markdown parser takes a time that grows with the square of the length
 * of some shapes, and a file written to be hostile keeps it busy for minutes;
 * no timer in JavaScript can interrupt it from its own thread, and nothing in
 * Bun stops a thread that keeps allocating. So the file is never parsed in the
 * thread of the worker: it is parsed in a thread of its own, and the worker's
 * own thread, which stays free, ends that thread when the job passes its time
 * limit or makes the memory of the process grow past its memory limit.
 *
 * The memory limit is read twice, because each reading is blind to something
 * the other sees. While the job runs, the memory of the process is read here:
 * that can end a parse that balloons, but memory the job reuses, freed by a
 * thread that was ended and not yet taken back by the system, does not show
 * in it. When the job's file is read, the heap of the job's thread is read in
 * that thread (`derive-thread-entry.ts`): that cannot be fooled by reuse,
 * but it comes only when the job is done.
 *
 * Measured under Bun 1.4.5 on 2026-11-30: `terminate()` ends a thread in the
 * parser in 0.1 ms, and its memory is gone within two seconds; a thread that
 * allocates as fast as it can passed 14 GB in a second, with the default heap
 * and with `smol` alike, and was ended at 605 MB of growth for a limit of
 * 512 MB; the main thread took a turn every 10 ms throughout. A job of
 * 150,000 links grew the memory of the process by 168 MB and the heap of its
 * thread by 2,937 MB.
 */

/** What the worker asks for: the bytes of a revision, and what kind of file it is. */
export interface DeriveRequest {
  readonly bytes: Uint8Array
  readonly file: DocumentFile
}

/** What is posted to the thread: the request, with the memory limit, which the thread checks its heap against. */
export type DeriveMessage = DeriveRequest & { readonly memoryLimitBytes: number }

/** How a parse ended when it did not give its rows. */
export type DeriveOutcome =
  | { readonly kind: 'derived'; readonly derived: DerivedDocument }
  /** The parse ran longer than the time limit. */
  | { readonly kind: 'timeout'; readonly elapsedMs: number }
  /**
   * The job took more than the memory limit: `bytes` is by how much the
   * memory of the process grew while the job ran, or the heap of its thread
   * once its file was read.
   */
  | { readonly kind: 'memory'; readonly bytes: number }
  /** The parser threw, or its thread failed. */
  | { readonly kind: 'failed'; readonly error: string }
  /** The worker stopped the parse, because it stops or no longer holds the job. */
  | { readonly kind: 'stopped' }

export interface DeriveLimits {
  readonly timeoutMs: number
  readonly memoryLimitBytes: number
}

/**
 * The parser as the worker uses it: each call parses one revision in a thread,
 * under the limits. Never throws: a thread that does not start answers `failed`,
 * saying what kept it from loading.
 */
export interface Derive {
  derive(request: DeriveRequest, limits: DeriveLimits): Promise<DeriveOutcome>
  /** Ends the parse that runs, or the one about to start: it answers `stopped`. Ends nothing when none does. */
  abort(): void
  /** Ends the thread for good. */
  end(): void
}

/** The messages of the thread, for `derive-thread-entry.ts`. */
export type DeriveReply =
  /** Sent once, when the pipeline is loaded. */
  | { readonly ready: true }
  /** The rows, with how much the heap of the thread holds now and keeps after a collection. */
  | {
      readonly ok: true
      readonly derived: DerivedDocument
      readonly capacityBytes: number
      readonly heapBytes: number
    }
  /** The job took more than the memory limit: how much the heap of the thread holds. */
  | { readonly ok: false; readonly memory: number }
  | { readonly ok: false; readonly error: string }

/** The answer of the thread to a request. */
export type DeriveAnswer = Exclude<DeriveReply, { readonly ready: true }>

const MiB = 1024 * 1024

/** How often the memory of the process is read while a parse runs. The parser grows by about 1 GB a second at most, so this reads it at most 25 MB late. */
const MEMORY_POLL_MS = 25

/**
 * A thread is kept for the job after when its last job left its heap small.
 * The heap gives its blocks back only when the thread ends, so how much it
 * holds is the most any job in it has needed, and a job after a large one
 * would be measured from there: above `KEPT_THREAD_CAPACITY_BYTES` the thread
 * is ended, and the next job gets a new one. A thread that keeps more than
 * `KEPT_THREAD_HEAP_BYTES` after a collection holds on to something, and is
 * ended too. A new thread costs about 200 ms to start and load the pipeline,
 * against 50 ms of work for a document of 50 KB, so a thread is kept whenever
 * that is safe.
 */
const KEPT_THREAD_CAPACITY_BYTES = 256 * MiB
const KEPT_THREAD_HEAP_BYTES = 256 * MiB

/**
 * Before a job is measured, the memory of the process must have stopped going
 * down when a thread was ended since the job before: the memory of that thread
 * is taken back over the moments that follow, and a job that started meanwhile
 * would reuse it without the memory of the process growing. The wait ends as
 * soon as the memory has been stable for `CALM_POLLS` looks, and never lasts
 * longer than `SETTLE_MS`.
 */
const SETTLE_MS = 2_000
const SETTLE_POLL_MS = 25
const CALM_POLLS = 4
const STILL_GOING_DOWN = 1024 * 1024

/**
 * How long a new thread is given to load the pipeline, at the least. The time
 * limit of a job bounds its parse, and one set low for small files must not
 * make every job fail on a machine where the pipeline loads more slowly than
 * that: a cold thread takes about 200 ms on the development laptop, and took
 * 500 to 800 ms on a runner of GitHub under coverage.
 */
export const THREAD_START_MS = 10_000

export interface DeriveThreadOptions {
  /**
   * The file loaded as the thread. A test gives one that fails, to see what
   * the worker makes of a thread that does not start.
   */
  readonly entry?: URL
  /**
   * How long a new thread is given to load the pipeline, at the least. A test
   * passes a short one, with a thread that never says it is ready.
   */
  readonly startMs?: number
}

/**
 * What Bun hands the main thread when a thread throws (`Worker.onerror`): no
 * error object, but the text it prints, which is the lines of the source with
 * a mark under the throw, the error on a line of its own, and the stack under
 * it. Kept for `last_error`: the line of the error and the first line of the
 * stack, which says where it was thrown. A file that cannot be loaded is named
 * in one line, with no error under it.
 */
function faultIn(printed: string): string {
  const lines = printed.split('\n')
  const at = lines.findIndex((line) => /^error: /.test(line))
  if (at === -1) return errorOf(printed)
  const where = lines.slice(at + 1).find((line) => line.trimStart().startsWith('at '))
  return where === undefined ? errorOf(lines[at]) : errorOf(`${lines[at]} ${where.trim()}`)
}

export function createDeriveThread(options: DeriveThreadOptions = {}): Derive {
  /** The thread kept for the next job, with the pipeline loaded. */
  let kept: Worker | undefined
  /** The parse that runs, and how to end it. */
  let running: { worker: Worker; stop: () => void } | undefined
  /** Set by `abort()`, for the parse that is about to start as well as the one that runs. */
  let aborted = false
  /** A thread was ended since the job before, and the memory of the process has not been waited for. */
  let toSettle = false

  /**
   * A new thread with the pipeline loaded. `error` says what kept it from
   * loading: what the thread threw while it loaded, the file that could not be
   * found, or that it did not say it was ready in the time it was given. The
   * reason travels with it to `last_error`, since a thread that does not load
   * makes every job dead: before the second review all three said the same,
   * and the fault was in no job and in no log.
   */
  const start = async (
    timeoutMs: number,
  ): Promise<{ readonly worker: Worker } | { readonly error: string }> => {
    const worker = new Worker(
      (options.entry ?? new URL('./derive-thread-entry.ts', import.meta.url)).href,
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const ready = new Promise<true>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent) => {
        if ((event.data as { ready?: true }).ready === true) resolve(true)
      }
      worker.onerror = (event) => reject(faultIn(event.message))
      timer = setTimeout(
        () => reject(`it did not say it was ready within ${timeoutMs} ms`),
        timeoutMs,
      )
    })
    try {
      await ready
    } catch (error) {
      worker.terminate()
      return { error: String(error) }
    } finally {
      clearTimeout(timer)
    }
    worker.onmessage = null
    worker.onerror = null
    return { worker }
  }

  /** Waits until the memory of the process has stopped going down. */
  const settled = async (): Promise<void> => {
    const end = performance.now() + SETTLE_MS
    let previous = process.memoryUsage().rss
    let calm = 0
    while (performance.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS))
      const now = process.memoryUsage().rss
      calm = previous - now < STILL_GOING_DOWN ? calm + 1 : 0
      previous = now
      if (calm >= CALM_POLLS) return
    }
  }

  const derive = async (request: DeriveRequest, limits: DeriveLimits): Promise<DeriveOutcome> => {
    aborted = false
    let started = kept
    kept = undefined
    // The time limit of the job is for the parse. It is kept for the start when it is the longer one, since a limit set for large files says the machine is slow.
    if (started === undefined) {
      const loaded = await start(Math.max(limits.timeoutMs, options.startMs ?? THREAD_START_MS))
      if ('error' in loaded) {
        return {
          kind: 'failed',
          error: `The thread of the parser could not be loaded: ${loaded.error}`,
        }
      }
      started = loaded.worker
    }
    // The thread is known to exist from here on, and is this parse's to end.
    const worker = started
    if (aborted) {
      worker.terminate()
      toSettle = true
      return { kind: 'stopped' }
    }
    if (toSettle) {
      await settled()
      toSettle = false
      if (aborted) {
        worker.terminate()
        toSettle = true
        return { kind: 'stopped' }
      }
    }
    // From here the memory of the process is the parser's to grow: what it grows by is what this job takes.
    const baseline = process.memoryUsage().rss
    const began = performance.now()
    return await new Promise<DeriveOutcome>((resolve) => {
      let ended = false
      const end = (outcome: DeriveOutcome, keep: boolean): void => {
        if (ended) return
        ended = true
        clearInterval(watch)
        worker.onmessage = null
        worker.onerror = null
        running = undefined
        // A thread that is kept is the one the next job uses; one that is not is ended here, before anything else runs.
        if (keep) kept = worker
        else {
          worker.terminate()
          toSettle = true
        }
        resolve(outcome)
      }
      const stop = (): void => end({ kind: 'stopped' }, false)
      const watch = setInterval(() => {
        const grownBytes = process.memoryUsage().rss - baseline
        const elapsedMs = performance.now() - began
        if (grownBytes > limits.memoryLimitBytes) end({ kind: 'memory', bytes: grownBytes }, false)
        else if (elapsedMs >= limits.timeoutMs) end({ kind: 'timeout', elapsedMs }, false)
      }, MEMORY_POLL_MS)
      worker.onmessage = (event: MessageEvent) => {
        const reply = event.data as DeriveAnswer
        if (!reply.ok) {
          end(
            'memory' in reply
              ? { kind: 'memory', bytes: reply.memory }
              : { kind: 'failed', error: reply.error },
            false,
          )
          return
        }
        end(
          { kind: 'derived', derived: reply.derived },
          reply.capacityBytes <= KEPT_THREAD_CAPACITY_BYTES &&
            reply.heapBytes <= KEPT_THREAD_HEAP_BYTES,
        )
      }
      worker.onerror = (event) =>
        end(
          { kind: 'failed', error: `The thread of the parser failed: ${faultIn(event.message)}` },
          false,
        )
      running = { worker, stop }
      worker.postMessage({
        bytes: request.bytes,
        file: request.file,
        memoryLimitBytes: limits.memoryLimitBytes,
      })
    })
  }

  return {
    derive,
    abort(): void {
      aborted = true
      running?.stop()
    },
    end(): void {
      aborted = true
      running?.stop()
      kept?.terminate()
      kept = undefined
      toSettle = true
    },
  }
}
