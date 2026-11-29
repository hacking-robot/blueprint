import { createHash, randomBytes } from 'node:crypto'

/** Service tokens start with this, so that a leaked one is recognisable as ours. */
export const TOKEN_PREFIX = 'bp_'

const TOKEN_BYTES = 32
const TOKEN_FORM = /^bp_[A-Za-z0-9_-]{43}$/

/** A new service token. It is shown once and stored only as a hash (FR-U2). */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString('base64url')
}

/** What is stored and looked up: the SHA-256 of a token, as hex. */
export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Whether a value can be a token at all, which costs less than a lookup. */
export function hasTokenShape(token: string): boolean {
  return TOKEN_FORM.test(token)
}
