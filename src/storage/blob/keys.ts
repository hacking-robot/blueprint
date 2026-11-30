const SHA256_HEX = /^[0-9a-f]{64}$/

/** The SHA-256 of content, as 64 lowercase hex characters: the address of its blob. */
export function sha256Hex(content: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex')
}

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
