const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * The key of a blob under its SHA-256. All content is content-addressed, so no
 * value a client sends ever reaches a key. Example:
 * `blobs/sha256/ab/12/ab12…`.
 */
export function blobKey(sha256Hex: string): string {
  if (!SHA256_HEX.test(sha256Hex)) {
    throw new RangeError('A blob key needs a SHA-256 as 64 lowercase hex characters')
  }
  return `blobs/sha256/${sha256Hex.slice(0, 2)}/${sha256Hex.slice(2, 4)}/${sha256Hex}`
}
