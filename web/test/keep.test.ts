import { describe, expect, test } from 'bun:test'
import { createKeeper, KEPT, keep } from '../src/keep'
import { keepPins, pinsKept } from '../src/pins'

/** A storage of the browser as a test makes it: a map, which may be told to refuse. */
function aStorage() {
  const map = new Map<string, string>()
  const refusing = { read: false, write: false }
  const storage: Storage = {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (name: string) => {
      if (refusing.read) throw new Error('SecurityError')
      return map.get(name) ?? null
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (name: string) => {
      map.delete(name)
    },
    setItem: (name: string, value: string) => {
      if (refusing.write) throw new Error('QuotaExceededError')
      map.set(name, value)
    },
  }
  return { storage, map, refusing }
}

describe('what the portal keeps in the browser', () => {
  test('a value is kept as JSON and read back as it was kept', () => {
    const { storage, map } = aStorage()
    const keeper = createKeeper(storage)
    keeper.write('collapsed', true)
    keeper.write('open', { initiative: true, application: false, infrastructure: false })
    expect(keeper.read('collapsed', false)).toBe(true)
    expect(keeper.read('open', {})).toEqual({
      initiative: true,
      application: false,
      infrastructure: false,
    })
    expect(map.get('collapsed')).toBe('true')
  })
  test('what was kept by another version, or put there by hand, is not kept any longer', () => {
    const { storage, map } = aStorage()
    map.set('pins', '{not json')
    const keeper = createKeeper(storage)
    expect(keeper.read('pins', ['none'])).toEqual(['none'])
    expect(keeper.read('never-written', 'fallback')).toBe('fallback')
  })
  test('a browser that gives no storage keeps in the memory of the page alone', () => {
    const keeper = createKeeper(undefined)
    keeper.write('pins', ['applications/checkout'])
    expect(keeper.read<string[]>('pins', [])).toEqual(['applications/checkout'])
  })
  test('a storage that refuses to write keeps the value in the memory of the page', () => {
    const { storage, map, refusing } = aStorage()
    refusing.write = true
    const keeper = createKeeper(storage)
    keeper.write('pins', ['applications/checkout'])
    expect(map.size).toBe(0)
    expect(keeper.read<string[]>('pins', [])).toEqual(['applications/checkout'])
  })
  test('a storage that refuses to be read gives the fallback, and what the page wrote itself', () => {
    const { storage, refusing } = aStorage()
    const keeper = createKeeper(storage)
    keeper.write('pins', ['applications/checkout'])
    refusing.read = true
    expect(keeper.read<string[]>('pins', [])).toEqual(['applications/checkout'])
    expect(keeper.read('other', 'fallback')).toBe('fallback')
  })
  test('the keeper of the portal keeps a value from one call to the next', () => {
    keepPins(['applications/checkout', 'initiatives/psd2'])
    expect(pinsKept()).toEqual(['applications/checkout', 'initiatives/psd2'])
    expect(KEPT.pins).toBe('blueprint.pins')
  })
})

describe('a browser that turns its storage off', () => {
  test('the portal keeps what it can in the memory of the page, and starts', async () => {
    const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    // What Safari does in private browsing, or a browser whose storage is turned off by a setting: the getter throws.
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError')
      },
    })
    try {
      // Another loading of the module: its keeper is made as it is read. Bun reads a query string as another module;
      // TypeScript is not told of the file behind it.
      const another = '../src/keep?without-a-storage'
      const { keep, kept } = (await import(another)) as typeof import('../src/keep')
      expect(kept<string[]>('pins', [])).toEqual([])
      expect(() => keep('pins', ['applications/checkout'])).not.toThrow()
      expect(kept<string[]>('pins', [])).toEqual(['applications/checkout'])
    } finally {
      if (was === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
      else Object.defineProperty(globalThis, 'localStorage', was)
    }
  })
})

describe('the collections a person pinned', () => {
  test('what the browser kept in another shape is kept no longer', () => {
    keep('blueprint.pins', 'applications/checkout')
    expect(pinsKept()).toEqual([])
    keep('blueprint.pins', ['applications/checkout', 7, null, 'initiatives/psd2'])
    expect(pinsKept()).toEqual(['applications/checkout', 'initiatives/psd2'])
  })
  test('each address once', () => {
    expect(keepPins(['a/b', 'a/b', 'c/d'])).toEqual(['a/b', 'c/d'])
    expect(pinsKept()).toEqual(['a/b', 'c/d'])
    expect(keepPins([])).toEqual([])
  })
})
