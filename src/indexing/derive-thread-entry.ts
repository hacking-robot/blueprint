import { fullGC, heapStats } from 'bun:jsc'
import type { DerivedDocument } from '../domain/derived'
import { errorOf } from '../domain/jobs'
import type { DeriveMessage, DeriveReply } from './derive-thread'
import { deriveFile } from './pipeline'

/**
 * The entry of the thread that parses (`derive-thread.ts` loads this file as
 * a Worker). It says once that the pipeline is loaded, and then answers each
 * message with the rows derived from the bytes it names, with the error, or
 * with the size of its heap when the job took more than the memory limit.
 *
 * Two things are read in this thread, where they cannot be fooled by what
 * the rest of the process does:
 *
 * - How much the heap holds once the job is done. It is what the job needed
 *   at its most, since the heap gives its blocks back only when the thread
 *   ends. It is compared with the memory limit here, because memory that the
 *   job reused, of the process or of an earlier job, would not have shown in
 *   the memory of the process while the job ran.
 * - How much the heap keeps after a full collection. The parser leaves
 *   hundreds of megabytes behind on a large document (668 MB before the
 *   collection after 100,000 headings, 65 MB after it, in 7 ms), and a thread
 *   kept for the next job must not keep them. The worker ends a thread that
 *   stays large.
 */

/** The global scope of a Worker thread, as far as this entry uses it. Bun compiles without the DOM library, so it is named here. */
interface ThreadScope {
  onmessage: ((event: MessageEvent) => void) | null
}

const scope = globalThis as unknown as ThreadScope

scope.onmessage = async (event: MessageEvent): Promise<void> => {
  const { bytes, file, memoryLimitBytes } = event.data as DeriveMessage
  let derived: DerivedDocument
  try {
    derived = await deriveFile({ bytes, file })
  } catch (error) {
    const reply: DeriveReply = { ok: false, error: errorOf(error) }
    postMessage(reply)
    return
  }
  const capacityBytes = heapStats().heapCapacity
  if (capacityBytes > memoryLimitBytes) {
    const reply: DeriveReply = { ok: false, memory: capacityBytes }
    postMessage(reply)
    return
  }
  const heapBytes = fullGC()
  const reply: DeriveReply = { ok: true, derived, capacityBytes, heapBytes }
  postMessage(reply)
}

const ready: DeriveReply = { ready: true }
postMessage(ready)
