import type { LifecycleRule } from '@aws-sdk/client-s3'

/** Days before an upload that was started and never completed is removed. */
export const ABORT_INCOMPLETE_UPLOAD_AFTER_DAYS = 7

/** Days before a superseded object version is removed. Bounds the cost of versioning. */
export const EXPIRE_NONCURRENT_VERSIONS_AFTER_DAYS = 30

/**
 * The lifecycle rules of every bucket of the service (architecture, section 5.3).
 */
export function defaultLifecycleRules(): LifecycleRule[] {
  return [
    {
      ID: 'abort-incomplete-multipart-uploads',
      Status: 'Enabled',
      Filter: {},
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: ABORT_INCOMPLETE_UPLOAD_AFTER_DAYS },
    },
    {
      ID: 'expire-noncurrent-versions',
      Status: 'Enabled',
      Filter: {},
      NoncurrentVersionExpiration: { NoncurrentDays: EXPIRE_NONCURRENT_VERSIONS_AFTER_DAYS },
    },
  ]
}
