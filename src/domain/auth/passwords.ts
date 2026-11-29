import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/** The work scrypt does per hash. It is written into every hash, so it can change without a new format. */
export interface ScryptCost {
  N: number
  r: number
  p: number
}

/** 64 MiB and about 70 ms on the development machine. */
export const DEFAULT_SCRYPT_COST: ScryptCost = { N: 1 << 16, r: 8, p: 1 }

/** Above this, a hash in the configuration could stop the process for a long time. */
const MAXIMUM_COST: ScryptCost = { N: 1 << 24, r: 32, p: 16 }

const KEY_BYTES = 64
const SALT_BYTES = 16

/**
 * How a password is stored in the configuration: in plain text, or as a
 * scrypt hash in the form `scrypt$N$r$p$salt$hash`, the last two parts being
 * base64. `malformed` is a value that starts like a hash and is not one; it can
 * never be verified.
 */
export type StoredPassword =
  | { kind: 'plaintext'; password: string }
  | { kind: 'scrypt'; cost: ScryptCost; salt: Buffer; hash: Buffer }
  | { kind: 'malformed' }

const HASH_FORM =
  /^scrypt\$(?<n>\d+)\$(?<r>\d+)\$(?<p>\d+)\$(?<salt>[A-Za-z0-9+/]+={0,2})\$(?<hash>[A-Za-z0-9+/]+={0,2})$/

// scrypt needs 128 * N * r bytes, and Node refuses to start above its default limit of 32 MiB unless told.
const memoryLimit = (cost: ScryptCost) => 256 * cost.N * cost.r * cost.p

/** Hashes a password for `AUTH_BASIC_USERS`. */
export function hashPassword(password: string, cost: ScryptCost = DEFAULT_SCRYPT_COST): string {
  const salt = randomBytes(SALT_BYTES)
  const hash = scryptSync(password, salt, KEY_BYTES, { ...cost, maxmem: memoryLimit(cost) })
  return ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64'), hash.toString('base64')].join(
    '$',
  )
}

export function parseStoredPassword(value: string): StoredPassword {
  if (!value.startsWith('scrypt$')) return { kind: 'plaintext', password: value }
  const parts = HASH_FORM.exec(value)?.groups
  if (parts === undefined) return { kind: 'malformed' }
  const cost: ScryptCost = { N: Number(parts.n), r: Number(parts.r), p: Number(parts.p) }
  const salt = Buffer.from(parts.salt ?? '', 'base64')
  const hash = Buffer.from(parts.hash ?? '', 'base64')
  const sane =
    Number.isInteger(cost.N) &&
    cost.N >= 2 &&
    (cost.N & (cost.N - 1)) === 0 &&
    cost.N <= MAXIMUM_COST.N &&
    cost.r >= 1 &&
    cost.r <= MAXIMUM_COST.r &&
    cost.p >= 1 &&
    cost.p <= MAXIMUM_COST.p &&
    salt.length > 0 &&
    hash.length > 0
  return sane ? { kind: 'scrypt', cost, salt, hash } : { kind: 'malformed' }
}

/** Whether a password matches what the configuration holds. */
export function verifyPassword(password: string, stored: StoredPassword): boolean {
  if (stored.kind === 'malformed') return false
  if (stored.kind === 'plaintext') {
    return equal(Buffer.from(password), Buffer.from(stored.password))
  }
  const computed = scryptSync(password, stored.salt, stored.hash.length, {
    ...stored.cost,
    maxmem: memoryLimit(stored.cost),
  })
  return equal(computed, stored.hash)
}

function equal(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}
