// A thread that says it is ready 600 ms late, and then parses as the real one does: what the entry looks like on a machine where the pipeline loads more slowly than the time limit of a job. For the test of a start that is not bounded by that limit.
import { fullGC, heapStats } from 'bun:jsc'
import type { DerivedDocument } from '../../../src/domain/derived'
import { errorOf } from '../../../src/domain/jobs'
import type { DeriveMessage, DeriveReply } from '../../../src/indexing/derive-thread'
import { deriveFile } from '../../../src/indexing/pipeline'

const scope = globalThis as unknown as { onmessage: ((event: MessageEvent) => void) | null }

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
  const reply: DeriveReply = { ok: true, derived, capacityBytes, heapBytes: fullGC() }
  postMessage(reply)
}

setTimeout(() => postMessage({ ready: true }), 600)
