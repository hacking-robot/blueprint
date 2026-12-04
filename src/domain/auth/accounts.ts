import { createHash } from 'node:crypto'
import { hashPassword, parseStoredPassword, type StoredPassword, verifyPassword } from './passwords'

/** A human account, as the configuration names it. */
export interface HumanAccount {
  readonly name: string
  readonly password: StoredPassword
}

export interface PasswordVerifierOptions {
  /** How long a pair that verified once is trusted again without hashing. */
  cacheTtlMs?: number
  /** The most pairs remembered at once. */
  maxEntries?: number
  now?: () => number
  /** The comparison to use. Tests substitute one they can count. */
  compare?: (password: string, stored: StoredPassword) => boolean
  /** The hash an unknown name is checked against, made when the verifier is. Tests substitute one they can count. */
  makeDecoy?: () => StoredPassword
}

/**
 * Checks a name and a password against the configured accounts.
 *
 * A password hash is slow on purpose, and Basic credentials travel with every
 * request (D-14), so a pair that verified once is remembered for a short time.
 * It is kept under a digest of the pair, never as the password itself. An
 * unknown name costs the same hashing time as a wrong password, from the first
 * request of the process on, so that the time a request takes does not reveal
 * which names exist.
 */
export function createPasswordVerifier(
  accounts: readonly HumanAccount[],
  options: PasswordVerifierOptions = {},
): (name: string, password: string) => boolean {
  const ttl = options.cacheTtlMs ?? 5 * 60_000
  const maxEntries = options.maxEntries ?? 1000
  const now = options.now ?? Date.now
  const compare = options.compare ?? verifyPassword
  const byName = new Map(accounts.map((account) => [account.name, account.password]))
  const verified = new Map<string, number>()
  // Made here, and not on the first request that needs it: that request would
  // make a hash and then check against it, twice the work of a wrong password,
  // and so would say, once in each process, that a name does not exist.
  const decoy = (
    options.makeDecoy ?? (() => parseStoredPassword(hashPassword('a password of no account')))
  )()

  return (name, password) => {
    const digest = createHash('sha256').update(`${name}\u0000${password}`).digest('hex')
    const expiry = verified.get(digest)
    if (expiry !== undefined && expiry > now()) return true

    const stored = byName.get(name)
    if (stored === undefined) {
      compare(password, decoy)
      return false
    }
    if (!compare(password, stored)) return false

    if (verified.size >= maxEntries) {
      for (const [key, until] of verified) {
        if (until <= now()) verified.delete(key)
      }
      if (verified.size >= maxEntries) verified.clear()
    }
    verified.set(digest, now() + ttl)
    return true
  }
}
