import { describe, expect, test } from 'bun:test'
import type { Logger } from 'pino'
import { blobKey } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import {
  type Answer,
  ok,
  type RecordedRequest,
  type Responder,
  s3Error,
  startS3Stub,
} from '../helpers/s3-stub'

const BUCKET = 'blueprint'
const sha256 = (content: Uint8Array) => new Bun.CryptoHasher('sha256').update(content).digest('hex')
const toBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64')
const bodyText = (request: RecordedRequest) => new TextDecoder().decode(request.body)
const checksumHeaders = (request: RecordedRequest) =>
  [...request.headers.keys()].filter((name) => name.startsWith('x-amz-checksum-'))

const CONTENT = new TextEncoder().encode('# A document\n')
const KEY = blobKey(sha256(CONTENT))
const OTHER = new TextEncoder().encode('# Another document\n')

interface Context {
  store: S3BlobStore
  requests: RecordedRequest[]
  warnings: string[]
}

/** The one request a test expects the store to have sent. */
function only(requests: RecordedRequest[]): RecordedRequest {
  expect(requests).toHaveLength(1)
  const request = requests[0]
  if (request === undefined) throw new Error('The store sent no request')
  return request
}

async function withStub(
  responder: Responder,
  run: (context: Context) => Promise<void>,
  options: { checksumMode?: 'WHEN_SUPPORTED' | 'WHEN_REQUIRED'; region?: string } = {},
): Promise<void> {
  const stub = await startS3Stub(responder)
  const warnings: string[] = []
  const logger = {
    warn(_fields: unknown, message: string) {
      warnings.push(message)
    },
  } as unknown as Logger
  const region = options.region ?? 'us-east-1'
  const store = new S3BlobStore({
    client: createS3Client({
      endpoint: stub.endpoint,
      region,
      forcePathStyle: true,
      accessKeyId: 'testing',
      secretAccessKey: 'testing',
      checksumMode: options.checksumMode ?? 'WHEN_SUPPORTED',
    }),
    bucket: BUCKET,
    region,
    logger,
  })
  try {
    await run({ store, requests: stub.requests, warnings })
  } finally {
    await stub.stop()
  }
}

const conditionalPut = (request: RecordedRequest) =>
  request.method === 'PUT' && request.path === KEY && request.headers.get('if-none-match') === '*'

describe('blobKey', () => {
  test('is the content address under the first two pairs of hex digits', () => {
    const digest = `ab12cd34${'0'.repeat(56)}`
    expect(blobKey(digest)).toBe(`blobs/sha256/ab/12/${digest}`)
  })

  test('refuses anything that is not a SHA-256', () => {
    for (const bad of [
      '',
      'ab12',
      `AB12${'0'.repeat(60)}`,
      `z${'0'.repeat(63)}`,
      '../etc/passwd',
    ]) {
      expect(() => blobKey(bad)).toThrow(RangeError)
    }
  })
})

describe('S3BlobStore.putIfAbsent', () => {
  test('writes a missing blob with a condition that forbids overwriting', async () => {
    await withStub(
      () => ok({ etag: '"etag"' }),
      async ({ store, requests }) => {
        expect(await store.putIfAbsent(KEY, CONTENT)).toEqual({ created: true })
        const request = only(requests)
        expect(request.method).toBe('PUT')
        expect(request.path).toBe(KEY)
        expect(request.headers.get('if-none-match')).toBe('*')
      },
    )
  })

  test('reports a blob that is already there, without writing', async () => {
    await withStub(
      (request) => (conditionalPut(request) ? s3Error('PreconditionFailed', 412) : ok()),
      async ({ store, requests }) => {
        expect(await store.putIfAbsent(KEY, CONTENT)).toEqual({ created: false })
        expect(requests).toHaveLength(1)
      },
    )
  })

  test('drops the condition for good once the store says it cannot do conditional writes', async () => {
    await withStub(
      (request) => (request.headers.has('if-none-match') ? s3Error('NotImplemented', 501) : ok()),
      async ({ store, requests, warnings }) => {
        expect(await store.putIfAbsent(KEY, CONTENT)).toEqual({ created: true })
        expect(await store.putIfAbsent(blobKey(sha256(OTHER)), OTHER)).toEqual({ created: true })
        expect(requests.map((request) => request.headers.has('if-none-match'))).toEqual([
          true,
          false,
          false,
        ])
        expect(warnings).toHaveLength(1)
      },
    )
  })

  test('retries a write the store answers with a conflict', async () => {
    await withStub(
      (request, index) =>
        conditionalPut(request) && index < 2 ? s3Error('InternalError', 409) : ok(),
      async ({ store, requests }) => {
        expect(await store.putIfAbsent(KEY, CONTENT)).toEqual({ created: true })
        expect(requests).toHaveLength(3)
      },
    )
  })

  test('gives up after a few conflicts and reports the failure', async () => {
    await withStub(
      () => s3Error('InternalError', 409),
      async ({ store, requests }) => {
        await expect(store.putIfAbsent(KEY, CONTENT)).rejects.toThrow()
        expect(requests).toHaveLength(4)
      },
    )
  })

  test('does not retry other failures', async () => {
    await withStub(
      () => s3Error('AccessDenied', 403),
      async ({ store, requests }) => {
        await expect(store.putIfAbsent(KEY, CONTENT)).rejects.toThrow()
        expect(requests).toHaveLength(1)
      },
    )
  })

  test('sends the SHA-256 it is given, so the store can verify the content', async () => {
    await withStub(
      () => ok(),
      async ({ store, requests }) => {
        const digest = sha256(CONTENT)
        await store.putIfAbsent(KEY, CONTENT, { sha256: digest })
        const request = only(requests)
        expect(request.headers.get('x-amz-checksum-sha256')).toBe(toBase64(digest))
        expect(request.headers.get('x-amz-sdk-checksum-algorithm')).toBe('SHA256')
      },
    )
  })
})

describe('checksum modes', () => {
  test('WHEN_SUPPORTED adds the default checksum to a write', async () => {
    await withStub(
      () => ok(),
      async ({ store, requests }) => {
        await store.putIfAbsent(KEY, CONTENT)
        expect(checksumHeaders(only(requests))).toContain('x-amz-checksum-crc32')
      },
      { checksumMode: 'WHEN_SUPPORTED' },
    )
  })

  test('WHEN_REQUIRED adds no checksum, for a store that rejects the headers', async () => {
    await withStub(
      () => ok(),
      async ({ store, requests }) => {
        await store.putIfAbsent(KEY, CONTENT)
        expect(checksumHeaders(only(requests))).toEqual([])
      },
      { checksumMode: 'WHEN_REQUIRED' },
    )
  })
})

describe('S3BlobStore.get and stat', () => {
  const stored: Answer = {
    status: 200,
    headers: {
      etag: '"etag"',
      'content-type': 'text/markdown',
      'x-amz-version-id': 'version-1',
      'x-amz-checksum-sha256': toBase64(sha256(CONTENT)),
      'last-modified': 'Sun, 29 Nov 2026 12:00:00 GMT',
    },
    body: CONTENT,
  }
  const info = {
    size: CONTENT.byteLength,
    etag: '"etag"',
    versionId: 'version-1',
    contentType: 'text/markdown',
    lastModified: new Date('2026-11-29T12:00:00Z'),
    checksumSha256: sha256(CONTENT),
  }

  test('streams a stored blob back with what the store records about it', async () => {
    await withStub(
      () => stored,
      async ({ store, requests }) => {
        const blob = await store.get(KEY)
        expect(blob).toEqual({ body: expect.any(ReadableStream), ...info })
        const chunks: Uint8Array[] = []
        for await (const chunk of blob?.body ?? []) chunks.push(chunk)
        expect(Buffer.concat(chunks).equals(CONTENT)).toBe(true)
        expect(only(requests).method).toBe('GET')
      },
    )
  })

  test('reads one specific version when asked', async () => {
    await withStub(
      () => stored,
      async ({ store, requests }) => {
        await store.get(KEY, { versionId: 'version-1' })
        expect(only(requests).query.get('versionId')).toBe('version-1')
      },
    )
  })

  test('ends a read when its signal is aborted, and sends no request for a signal aborted before the send', async () => {
    // The client has no limit of its own on the time a request takes once it is connected, so the worker of the indexer bounds the read of a file this way (D-11). A request in flight is ended the same way: the tests of the worker show it against a store that never answers.
    await withStub(
      () => stored,
      async ({ store, requests }) => {
        await expect(store.get(KEY, { signal: AbortSignal.abort() })).rejects.toMatchObject({
          name: 'AbortError',
        })
        expect(requests).toEqual([])

        const controller = new AbortController()
        const reading = store.get(KEY, { signal: controller.signal })
        controller.abort()
        await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
        expect(requests).toEqual([])
      },
    )
  })

  test('answers undefined for a missing blob instead of failing', async () => {
    await withStub(
      () => ({ status: 404 }),
      async ({ store }) => {
        expect(await store.get(KEY)).toBeUndefined()
        expect(await store.stat(KEY)).toBeUndefined()
      },
    )
  })

  test('fails on other errors', async () => {
    await withStub(
      () => s3Error('AccessDenied', 403),
      async ({ store }) => {
        await expect(store.get(KEY)).rejects.toThrow()
        await expect(store.stat(KEY)).rejects.toThrow()
      },
    )
  })

  test('stat describes the blob without transferring it', async () => {
    await withStub(
      () => stored,
      async ({ store, requests }) => {
        expect(await store.stat(KEY)).toEqual(info)
        expect(only(requests).method).toBe('HEAD')
      },
    )
  })

  test('delete addresses the current version, or one version when asked', async () => {
    await withStub(
      () => ({ status: 204 }),
      async ({ store, requests }) => {
        await store.delete(KEY)
        await store.delete(KEY, { versionId: 'version-1' })
        expect(requests.map((request) => [request.method, request.query.get('versionId')])).toEqual(
          [
            ['DELETE', null],
            ['DELETE', 'version-1'],
          ],
        )
      },
    )
  })
})

describe('bucket administration', () => {
  test('creates a bucket that does not exist', async () => {
    await withStub(
      (request) => (request.method === 'HEAD' ? { status: 404 } : ok()),
      async ({ store, requests }) => {
        expect(await store.ensureBucket()).toBe('created')
        expect(requests.map((request) => request.method)).toEqual(['HEAD', 'PUT'])
        // us-east-1 is the region of AWS's default endpoint; a location constraint there is an error.
        expect(bodyText(requests[1] as RecordedRequest)).not.toContain('LocationConstraint')
      },
    )
  })

  test('names the region when it creates a bucket anywhere else', async () => {
    await withStub(
      (request) => (request.method === 'HEAD' ? { status: 404 } : ok()),
      async ({ store, requests }) => {
        expect(await store.ensureBucket()).toBe('created')
        expect(requests.map((request) => request.method)).toEqual(['HEAD', 'PUT'])
        expect(bodyText(requests[1] as RecordedRequest)).toContain(
          '<LocationConstraint>eu-west-1</LocationConstraint>',
        )
      },
      { region: 'eu-west-1' },
    )
  })

  test('leaves a bucket alone that already exists', async () => {
    await withStub(
      () => ok(),
      async ({ store, requests }) => {
        expect(await store.ensureBucket()).toBe('existing')
        expect(requests.map((request) => request.method)).toEqual(['HEAD'])
      },
    )
  })

  test('accepts a bucket that appeared between the check and the creation', async () => {
    await withStub(
      (request) =>
        request.method === 'HEAD' ? { status: 404 } : s3Error('BucketAlreadyOwnedByYou', 409),
      async ({ store }) => {
        expect(await store.ensureBucket()).toBe('existing')
      },
    )
  })

  test('fails when the bucket belongs to someone else', async () => {
    await withStub(
      (request) =>
        request.method === 'HEAD' ? { status: 404 } : s3Error('BucketAlreadyExists', 409),
      async ({ store }) => {
        await expect(store.ensureBucket()).rejects.toThrow()
      },
    )
  })

  test('reports the versioning state of the bucket', async () => {
    const versioning = (status?: string): Answer => ({
      status: 200,
      headers: { 'content-type': 'application/xml' },
      body: `<VersioningConfiguration>${status === undefined ? '' : `<Status>${status}</Status>`}</VersioningConfiguration>`,
    })
    for (const [status, expected] of [
      ['Enabled', 'Enabled'],
      ['Suspended', 'Suspended'],
      [undefined, 'none'],
    ] as const) {
      await withStub(
        () => versioning(status),
        async ({ store }) => {
          expect(await store.describeBucket()).toEqual({ versioning: expected })
        },
      )
    }
  })

  test('enables versioning and sets the lifecycle rules it is given', async () => {
    await withStub(
      () => ok(),
      async ({ store, requests }) => {
        await store.enableVersioning()
        await store.setLifecycle([
          {
            ID: 'expire',
            Status: 'Enabled',
            Filter: {},
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
          },
        ])
        expect(bodyText(requests[0] as RecordedRequest)).toContain('<Status>Enabled</Status>')
        const lifecycle = requests[1] as RecordedRequest
        expect(lifecycle.query.has('lifecycle')).toBe(true)
        expect(bodyText(lifecycle)).toContain('<ID>expire</ID>')
      },
    )
  })
})
