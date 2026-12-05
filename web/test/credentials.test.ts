import { describe, expect, test } from 'bun:test'
import {
  basicCredentials,
  clearCredentials,
  createCredentialStore,
  hasCredentials,
  keepCredentials,
  readCredentials,
} from '../src/credentials'

/** A storage of the browser, in memory: what it keeps, and what it refuses. */
class MemoryStorage implements Storage {
  readonly items = new Map<string, string>()
  refuses = false

  get length(): number {
    return this.items.size
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null
  }
  getItem(key: string): string | null {
    if (this.refuses) throw new DOMException('The storage is disabled.', 'SecurityError')
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    if (this.refuses) throw new DOMException('The storage is disabled.', 'SecurityError')
    this.items.set(key, value)
  }
  removeItem(key: string): void {
    if (this.refuses) throw new DOMException('The storage is disabled.', 'SecurityError')
    this.items.delete(key)
  }
  clear(): void {
    this.items.clear()
  }
}

/** What the API reads in the header (src/routes/auth.ts): base64, then UTF-8, split at the first colon. */
function asTheApiReads(authorization: string): { name: string; password: string } {
  const decoded = Buffer.from(authorization.slice('Basic '.length), 'base64').toString('utf8')
  const separator = decoded.indexOf(':')
  return { name: decoded.slice(0, separator), password: decoded.slice(separator + 1) }
}

describe('the credentials of an account', () => {
  test('are Basic, and name:password in base64', () => {
    expect(basicCredentials('alice', 'wonderland')).toBe('Basic YWxpY2U6d29uZGVybGFuZA==')
    expect(basicCredentials('zoë', 'mémoire€')).toBe('Basic em/Dqzptw6ltb2lyZeKCrA==')
  })

  test('are read back by the API as they were typed, a password with a colon whole', () => {
    expect(asTheApiReads(basicCredentials('zoë', 'mémoire€'))).toEqual({
      name: 'zoë',
      password: 'mémoire€',
    })
    expect(asTheApiReads(basicCredentials('a', 'b:c'))).toEqual({ name: 'a', password: 'b:c' })
    expect(asTheApiReads(basicCredentials('a', ''))).toEqual({ name: 'a', password: '' })
  })

  test('are not made for an empty name, or one with a colon: the API would read another name', () => {
    expect(() => basicCredentials('', 'x')).toThrow(RangeError)
    expect(() => basicCredentials('a:b', 'x')).toThrow(RangeError)
  })
})

describe('the store of the credentials', () => {
  test('keeps what it is given, and gives it until it is cleared', () => {
    const store = createCredentialStore(new MemoryStorage())
    expect(store.read()).toBeUndefined()
    const alice = { authorization: 'Basic YWxpY2U6d29uZGVybGFuZA==' }
    store.keep(alice)
    expect(store.read()).toEqual(alice)
    store.clear()
    expect(store.read()).toBeUndefined()
  })

  test('keeps them in the storage, where the page that is loaded again finds them', () => {
    const storage = new MemoryStorage()
    createCredentialStore(storage).keep({ authorization: 'Basic YWxpY2U6eA==' })
    // The store of the next page, over the same storage.
    expect(createCredentialStore(storage).read()).toEqual({ authorization: 'Basic YWxpY2U6eA==' })
    expect([...storage.items.keys()]).toEqual(['blueprint.credentials'])
  })

  test('clears what the storage holds, and not only what it remembers', () => {
    const storage = new MemoryStorage()
    createCredentialStore(storage).keep({ authorization: 'Basic YWxpY2U6eA==' })
    createCredentialStore(storage).clear()
    expect(storage.items.size).toBe(0)
  })

  test('reads as nothing what is there but is not what it keeps', () => {
    const storage = new MemoryStorage()
    for (const text of [
      'not json',
      'null',
      '{"authorization":"Bearer a-token"}',
      '{"name":"alice"}',
      '42',
    ]) {
      storage.items.set('blueprint.credentials', text)
      expect(createCredentialStore(storage).read(), text).toBeUndefined()
    }
  })

  test('keeps them in the memory of the page alone when the browser gives no storage', () => {
    const store = createCredentialStore(undefined)
    store.keep({ authorization: 'Basic YWxpY2U6eA==' })
    expect(store.read()).toEqual({ authorization: 'Basic YWxpY2U6eA==' })
    store.clear()
    expect(store.read()).toBeUndefined()
  })

  test('keeps them in the memory of the page when the storage refuses to write', () => {
    // Safari in private browsing, and a browser whose storage is turned off.
    const storage = new MemoryStorage()
    storage.refuses = true
    const store = createCredentialStore(storage)
    expect(store.read()).toBeUndefined()
    store.keep({ authorization: 'Basic YWxpY2U6eA==' })
    expect(store.read()).toEqual({ authorization: 'Basic YWxpY2U6eA==' })
    expect(() => store.clear()).not.toThrow()
    expect(store.read()).toBeUndefined()
  })

  test('remembers nothing of a page before, once cleared, even when the storage refuses', () => {
    const storage = new MemoryStorage()
    const store = createCredentialStore(storage)
    store.keep({ authorization: 'Basic YWxpY2U6eA==' })
    storage.refuses = true
    store.clear()
    expect(store.read()).toBeUndefined()
  })
})

describe('the credentials of the tab', () => {
  // No session storage is registered for this file: they are kept in the memory of the page.
  test('are signed in with, read, and cleared', () => {
    clearCredentials()
    expect(hasCredentials()).toBe(false)
    keepCredentials({ authorization: 'Basic YWxpY2U6d29uZGVybGFuZA==' })
    expect(hasCredentials()).toBe(true)
    expect(readCredentials()).toEqual({ authorization: 'Basic YWxpY2U6d29uZGVybGFuZA==' })
    clearCredentials()
    expect(readCredentials()).toBeUndefined()
    expect(hasCredentials()).toBe(false)
  })

  test('are kept in the memory of the page when the browser refuses to give its storage', async () => {
    // The storage is read once, as the page starts. A browser that keeps a page out of its storage
    // throws on reading `sessionStorage` (a `SecurityError`): the page keeps them in its memory alone.
    const given = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('The storage is disabled for this page.', 'SecurityError')
      },
    })
    let ofThePage: typeof import('../src/credentials') | undefined
    try {
      // The module as another page loads it, with the storage as this browser gives it.
      ofThePage = (await import(
        `../src/credentials?storage-refused=${1}`
      )) as typeof import('../src/credentials')
    } finally {
      if (given === undefined) delete (globalThis as { sessionStorage?: unknown }).sessionStorage
      else Object.defineProperty(globalThis, 'sessionStorage', given)
    }
    if (ofThePage === undefined) throw new Error('the module of the credentials was not loaded')
    ofThePage.keepCredentials({ authorization: 'Basic eA==' })
    expect(ofThePage.readCredentials()).toEqual({ authorization: 'Basic eA==' })
    ofThePage.clearCredentials()
    expect(ofThePage.readCredentials()).toBeUndefined()
  })
})
