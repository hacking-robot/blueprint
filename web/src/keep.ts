/**
 * What the portal keeps in the browser between two visits (ui.md, sections 5
 * and 6.1): the collections a person pinned, and the state of the side
 * navigation. Kept in the local storage of the browser, as JSON.
 *
 * The credentials are kept apart, in the session storage (`credentials.ts`),
 * and nothing here is a secret.
 */

/** Keeps values by name, as JSON. */
export interface Keeper {
  read<T>(name: string, fallback: T): T
  write<T>(name: string, value: T): void
}

/**
 * A keeper over a storage of the browser. A browser may keep nothing: Safari
 * in private browsing refuses to write, and a setting can turn the storage
 * off. The value is then kept in the memory of the page alone, which lasts as
 * long as the page does.
 */
export function createKeeper(storage: Storage | undefined): Keeper {
  const inMemory = new Map<string, string>()
  return {
    read<T>(name: string, fallback: T): T {
      const text = inMemory.get(name) ?? readOf(storage, name)
      if (text === undefined) return fallback
      try {
        return JSON.parse(text) as T
      } catch {
        // Written by another version, or put there by hand: not kept any longer.
        return fallback
      }
    },
    write<T>(name: string, value: T): void {
      const text = JSON.stringify(value)
      inMemory.set(name, text)
      if (storage === undefined) return
      try {
        storage.setItem(name, text)
      } catch {
        // The storage keeps nothing: the memory of the page does.
      }
    },
  }
}

function readOf(storage: Storage | undefined, name: string): string | undefined {
  if (storage === undefined) return undefined
  try {
    return storage.getItem(name) ?? undefined
  } catch {
    return undefined
  }
}

/** The local storage of the browser, or nothing when the browser gives none. */
function localStorage(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

const keeper = createKeeper(localStorage())

/** A value kept in the browser under a name, or what is given when nothing is kept. */
export function kept<T>(name: string, fallback: T): T {
  return keeper.read(name, fallback)
}

/** Keeps a value in the browser under a name. */
export function keep<T>(name: string, value: T): void {
  keeper.write(name, value)
}

/** The names of what P4 keeps. */
export const KEPT = {
  /** The addresses of the collections a person pinned on Home (`applications/checkout`). */
  pins: 'blueprint.pins',
  /** The state of the side navigation: collapsed or not, and which groups are open. */
  navigation: 'blueprint.navigation',
} as const
