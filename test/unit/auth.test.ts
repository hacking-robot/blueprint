import { describe, expect, test } from 'bun:test'
import { createPasswordVerifier, type HumanAccount } from '../../src/domain/auth/accounts'
import {
  DEFAULT_SCRYPT_COST,
  hashPassword,
  parseStoredPassword,
  verifyPassword,
} from '../../src/domain/auth/passwords'
import { hasScope, type Principal } from '../../src/domain/auth/principal'
import { isScope, scopes } from '../../src/domain/auth/scopes'
import { generateToken, hasTokenShape, tokenHash } from '../../src/domain/auth/tokens'
import { problemResponse, problems, problemTypes } from '../../src/domain/problems'

const human: Principal = { kind: 'human', name: 'alice' }
const reader: Principal = {
  kind: 'service',
  clientId: '11111111-1111-7111-8111-111111111111',
  name: 'pipeline',
  scopes: ['docs:read'],
}

describe('scopes', () => {
  test('are the seven of FR-U1, and nothing else is one', () => {
    expect(scopes).toEqual([
      'docs:read',
      'docs:write',
      'docs:delete',
      'assets:write',
      'search',
      'collections:admin',
      'admin',
    ])
    expect(isScope('docs:read')).toBe(true)
    expect(isScope('docs:admin')).toBe(false)
  })
})

describe('principals', () => {
  test('a human account holds every scope, administration included', () => {
    for (const scope of scopes) expect(hasScope(human, scope)).toBe(true)
  })

  test('a service principal holds exactly the scopes of its token', () => {
    expect(hasScope(reader, 'docs:read')).toBe(true)
    expect(hasScope(reader, 'docs:write')).toBe(false)
    expect(hasScope({ ...reader, scopes: [] }, 'docs:read')).toBe(false)
  })
})

describe('password hashes', () => {
  test('a password verifies against its own hash and no other', () => {
    const stored = parseStoredPassword(hashPassword('correct horse'))
    expect(stored.kind).toBe('scrypt')
    expect(verifyPassword('correct horse', stored)).toBe(true)
    expect(verifyPassword('correct horse ', stored)).toBe(false)
    expect(verifyPassword('', stored)).toBe(false)
  })

  test('have the form scrypt$N$r$p$salt$hash, with the cost in them', () => {
    const hash = hashPassword('pw', { N: 1 << 13, r: 8, p: 2 })
    const parts = hash.split('$')
    expect(parts).toHaveLength(6)
    expect(parts.slice(0, 4)).toEqual(['scrypt', '8192', '8', '2'])
    expect(verifyPassword('pw', parseStoredPassword(hash))).toBe(true)
  })

  test('two hashes of one password differ, because the salt is random', () => {
    expect(hashPassword('pw')).not.toBe(hashPassword('pw'))
  })

  test('the default cost is 2^16 with r of 8 and p of 1', () => {
    expect(DEFAULT_SCRYPT_COST).toEqual({ N: 1 << 16, r: 8, p: 1 })
    expect(hashPassword('pw').startsWith('scrypt$65536$8$1$')).toBe(true)
  })

  test('a value without the prefix is a password in plain text', () => {
    expect(parseStoredPassword('hunter2')).toEqual({ kind: 'plaintext', password: 'hunter2' })
    expect(verifyPassword('hunter2', parseStoredPassword('hunter2'))).toBe(true)
    expect(verifyPassword('hunter3', parseStoredPassword('hunter2'))).toBe(false)
  })

  test('a value that starts like a hash and is not one can never verify', () => {
    const [prefix, salt, digest] = [
      'scrypt$65536$8$1$',
      Buffer.alloc(16, 7).toString('base64'),
      Buffer.alloc(64, 9).toString('base64'),
    ]
    const wellFormed = `${prefix}${salt}$${digest}`
    const malformed = [
      'scrypt$',
      'scrypt$65536$8$1',
      'scrypt$65536$8$1$$',
      `${prefix}${salt}$`,
      // A cost that is not a power of two, zero, or far too large
      `scrypt$65537$8$1$${salt}$${digest}`,
      `scrypt$1$8$1$${salt}$${digest}`,
      `scrypt$33554432$8$1$${salt}$${digest}`,
      `scrypt$65536$0$1$${salt}$${digest}`,
      `scrypt$65536$8$0$${salt}$${digest}`,
      // Not base64
      `scrypt$65536$8$1$not*base64$${digest}`,
      `scrypt$65536$8$1$${salt}$????`,
      `scrypt$65536$8$1$${salt}`,
    ]
    expect(parseStoredPassword(wellFormed).kind).toBe('scrypt')
    for (const value of malformed) {
      expect(parseStoredPassword(value)).toEqual({ kind: 'malformed' })
      expect(verifyPassword('anything', parseStoredPassword(value))).toBe(false)
    }
    // The word on its own, without the separator, is an ordinary password.
    expect(parseStoredPassword('scrypt')).toEqual({ kind: 'plaintext', password: 'scrypt' })
  })
})

describe('the password verifier', () => {
  // A comparison that counts its calls, so that the cache can be observed.
  // The hash for a name that does not exist is made cheaply, as the one of alice is.
  function counting(
    accounts: HumanAccount[],
    options: Parameters<typeof createPasswordVerifier>[1] = {},
  ) {
    let calls = 0
    const verifier = createPasswordVerifier(accounts, {
      makeDecoy: cheapDecoy,
      ...options,
      compare: (password, stored) => {
        calls += 1
        return verifyPassword(password, stored)
      },
    })
    return { verifier, calls: () => calls }
  }
  const cheapDecoy = () =>
    parseStoredPassword(hashPassword('a password of no account', { N: 1 << 10, r: 8, p: 1 }))
  const accounts: HumanAccount[] = [
    {
      name: 'alice',
      password: parseStoredPassword(hashPassword('alice-password', { N: 1 << 10, r: 8, p: 1 })),
    },
    { name: 'bob', password: { kind: 'plaintext', password: 'bob-password' } },
  ]

  test('accepts the right password of an account and nothing else', () => {
    const { verifier } = counting(accounts)
    expect(verifier('alice', 'alice-password')).toBe(true)
    expect(verifier('alice', 'alice-passwor')).toBe(false)
    expect(verifier('alice', 'alice-password ')).toBe(false)
    expect(verifier('alice', 'bob-password')).toBe(false)
    expect(verifier('bob', 'bob-password')).toBe(true)
    expect(verifier('ALICE', 'alice-password')).toBe(false)
    expect(verifier('', '')).toBe(false)
  })

  test('hashes a pair once and then trusts it until the cache expires', () => {
    let time = 0
    const { verifier, calls } = counting(accounts, { cacheTtlMs: 1000, now: () => time })
    verifier('alice', 'alice-password')
    verifier('alice', 'alice-password')
    expect(calls()).toBe(1)
    time = 999
    verifier('alice', 'alice-password')
    expect(calls()).toBe(1)
    time = 1001
    verifier('alice', 'alice-password')
    expect(calls()).toBe(2)
  })

  test('never caches a failure', () => {
    const { verifier, calls } = counting(accounts)
    expect(verifier('alice', 'wrong')).toBe(false)
    expect(verifier('alice', 'wrong')).toBe(false)
    expect(calls()).toBe(2)
  })

  test('gives an unknown name the work of a wrong password', () => {
    const { verifier, calls } = counting(accounts)
    verifier('nobody', 'alice-password')
    verifier('nobody', 'alice-password')
    expect(calls()).toBe(2)
  })

  test('makes the work of an unknown name before any request, so that the first costs no more than the next', () => {
    // A hash is slow on purpose. One made on the first request for a name that does not exist would make that request take twice the time of a wrong password, and say so once in each process.
    let made = 0
    const { verifier, calls } = counting(accounts, {
      makeDecoy: () => {
        made += 1
        return cheapDecoy()
      },
    })
    expect(made).toBe(1)
    expect(verifier('nobody', 'whatever')).toBe(false)
    expect(made).toBe(1)
    expect(calls()).toBe(1)
  })

  test('forgets the oldest pairs when the cache is full', () => {
    let time = 0
    const { verifier, calls } = counting(accounts, {
      cacheTtlMs: 1000,
      maxEntries: 1,
      now: () => time,
    })
    verifier('alice', 'alice-password')
    verifier('bob', 'bob-password')
    time = 1
    verifier('alice', 'alice-password')
    expect(calls()).toBe(3)
  })

  test('an account whose stored password is malformed is never accepted', () => {
    const { verifier } = counting([{ name: 'carol', password: { kind: 'malformed' } }])
    expect(verifier('carol', 'anything')).toBe(false)
  })
})

describe('service tokens', () => {
  test('have a recognisable prefix and 32 random bytes', () => {
    const token = generateToken()
    expect(token.startsWith('bp_')).toBe(true)
    expect(hasTokenShape(token)).toBe(true)
    expect(hasTokenShape('bp_')).toBe(false)
    expect(hasTokenShape(`${token}x`)).toBe(false)
    expect(hasTokenShape(token.slice(0, -1))).toBe(false)
    expect(hasTokenShape(token.replace('bp_', 'sk_'))).toBe(false)
    expect(hasTokenShape('')).toBe(false)
  })

  test('are different every time', () => {
    const tokens = new Set(Array.from({ length: 1000 }, generateToken))
    expect(tokens.size).toBe(1000)
  })

  test('hash to 64 hex characters, the same every time', () => {
    const token = generateToken()
    expect(tokenHash(token)).toMatch(/^[0-9a-f]{64}$/)
    expect(tokenHash(token)).toBe(tokenHash(token))
    expect(tokenHash(token)).not.toBe(tokenHash(generateToken()))
  })
})

describe('the problems of authentication', () => {
  test('an unauthorized problem challenges with Bearer and never with Basic', () => {
    const response = problemResponse(problems.unauthorized('The credentials are not recognised.'))
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="blueprint"')
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
  })

  test('a forbidden problem names the scope that is needed, and those the caller has', () => {
    const withScopes = problems.forbidden('admin', ['docs:read'])
    const without = problems.forbidden('admin', [])
    expect(withScopes.status).toBe(403)
    expect(withScopes.type).toBe(problemTypes.forbidden)
    expect(withScopes.detail).toContain('"admin"')
    expect(withScopes.detail).toContain('docs:read')
    expect(without.detail).not.toContain('The caller has')
  })

  test('a conflict and an unsupported media type have their status and type', () => {
    expect(problems.conflict('A client named "ci" already exists.')).toMatchObject({
      status: 409,
      type: problemTypes.conflict,
    })
    expect(problems.unsupportedMediaType()).toMatchObject({
      status: 415,
      type: problemTypes.unsupportedMediaType,
    })
  })
})
