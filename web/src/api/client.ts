/**
 * The one client of the API in the portal (ui.md, section 13.3). Every call
 * goes through it: it sends the credentials of the person signed in, it turns
 * a problem details document into an error that carries it, and it keeps the
 * request id of every answer.
 *
 * Its calls are typed by the document of the API: `schema.d.ts` is written
 * from the snapshot the service is held to (`bun run types` here), and a test
 * holds the file to that snapshot.
 */
import createClient from 'openapi-fetch'
import type { PortalFetch } from '../fetch'
import { ApiProtocolError, ApiRedirectedError, ApiUnreachableError, refusalOf } from './problems'
import type { components, paths } from './schema'

/** Who the API takes the caller for: a human account or a service client, with its scopes. */
export type Principal = components['schemas']['Principal']

/** The scopes the API knows, as its document lists them. A test holds them to the API's own list. */
export const SCOPES = [
  'docs:read',
  'docs:write',
  'docs:delete',
  'assets:write',
  'search',
  'collections:admin',
  'admin',
] as const satisfies readonly Principal['scopes'][number][]

export interface ApiClientOptions {
  /** The origin the calls go to (`apiOrigin` of the configuration). */
  readonly apiOrigin: string
  /** The credentials of the person signed in, read at each call. Nothing when nobody is. */
  readonly authorization: () => string | undefined
  /** `fetch` of the browser. A test gives its own. */
  readonly fetch?: PortalFetch
}

export interface WhoamiOptions {
  /** Credentials to check before they are kept, as the sign-in page does. The signed-in ones when left out. */
  readonly authorization?: string
}

/** What a document is to the API when a write names its revision. */
export interface Revisioned {
  readonly id: string
  readonly revision: number
}

/** The `If-Match` header of a write to a document at a revision: the `ETag` the API gives that revision (FR-X3). */
export function ifMatch(document: Revisioned): string {
  return `"${document.id}-r${document.revision}"`
}

/**
 * Checks that what the API answered is the principal its document describes.
 * The types come from the document; this holds the answer to it at run time,
 * since what a server sends is not what a file says. `status` is the one the
 * answer came with, for the error that names it.
 */
export function principalOf(value: unknown, status = 200): Principal {
  if (typeof value !== 'object' || value === null) {
    throw new ApiProtocolError(status, 'the answer is not a principal')
  }
  const { kind, name, scopes } = value as Record<string, unknown>
  if ((kind !== 'human' && kind !== 'service') || typeof name !== 'string') {
    throw new ApiProtocolError(status, 'the answer has no kind and name of a principal')
  }
  if (
    !Array.isArray(scopes) ||
    scopes.some(
      (scope) => typeof scope !== 'string' || !(SCOPES as readonly string[]).includes(scope),
    )
  ) {
    throw new ApiProtocolError(status, 'the answer has no scopes of a principal')
  }
  return { kind, name, scopes: scopes as Principal['scopes'] }
}

/**
 * The document of an answer that is not a refusal, or the error when the
 * answer is not JSON. A host that answers every path with its entry page
 * answers a call too, and the API did not write it. `status` is the one the
 * answer came with.
 */
function documentOf(body: string | undefined, status: number): unknown {
  // An answer with no body is given as nothing (openapi-fetch 0.17.0): not a document, and no fault of the reading.
  if (body === undefined || body === '') return undefined
  try {
    return JSON.parse(body)
  } catch {
    throw new ApiProtocolError(status, 'the answer is not JSON')
  }
}

export interface ApiClient {
  /** `GET /v1/whoami`: who the API takes the caller for. Any valid credentials are accepted. */
  whoami(options?: WhoamiOptions): Promise<Principal>
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const { apiOrigin } = options
  // The origin alone: the client joins the path of a call to what it is given by writing one
  // after the other, and an address with a path would make a path the API does not have.
  const client = createClient<paths>({
    baseUrl: apiOrigin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    // A redirection is not followed: the API gives none to a call, and the credentials are for it alone.
    redirect: 'manual',
  })

  /** The credentials of a call: those it is given, or those of the person signed in. */
  const authorizationOf = (given: string | undefined): string | undefined =>
    given ?? options.authorization()

  /**
   * Throws the refusal of the API, with what its answer says. The client reads the body of every
   * refusal but one that declares no length, or answers a `HEAD`: it gives that one as nothing, and
   * a refusal of the status alone is made of it.
   */
  const refused = (response: Response, body: unknown): never => {
    throw refusalOf(response, body, response.headers.get('retry-after') ?? undefined)
  }

  /** Sends a call, and names the API when it does not answer. */
  const send = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (error) {
      throw new ApiUnreachableError(apiOrigin, { cause: error })
    }
  }

  return {
    async whoami(given = {}) {
      const authorization = authorizationOf(given.authorization)
      const { data, error, response } = await send(() =>
        client.GET('/v1/whoami', {
          headers: authorization === undefined ? {} : { Authorization: authorization },
          // The body comes as text, and is read as JSON outside the call. Read as JSON by the client, it failed
          // inside the call when it was not JSON, where `send` cannot tell it from a call that did not complete,
          // and a host that answered with its entry page was named as an API that did not answer.
          parseAs: 'text',
        }),
      )
      // A redirection is not followed (above), and the browser then answers with nothing to read: an opaque answer
      // of no status, no header and no body. It is not a refusal of the API, which it was made into until the third
      // review: "The API refused the request", with the status 0 and no request id.
      if (response.type === 'opaqueredirect') throw new ApiRedirectedError(apiOrigin)
      if (!response.ok) return refused(response, error)
      return principalOf(documentOf(data, response.status), response.status)
    },
  }
}
