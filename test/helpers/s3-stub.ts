/** One request as the stub saw it. */
export interface RecordedRequest {
  method: string
  /** Path without the bucket, since the stub is addressed with path-style URLs. */
  path: string
  query: URLSearchParams
  headers: Headers
  body: ArrayBuffer
}

export interface Answer {
  status: number
  headers?: Record<string, string>
  body?: string | Uint8Array
}

/** Decides what the stub answers. `index` is the number of requests before this one. */
export type Responder = (request: RecordedRequest, index: number) => Answer

export interface S3Stub {
  endpoint: string
  requests: RecordedRequest[]
  stop(): Promise<void>
}

/** A failure as the S3 API reports it: a status and an XML error code. */
export function s3Error(code: string, status: number): Answer {
  return {
    status,
    headers: { 'content-type': 'application/xml' },
    body: `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
  }
}

export const ok = (headers: Record<string, string> = {}): Answer => ({
  status: 200,
  headers,
})

/**
 * A minimal stand-in for the S3 API on a random local port: it records every
 * request and answers what the test decides. It lets each branch of the blob
 * store be exercised without a real object store.
 */
export async function startS3Stub(responder: Responder): Promise<S3Stub> {
  const requests: RecordedRequest[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const record: RecordedRequest = {
        method: request.method,
        // With path-style addressing the bucket is the first segment; what follows is the object key.
        path: url.pathname.replace(/^\/[^/]+\/?/, ''),
        query: url.searchParams,
        headers: request.headers,
        body: await request.arrayBuffer(),
      }
      requests.push(record)
      const answer = responder(record, requests.length - 1)
      return new Response(answer.body ?? null, {
        status: answer.status,
        headers: answer.headers ?? {},
      })
    },
  })
  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    requests,
    stop: async () => {
      await server.stop(true)
    },
  }
}
