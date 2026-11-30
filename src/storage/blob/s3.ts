import { Readable } from 'node:stream'
import {
  type BucketLocationConstraint,
  CreateBucketCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  type LifecycleRule,
  PutBucketLifecycleConfigurationCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  type PutObjectCommandInput,
  type S3Client,
} from '@aws-sdk/client-s3'
import type { Logger } from 'pino'

export type VersioningState = 'Enabled' | 'Suspended' | 'none'

/** A stored blob: its bytes as a stream, and what the store records about it. */
export interface StoredBlob {
  body: ReadableStream<Uint8Array>
  size: number
  etag: string | undefined
  versionId: string | undefined
  contentType: string | undefined
  lastModified: Date | undefined
  /** SHA-256 as 64 hex characters, when the store kept the checksum the blob was written with. */
  checksumSha256: string | undefined
}

export type BlobInfo = Omit<StoredBlob, 'body'>

export interface PutOptions {
  /**
   * SHA-256 of the content as 64 hex characters. When given, the store checks
   * the content against it on arrival, so content damaged in transit is refused.
   */
  sha256?: string
}

export interface S3BlobStoreOptions {
  client: S3Client
  bucket: string
  region: string
  logger: Logger
}

/** Only the standard fields of a failure reported by the S3 API are read. */
interface S3Error extends Error {
  name: string
  $metadata?: { httpStatusCode?: number }
}

const NOT_FOUND = 404
const CONFLICT = 409
const PRECONDITION_FAILED = 412
const NOT_IMPLEMENTED = 501

/** Attempts for a write the store answers with a conflict, which S3 does under rapid concurrent writes. */
const MAX_WRITE_ATTEMPTS = 4

function asS3Error(error: unknown): S3Error | undefined {
  return typeof error === 'object' && error !== null && 'name' in error && '$metadata' in error
    ? (error as S3Error)
    : undefined
}

function httpStatus(error: unknown): number | undefined {
  return asS3Error(error)?.$metadata?.httpStatusCode
}

// S3 stores checksums base64-encoded; the service uses hex everywhere.
const toHex = (base64: string) => Buffer.from(base64, 'base64').toString('hex')
const toBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64')

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * The blob store: immutable content in an S3-compatible bucket. The service is
 * the only client of the bucket, and keys are content addresses (`blobKey`).
 * The same object also administers the bucket, which the bootstrap job needs.
 */
export class S3BlobStore {
  private readonly client: S3Client
  private readonly bucket: string
  private readonly region: string
  private readonly logger: Logger
  /** False once the store has said that it does not support conditional writes. */
  private conditionalWrites = true

  constructor(options: S3BlobStoreOptions) {
    this.client = options.client
    this.bucket = options.bucket
    this.region = options.region
    this.logger = options.logger
  }

  /**
   * Writes the content under `key` unless the key already holds an object.
   * `created` is false when it was already there, which for a content-addressed
   * key means the same bytes.
   *
   * The write is conditional (`If-None-Match: *`), so of several concurrent
   * writers of one key exactly one creates the object. On a store without
   * conditional writes the condition is dropped for the life of the process.
   */
  async putIfAbsent(
    key: string,
    content: Uint8Array,
    options: PutOptions = {},
  ): Promise<{ created: boolean }> {
    const input: PutObjectCommandInput = { Bucket: this.bucket, Key: key, Body: content }
    if (options.sha256 !== undefined) {
      input.ChecksumAlgorithm = 'SHA256'
      input.ChecksumSHA256 = toBase64(options.sha256)
    }

    for (let attempt = 1; ; attempt++) {
      const conditional = this.conditionalWrites
      try {
        await this.client.send(
          new PutObjectCommand(conditional ? { ...input, IfNoneMatch: '*' } : input),
        )
        return { created: true }
      } catch (error) {
        const status = httpStatus(error)
        if (status === PRECONDITION_FAILED && conditional) return { created: false }
        if (
          conditional &&
          (status === NOT_IMPLEMENTED || asS3Error(error)?.name === 'NotImplemented')
        ) {
          this.conditionalWrites = false
          this.logger.warn(
            'The object store does not support conditional writes; blob writes are no longer conditional',
          )
          continue
        }
        if (status === CONFLICT && attempt < MAX_WRITE_ATTEMPTS) {
          await wait(25 * 2 ** attempt)
          continue
        }
        throw error
      }
    }
  }

  /**
   * The blob under `key`, or `undefined` when there is none. The caller must
   * read or cancel `body`. With `signal`, the request is ended when the signal
   * is aborted, by an `AbortError`: the client has no limit of its own on the
   * time a request may take once it is connected, so a caller that must not
   * wait for a store that never answers bounds it this way.
   */
  async get(
    key: string,
    options: { versionId?: string; signal?: AbortSignal } = {},
  ): Promise<StoredBlob | undefined> {
    try {
      const output = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          // S3 returns a stored checksum only to a request that asks for it.
          ChecksumMode: 'ENABLED',
          ...(options.versionId === undefined ? {} : { VersionId: options.versionId }),
        }),
        options.signal === undefined ? undefined : { abortSignal: options.signal },
      )
      return {
        body: Readable.toWeb(output.Body as Readable) as ReadableStream<Uint8Array>,
        size: output.ContentLength ?? 0,
        etag: output.ETag,
        versionId: output.VersionId,
        contentType: output.ContentType,
        lastModified: output.LastModified,
        checksumSha256: output.ChecksumSHA256 ? toHex(output.ChecksumSHA256) : undefined,
      }
    } catch (error) {
      if (httpStatus(error) === NOT_FOUND) return undefined
      throw error
    }
  }

  /** What the store records about the blob, read without transferring the content. */
  async stat(key: string): Promise<BlobInfo | undefined> {
    try {
      const output = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key, ChecksumMode: 'ENABLED' }),
      )
      return {
        size: output.ContentLength ?? 0,
        etag: output.ETag,
        versionId: output.VersionId,
        contentType: output.ContentType,
        lastModified: output.LastModified,
        checksumSha256: output.ChecksumSHA256 ? toHex(output.ChecksumSHA256) : undefined,
      }
    } catch (error) {
      if (httpStatus(error) === NOT_FOUND) return undefined
      throw error
    }
  }

  /**
   * Deletes the current version, which puts a delete marker on a versioned
   * bucket, or one specific version when `versionId` is given.
   */
  async delete(key: string, options: { versionId?: string } = {}): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(options.versionId === undefined ? {} : { VersionId: options.versionId }),
      }),
    )
  }

  /** Creates the bucket when it does not exist. Fails when it belongs to someone else. */
  async ensureBucket(): Promise<'created' | 'existing'> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }))
      return 'existing'
    } catch (error) {
      if (httpStatus(error) !== NOT_FOUND) throw error
    }
    try {
      await this.client.send(
        new CreateBucketCommand({
          Bucket: this.bucket,
          // AWS S3 accepts a location constraint everywhere except us-east-1, where it must be left out.
          ...(this.region === 'us-east-1'
            ? {}
            : {
                CreateBucketConfiguration: {
                  LocationConstraint: this.region as BucketLocationConstraint,
                },
              }),
        }),
      )
      return 'created'
    } catch (error) {
      if (httpStatus(error) === CONFLICT && asS3Error(error)?.name === 'BucketAlreadyOwnedByYou') {
        return 'existing'
      }
      throw error
    }
  }

  async describeBucket(): Promise<{ versioning: VersioningState }> {
    const output = await this.client.send(new GetBucketVersioningCommand({ Bucket: this.bucket }))
    const versioning: VersioningState =
      output.Status === 'Enabled' || output.Status === 'Suspended' ? output.Status : 'none'
    return { versioning }
  }

  async enableVersioning(): Promise<void> {
    await this.client.send(
      new PutBucketVersioningCommand({
        Bucket: this.bucket,
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    )
  }

  async setLifecycle(rules: LifecycleRule[]): Promise<void> {
    await this.client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: this.bucket,
        LifecycleConfiguration: { Rules: rules },
      }),
    )
  }
}
