import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import pino from 'pino'
import { blobKey } from '../../src/storage/blob/keys'
import { defaultLifecycleRules } from '../../src/storage/blob/lifecycle'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/**
 * The S3 contract test: what the blob store needs from an S3-compatible
 * service, checked through the blob store's own methods.
 *
 * By default it runs against RustFS, the local store of the development stack,
 * in a container that is thrown away afterwards. To run the same checks
 * against a real bucket, set `S3_CONTRACT_ENDPOINT`, `S3_CONTRACT_BUCKET`,
 * `S3_CONTRACT_ACCESS_KEY_ID`, `S3_CONTRACT_SECRET_ACCESS_KEY` and, if it is
 * not `us-east-1`, `S3_CONTRACT_REGION`. Use a bucket that exists for these
 * tests: they enable versioning on it, replace its lifecycle rules and write
 * to it. Every key is unique to a run, so the suite can be repeated.
 */

interface Connection {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

const realBucket: Connection | undefined = process.env.S3_CONTRACT_ENDPOINT
  ? {
      endpoint: process.env.S3_CONTRACT_ENDPOINT,
      region: process.env.S3_CONTRACT_REGION ?? 'us-east-1',
      bucket: process.env.S3_CONTRACT_BUCKET ?? '',
      accessKeyId: process.env.S3_CONTRACT_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.S3_CONTRACT_SECRET_ACCESS_KEY ?? '',
    }
  : undefined

const MiB = 1024 * 1024
/** Distinguishes the content of this run from that of earlier runs on a bucket that persists. */
const RUN = Date.now().toString(36)

const encode = (text: string) => new TextEncoder().encode(text)
const sha256 = (content: Uint8Array) => new Bun.CryptoHasher('sha256').update(content).digest('hex')
const randomBytes = (size: number) => crypto.getRandomValues(new Uint8Array(size))

async function readAll(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const chunk of body) chunks.push(chunk)
  return Buffer.concat(chunks)
}

let local: LocalObjectStore | undefined
let connection: Connection
let client: S3Client
let store: S3BlobStore

function clientFor(checksumMode: 'WHEN_SUPPORTED' | 'WHEN_REQUIRED' = 'WHEN_SUPPORTED') {
  return createS3Client({ ...connection, forcePathStyle: true, checksumMode })
}

beforeAll(async () => {
  if (realBucket) {
    connection = realBucket
  } else {
    local = await startRustFS()
    connection = {
      endpoint: local.endpoint,
      region: LOCAL_S3_REGION,
      bucket: 'blueprint',
      accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
      secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
    }
  }
  client = clientFor()
  store = new S3BlobStore({
    client,
    bucket: connection.bucket,
    region: connection.region,
    logger: pino({ level: 'silent' }),
  })
}, 120_000)

afterAll(async () => {
  await local?.stop()
}, 60_000)

describe('bucket', () => {
  // The first request meets a store that has only just started, on a daemon that is starting the databases of the other files at the same time. It took more than the 5 s of a test in one run of four (review of R1.3), so it has the time the others take to start.
  test('is reached, created when it is missing, and described', async () => {
    expect(await store.ensureBucket()).toBe(realBucket ? 'existing' : 'created')
    if (!realBucket) {
      expect(await store.describeBucket()).toEqual({ versioning: 'none' })
    }
    await client.send(new HeadBucketCommand({ Bucket: connection.bucket }))
  }, 30_000)

  test('is left alone when it exists', async () => {
    expect(await store.ensureBucket()).toBe('existing')
  })
})

describe('blobs', () => {
  const small = encode(`# A small document (${RUN})\n`)
  const smallKey = blobKey(sha256(small))

  test('a missing blob is written, then streams back unchanged with its checksum', async () => {
    expect(await store.putIfAbsent(smallKey, small, { sha256: sha256(small) })).toEqual({
      created: true,
    })
    const blob = await store.get(smallKey)
    expect(blob && (await readAll(blob.body)).equals(small)).toBe(true)
    expect(blob?.size).toBe(small.byteLength)
    expect(blob?.checksumSha256).toBe(sha256(small))
    expect(await store.stat(smallKey)).toMatchObject({
      size: small.byteLength,
      checksumSha256: sha256(small),
    })
  })

  test('a blob that is already there is not written again', async () => {
    const before = await store.stat(smallKey)
    expect(await store.putIfAbsent(smallKey, small)).toEqual({ created: false })
    expect((await store.stat(smallKey))?.versionId).toBe(before?.versionId)
  })

  test('of concurrent writers of one key, exactly one creates the blob', async () => {
    const content = encode(`# Written by many at once (${RUN})\n`)
    const key = blobKey(sha256(content))
    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.putIfAbsent(key, content)),
    )
    expect(results.filter((result) => result.created)).toHaveLength(1)
    const versions = await client.send(
      new ListObjectVersionsCommand({ Bucket: connection.bucket, Prefix: key }),
    )
    expect(versions.Versions).toHaveLength(1)
  }, 60_000)

  test('a blob of 12 MiB streams back unchanged', async () => {
    const large = randomBytes(12 * MiB)
    const key = blobKey(sha256(large))
    expect(await store.putIfAbsent(key, large, { sha256: sha256(large) })).toEqual({
      created: true,
    })
    const blob = await store.get(key)
    expect(blob?.size).toBe(large.byteLength)
    if (blob === undefined) throw new Error('The large blob is missing')
    expect(new Bun.CryptoHasher('sha256').update(await readAll(blob.body)).digest('hex')).toBe(
      sha256(large),
    )
  }, 60_000)

  test('a missing blob answers undefined', async () => {
    const absent = blobKey(sha256(encode(`# Never stored (${RUN})\n`)))
    expect(await store.get(absent)).toBeUndefined()
    expect(await store.stat(absent)).toBeUndefined()
  })

  test('content that does not match its SHA-256 is refused by the store', async () => {
    const content = encode(`# Damaged on the way (${RUN})\n`)
    const key = blobKey(sha256(content))
    await expect(
      store.putIfAbsent(key, content, { sha256: sha256(encode('something else')) }),
    ).rejects.toThrow()
    expect(await store.stat(key)).toBeUndefined()
  })
})

describe('versioning', () => {
  const first = encode(`# First revision (${RUN})\n`)
  const key = blobKey(sha256(first))
  let firstVersionId: string | undefined

  test('is enabled and reported', async () => {
    await store.enableVersioning()
    expect(await store.describeBucket()).toEqual({ versioning: 'Enabled' })
    const raw = await client.send(new GetBucketVersioningCommand({ Bucket: connection.bucket }))
    expect(raw.Status).toBe('Enabled')
  })

  test('a delete hides the blob but keeps its earlier version', async () => {
    expect(await store.putIfAbsent(key, first)).toEqual({ created: true })
    firstVersionId = (await store.stat(key))?.versionId
    await store.delete(key)
    expect(await store.get(key)).toBeUndefined()
    const earlier = await store.get(key, { versionId: firstVersionId })
    expect(earlier && (await readAll(earlier.body)).equals(first)).toBe(true)
  })

  test('a blob that a delete hides can be written again, as a new version', async () => {
    // Garbage collection deletes blobs with ordinary deletes, so this is how a purged blob comes back.
    expect(await store.putIfAbsent(key, first)).toEqual({ created: true })
    const again = await store.stat(key)
    expect(again?.versionId).toBeDefined()
    expect(again?.versionId).not.toBe(firstVersionId)
    const versions = await client.send(
      new ListObjectVersionsCommand({ Bucket: connection.bucket, Prefix: key }),
    )
    expect(versions.Versions).toHaveLength(2)
    expect(versions.DeleteMarkers).toHaveLength(1)
  })

  test('one version can be removed for good', async () => {
    const current = await store.stat(key)
    await store.delete(key, { versionId: current?.versionId })
    const versions = await client.send(
      new ListObjectVersionsCommand({ Bucket: connection.bucket, Prefix: key }),
    )
    expect(versions.Versions?.map((version) => version.VersionId)).toEqual([firstVersionId])
  })
})

describe('lifecycle rules', () => {
  test('the rules are stored and returned', async () => {
    const rules = defaultLifecycleRules()
    await store.setLifecycle(rules)
    const stored = await client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: connection.bucket }),
    )
    expect(stored.Rules).toHaveLength(rules.length)
    for (const rule of rules) {
      expect(stored.Rules?.find((candidate) => candidate.ID === rule.ID)).toMatchObject(rule)
    }
  })
})

describe('checksum modes', () => {
  test('WHEN_REQUIRED writes and reads without any checksum header', async () => {
    const strict = clientFor('WHEN_REQUIRED')
    const content = encode(`# No checksums here (${RUN})\n`)
    const key = blobKey(sha256(content))
    await strict.send(new PutObjectCommand({ Bucket: connection.bucket, Key: key, Body: content }))
    const object = await strict.send(new GetObjectCommand({ Bucket: connection.bucket, Key: key }))
    expect(object.ChecksumCRC32).toBeUndefined()
    const bytes = await object.Body?.transformToByteArray()
    expect(bytes && Buffer.from(bytes).equals(content)).toBe(true)
  })
})

describe('presigned URLs', () => {
  // A URL is signed together with the headers of the request that will carry it. With checksums
  // on, the SDK adds a checksum header to a signed upload, which a plain HTTP client does not
  // send; so upload URLs are signed by a client that sends no checksums.
  const signer = () => clientFor('WHEN_REQUIRED')

  test('a download URL hands out the object', async () => {
    const content = encode(`# Downloaded through a signed URL (${RUN})\n`)
    const key = blobKey(sha256(content))
    await store.putIfAbsent(key, content)
    const url = await getSignedUrl(
      signer(),
      new GetObjectCommand({ Bucket: connection.bucket, Key: key }),
      { expiresIn: 60 },
    )
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).equals(content)).toBe(true)
  })

  test('an upload URL accepts an object', async () => {
    const content = encode(`# Uploaded through a signed URL (${RUN})\n`)
    const key = `blobs/presigned/${sha256(content)}`
    const url = await getSignedUrl(
      signer(),
      new PutObjectCommand({ Bucket: connection.bucket, Key: key }),
      { expiresIn: 60 },
    )
    const response = await fetch(url, { method: 'PUT', body: content })
    expect(response.status).toBe(200)
    const blob = await store.get(key)
    expect(blob && (await readAll(blob.body)).equals(content)).toBe(true)
  })

  test('a URL whose signature was changed is rejected', async () => {
    const signed = new URL(
      await getSignedUrl(
        signer(),
        new GetObjectCommand({
          Bucket: connection.bucket,
          Key: blobKey(sha256(encode(`# Anything (${RUN})\n`))),
        }),
        { expiresIn: 60 },
      ),
    )
    const signature = signed.searchParams.get('X-Amz-Signature') ?? ''
    const last = signature.at(-1)
    signed.searchParams.set(
      'X-Amz-Signature',
      `${signature.slice(0, -1)}${last === '0' ? '1' : '0'}`,
    )
    const response = await fetch(signed)
    expect(response.status).toBe(403)
  })
})

describe('multipart upload', () => {
  test('completes in several parts and yields the original bytes', async () => {
    const content = randomBytes(11 * MiB)
    const key = `blobs/multipart/${sha256(content)}`
    const upload = new Upload({
      client,
      params: { Bucket: connection.bucket, Key: key, Body: content },
      leavePartsOnError: true,
    })
    await upload.done()
    const blob = await store.get(key)
    expect(blob && (await readAll(blob.body)).equals(content)).toBe(true)
  }, 120_000)

  test('an aborted upload leaves nothing behind', async () => {
    const key = `blobs/multipart/aborted-${RUN}`
    const created = await client.send(
      new CreateMultipartUploadCommand({ Bucket: connection.bucket, Key: key }),
    )
    const uploadId = created.UploadId
    expect(uploadId).toBeDefined()
    await client.send(
      new UploadPartCommand({
        Bucket: connection.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: 1,
        Body: randomBytes(64 * 1024),
      }),
    )
    await client.send(
      new AbortMultipartUploadCommand({ Bucket: connection.bucket, Key: key, UploadId: uploadId }),
    )
    const pending = await client.send(
      new ListMultipartUploadsCommand({ Bucket: connection.bucket }),
    )
    expect(pending.Uploads ?? []).toHaveLength(0)
  })
})
