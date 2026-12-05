import { describe, expect, test } from 'bun:test'
import { type ConfigRead, readPortalConfig } from '../src/config'

const ORIGIN = 'https://blueprint.example'

/** Reads the configuration as a page of `ORIGIN` would, with a file that answers `with`. */
async function reading(withWhat: () => Response | Promise<Response>): Promise<ConfigRead> {
  return await readPortalConfig({
    origin: ORIGIN,
    fetch: async () => await withWhat(),
  })
}

const config = (apiBaseUrl: string) => Response.json({ apiBaseUrl })

describe('the configuration of the portal', () => {
  test('is read from config.json beside the files, from the origin of the page', async () => {
    let asked: string | undefined
    let cache: string | undefined
    const read = await readPortalConfig({
      origin: ORIGIN,
      fetch: async (input, init) => {
        asked = String(input)
        cache = init?.cache
        return config('https://api.example')
      },
    })
    expect(asked).toBe('/config.json')
    // Never from a cache: the address of the backend is not in a build.
    expect(cache).toBe('no-store')
    expect(read).toEqual({
      ok: true,
      config: { apiBaseUrl: 'https://api.example', apiOrigin: 'https://api.example' },
    })
  })

  test('names the origin of the portal when the address is empty: the portal calls what serves it', async () => {
    expect(await reading(() => config(''))).toEqual({
      ok: true,
      config: { apiBaseUrl: '', apiOrigin: ORIGIN },
    })
  })

  test('joins the path of a call to the address as a URL does: a trailing slash, a path, a query or a fragment are left out', async () => {
    // Written one after the other, a trailing slash made `//v1/whoami`, which the API answers with the entry page.
    for (const apiBaseUrl of [
      'https://api.example/',
      'https://api.example/blueprint',
      'https://api.example/?a=1#here',
    ]) {
      const read = await reading(() => config(apiBaseUrl))
      expect(read, apiBaseUrl).toEqual({
        ok: true,
        config: { apiBaseUrl, apiOrigin: 'https://api.example' },
      })
    }
  })

  test('keeps a port, and another scheme', async () => {
    expect(await reading(() => config('http://localhost:3000/'))).toEqual({
      ok: true,
      config: { apiBaseUrl: 'http://localhost:3000/', apiOrigin: 'http://localhost:3000' },
    })
  })

  test('says the file is missing, with the address it looked at, when there is none', async () => {
    expect(
      await reading(() => new Response('Not Found', { status: 404, statusText: 'Not Found' })),
    ).toEqual({
      ok: false,
      problem: 'missing',
      lookedAt: `${ORIGIN}/config.json`,
      said: 'the file answered 404 Not Found',
    })
  })

  test('says the file could not be reached when it answers another error', async () => {
    expect(await reading(() => new Response(null, { status: 503 }))).toEqual({
      ok: false,
      problem: 'unreachable',
      lookedAt: `${ORIGIN}/config.json`,
      said: 'the file answered 503',
    })
  })

  test('says what went wrong when the file cannot be asked for', async () => {
    expect(
      await reading(() => {
        throw new TypeError('Failed to fetch')
      }),
    ).toEqual({
      ok: false,
      problem: 'unreachable',
      lookedAt: `${ORIGIN}/config.json`,
      said: 'Failed to fetch',
    })
  })

  test('says the file is not JSON', async () => {
    expect(await reading(() => new Response('<html>the entry page</html>'))).toMatchObject({
      ok: false,
      problem: 'invalid',
      lookedAt: `${ORIGIN}/config.json`,
    })
  })

  test('says what the file is missing, or what it has that cannot be read', async () => {
    for (const [value, said] of [
      [{}, 'the file has no "apiBaseUrl"'],
      [{ apiBaseUrl: 3000 }, 'the file has no "apiBaseUrl"'],
      [['https://api.example'], 'the file has no "apiBaseUrl"'],
      ['https://api.example', 'the file has no "apiBaseUrl"'],
      [{ apiBaseUrl: 'api:3000' }, /is not an address the browser can read: "api:3000"/],
      [{ apiBaseUrl: '   ' }, /is not an address the browser can read/],
    ] as const) {
      const read = await reading(() => Response.json(value))
      expect(read.ok, JSON.stringify(value)).toBe(false)
      if (read.ok) continue
      expect(read.problem).toBe('invalid')
      if (typeof said === 'string') expect(read.said).toBe(said)
      else expect(read.said).toMatch(said)
    }
  })
})
