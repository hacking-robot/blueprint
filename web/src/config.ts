/**
 * Where the portal finds the API: `config.json`, beside the files of the
 * portal wherever they are served from (architecture.md, D-17). Whoever serves
 * the portal writes the file: the API from its setting `PORTAL_API_BASE_URL`,
 * or the deployment that uploads the files. A build carries no address.
 */

import type { PortalFetch } from './fetch'

/** The configuration of the portal, as `config.json` gives it. */
export interface PortalConfig {
  /** The address as the deployment wrote it. Empty when the portal calls the origin that serves it. */
  readonly apiBaseUrl: string
  /**
   * The origin the calls go to. The path of a call is joined to the address as
   * a URL does, so a trailing slash, a path, a query or a fragment in it are
   * left out, and an empty address means the origin of the portal.
   */
  readonly apiOrigin: string
}

/** What is wrong with the configuration, for the page that says so. */
export type ConfigProblem = 'missing' | 'unreachable' | 'invalid'

export type ConfigRead =
  | { readonly ok: true; readonly config: PortalConfig }
  | {
      readonly ok: false
      readonly problem: ConfigProblem
      /** The address the file was looked at, as it was asked for. */
      readonly lookedAt: string
      /** What was wrong, in a line: the status, or the reason the file could not be read. */
      readonly said: string
    }

export interface ReadConfigOptions {
  /** The path of the file beside the files of the portal. */
  readonly at?: string
  /** The origin serving the portal, for the address looked at and for an empty `apiBaseUrl`. */
  readonly origin?: string
  /** `fetch` of the browser. A test gives its own. */
  readonly fetch?: PortalFetch
}

/**
 * Reads the configuration. It is asked for again on every load of the portal
 * and never taken from a cache: the address of the backend is not baked into a
 * build, and one build serves every deployment.
 */
export async function readPortalConfig(options: ReadConfigOptions = {}): Promise<ConfigRead> {
  const at = options.at ?? '/config.json'
  const origin = options.origin ?? globalThis.location?.origin ?? ''
  const lookedAt = new URL(at, origin).href
  let response: Response
  try {
    response = await (options.fetch ?? fetch)(at, { cache: 'no-store' })
  } catch (error) {
    return {
      ok: false,
      problem: 'unreachable',
      lookedAt,
      said: error instanceof Error ? error.message : String(error),
    }
  }
  if (!response.ok) {
    return {
      ok: false,
      problem: response.status === 404 ? 'missing' : 'unreachable',
      lookedAt,
      said: `the file answered ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
    }
  }
  let value: unknown
  try {
    value = JSON.parse(await response.text())
  } catch (error) {
    return {
      ok: false,
      problem: 'invalid',
      lookedAt,
      said: `the file is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const apiBaseUrl =
    typeof value === 'object' && value !== null && 'apiBaseUrl' in value
      ? (value as { apiBaseUrl: unknown }).apiBaseUrl
      : undefined
  if (typeof apiBaseUrl !== 'string') {
    return { ok: false, problem: 'invalid', lookedAt, said: 'the file has no "apiBaseUrl"' }
  }
  try {
    const { origin: apiOrigin } = new URL('/v1/whoami', apiBaseUrl === '' ? origin : apiBaseUrl)
    return { ok: true, config: { apiBaseUrl, apiOrigin } }
  } catch {
    return {
      ok: false,
      problem: 'invalid',
      lookedAt,
      said: `"apiBaseUrl" is not an address the browser can read: ${JSON.stringify(apiBaseUrl)}`,
    }
  }
}
