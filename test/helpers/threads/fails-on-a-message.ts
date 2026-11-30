// A thread that says it is ready, and then throws on the first message. For the test of a thread that fails while a job runs.
const scope = globalThis as unknown as { onmessage: ((event: MessageEvent) => void) | null }
scope.onmessage = () => {
  throw new Error('a fault in the thread')
}
postMessage({ ready: true })
