import { S3Client } from '@aws-sdk/client-s3'
import type { Config } from '../../config'

/**
 * Five seconds to connect, so a dependency that is down fails a request
 * instead of holding it until the operating system gives up on the socket.
 */
const CONNECTION_TIMEOUT_MS = 5_000

/**
 * The client for the blob store. Credentials are passed only when they are
 * configured; otherwise the SDK's credential chain applies, which on EC2 is
 * the instance role.
 */
export function createS3Client(
  s3: Pick<
    Config['s3'],
    'endpoint' | 'region' | 'forcePathStyle' | 'accessKeyId' | 'secretAccessKey' | 'checksumMode'
  >,
): S3Client {
  return new S3Client({
    ...(s3.endpoint === undefined ? {} : { endpoint: s3.endpoint }),
    region: s3.region,
    forcePathStyle: s3.forcePathStyle,
    ...(s3.accessKeyId === undefined || s3.secretAccessKey === undefined
      ? {}
      : { credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } }),
    requestChecksumCalculation: s3.checksumMode,
    responseChecksumValidation: s3.checksumMode,
    requestHandler: { connectionTimeoutInMs: CONNECTION_TIMEOUT_MS },
  })
}
