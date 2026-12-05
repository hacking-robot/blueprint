/**
 * The credentials of a person, kept by the browser for the lifetime of the tab
 * (ui.md, section 7.7).
 *
 * The portal sends them itself with every call to the API. They are the
 * credentials of an account as the API reads them (src/routes/auth.ts): the
 * scheme `Basic`, and `name:password` in base64 of UTF-8 (RFC 7617). They are
 * kept in the session storage of the tab, which the browser empties when the
 * tab closes; signing out clears them as well.
 *
 * They are only as safe as the pages of the portal, which is why the API sends
 * them with a content security policy (architecture.md, section 10).
 */

/** A name and a password as the `Authorization` header carries them. */
export function basicCredentials(name: string, password: string): string {
  // The API splits what it decodes at the first colon, so a name has none.
  if (name === '' || name.includes(':')) {
    throw new RangeError('the name of an account is not empty and has no colon')
  }
  const bytes = new TextEncoder().encode(`${name}:${password}`)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return `Basic ${btoa(binary)}`
}

/** The credentials the portal sends with a call: the value of the `Authorization` header. */
export interface Credentials {
  readonly authorization: string
}

/** Where the credentials are in the session storage. */
const KEY = 'blueprint.credentials'

/**
 * Reads what is kept, when it is what this version keeps. Anything else in
 * that place, from an older version or put there by hand, is kept no longer.
 */
function parse(text: string | null): Credentials | undefined {
  if (text === null) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null) return undefined
    const { authorization } = value as Record<string, unknown>
    return typeof authorization === 'string' && authorization.startsWith('Basic ')
      ? { authorization }
      : undefined
  } catch {
    return undefined
  }
}

/** Keeps the credentials in a storage, and in the memory of the page when the storage keeps none. */
export interface CredentialStore {
  /** The credentials of the person signed in, in this tab. */
  read(): Credentials | undefined
  keep(credentials: Credentials): void
  clear(): void
}

/**
 * A store over a storage of the browser. A browser may keep nothing: Safari in
 * private browsing refuses to write, and a setting can turn the storage off.
 * The credentials are then kept in the memory of the page alone: they last as
 * long as the page does, which is the lifetime of the tab unless the page is
 * loaded again.
 */
export function createCredentialStore(storage: Storage | undefined): CredentialStore {
  let inMemory: Credentials | undefined
  const read = (): Credentials | undefined => {
    if (storage === undefined) return inMemory
    try {
      return parse(storage.getItem(KEY)) ?? inMemory
    } catch {
      return inMemory
    }
  }
  return {
    read,
    keep(credentials) {
      inMemory = credentials
      if (storage === undefined) return
      try {
        storage.setItem(KEY, JSON.stringify(credentials))
      } catch {
        // The storage keeps nothing: the memory of the page does.
      }
    },
    clear() {
      inMemory = undefined
      if (storage === undefined) return
      try {
        storage.removeItem(KEY)
      } catch {
        // Nothing was kept there.
      }
    },
  }
}

/** The session storage of the tab, or nothing when the browser gives none. */
function sessionStorage(): Storage | undefined {
  try {
    return globalThis.sessionStorage
  } catch {
    return undefined
  }
}

const store = createCredentialStore(sessionStorage())

/** The credentials signed in with, in this tab. */
export function readCredentials(): Credentials | undefined {
  return store.read()
}

export function keepCredentials(credentials: Credentials): void {
  store.keep(credentials)
}

/** Signing out, and what the loader of the root route does when the API no longer knows them. */
export function clearCredentials(): void {
  store.clear()
}

export function hasCredentials(): boolean {
  return store.read() !== undefined
}
