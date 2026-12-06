/**
 * The one client of the API in the portal (ui.md, section 13.3). Every call
 * goes through it: it sends the credentials of the person signed in, it turns
 * a problem details document into an error that carries it, and it keeps the
 * request id of every answer.
 *
 * Its calls are typed by the document of the API: `schema.d.ts` is written
 * from the snapshot the service is held to (`bun run types` here), and a test
 * holds the file to that snapshot. A file of the API (an asset, the content of
 * a document) is asked for through it as well, since a plain `<img>` tag
 * cannot send the credentials (ui.md, section 7.7).
 */
import createClient from 'openapi-fetch'
import type { PortalFetch } from '../fetch'
import { ApiProtocolError, ApiRedirectedError, ApiUnreachableError, refusalOf } from './problems'
import type { components, operations, paths } from './schema'

/** Who the API takes the caller for: a human account or a service client, with its scopes. */
export type Principal = components['schemas']['Principal']

/** A document as a read of it shows it, with its effective header. */
export type Document = components['schemas']['Document']
export type ListedDocument = components['schemas']['ListedDocument']
export type DocumentList = components['schemas']['DocumentList']
export type Collection = components['schemas']['Collection']
export type FolderList = components['schemas']['FolderList']
export type DocumentLinks = components['schemas']['DocumentLinks']
export type AssetList = components['schemas']['AssetList']
export type Version = components['schemas']['Version']
export type ResolvedDocument = components['schemas']['ResolvedDocument']
export type Job = components['schemas']['Job']
export type JobList = components['schemas']['JobList']
/** The header of a document, as the API answers it: one shape per type, with the same fields first. */
export type Header = Document['header']

/** The parameters of the listing and of the folders, as the document of the API writes them. */
export type ListQuery = NonNullable<operations['getV1Documents']['parameters']['query']>
export type FolderQuery = NonNullable<operations['getV1DocumentsFolders']['parameters']['query']>

/**
 * A kind of a collection as an address writes it (ui.md, section 12: `/c/{kind}`): the API takes the segment
 * in the path of a collection, and the kind by its own name in the filter of the list.
 */
export type CollectionSegment = 'initiatives' | 'applications' | 'infrastructure'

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

/** The states of the index of a document, as the API names them (ui.md, section 4). */
export const INDEX_STATES = ['pending', 'indexing', 'indexed', 'failed'] as const
export type IndexState = Document['index_status']

/** The statuses, the stages and the types a header names, as the API's document lists them. */
export const STATUSES = [
  'draft',
  'in-review',
  'approved',
  'rejected',
  'withdrawn',
  'superseded',
  'deprecated',
] as const satisfies readonly Header['status'][]
export const STAGES = [
  'not-started',
  'in-progress',
  'implemented',
  'deferred',
  'abandoned',
] as const satisfies readonly NonNullable<Header['stage']>[]
export const TYPES = [
  'prd',
  'architecture',
  'adr',
  'rfc',
  'runbook',
  'guide',
] as const satisfies readonly Header['type'][]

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

/**
 * The problem details document in the body of a refusal of a file, which is
 * read as text: one that is not JSON is a refusal of the status alone.
 */
function problemIn(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

/** What is wrong with a value, in words that complete "the answer …". Nothing when it is what it should be. */
type Check = (value: unknown) => string | undefined

const isText: Check = (value) => (typeof value === 'string' ? undefined : 'is not text')
const isNumber: Check = (value) => (typeof value === 'number' ? undefined : 'is not a number')
const isList: Check = (value) => (Array.isArray(value) ? undefined : 'is not a list')
const isObject: Check = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? undefined
    : 'is not an object'
/** The check, unless the value is null, which the document allows where it says so. */
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null ? undefined : check(value)
const oneOf =
  (...values: readonly string[]): Check =>
  (value) =>
    typeof value === 'string' && values.includes(value)
      ? undefined
      : `is not one of ${values.join(', ')}`

/** An object where every field named passes its check. */
const objectWith =
  (fields: Readonly<Record<string, Check>>): Check =>
  (value) => {
    const wrong = isObject(value)
    if (wrong !== undefined) return wrong
    for (const [name, check] of Object.entries(fields)) {
      const said = check((value as Record<string, unknown>)[name])
      if (said !== undefined) return `has \`${name}\`, which ${said}`
    }
    return undefined
  }

/** A document, as every answer that holds one needs it: an id, a path, a revision and a header. */
const isDocument = objectWith({ id: isText, path: isText, revision: isNumber, header: isObject })

/**
 * The envelope of each answer, as the document of the API writes it: what the
 * screens read is checked to be there before they read it.
 */
const ANSWERS = {
  documents: objectWith({
    documents: isList,
    next_cursor: orNull(isText),
    count: orNull(isNumber),
  }),
  folders: objectWith({ path: isText, folders: isList }),
  collections: objectWith({ collections: isList }),
  collection: objectWith({ collection: isObject }),
  document: objectWith({ document: isDocument }),
  version: objectWith({ version: objectWith({ revision: isNumber, header: isObject }) }),
  links: objectWith({
    document_id: isText,
    current_revision: isNumber,
    index_status: oneOf(...INDEX_STATES),
    links: isList,
  }),
  assets: objectWith({ document_id: isText, assets: isList }),
  resolved: objectWith({ document: isDocument, resolved_by: isText }),
  jobs: objectWith({ jobs: isList, next_cursor: orNull(isText) }),
} as const satisfies Record<string, Check>

export interface ApiClient {
  /** `GET /v1/whoami`: who the API takes the caller for. Any valid credentials are accepted. */
  whoami(options?: WhoamiOptions): Promise<Principal>
  /** `GET /v1/documents`: one page of the documents that meet the filters, in the order asked for. */
  listDocuments(query: ListQuery): Promise<DocumentList>
  /** `GET /v1/documents/folders`: the folders directly under a collection or under one of its folders. */
  listFolders(query: FolderQuery): Promise<FolderList>
  /** `GET /v1/collections`: every collection, archived ones included, or those of a kind alone. */
  collections(query?: {
    readonly kind?: 'initiatives' | 'applications' | 'infrastructure'
  }): Promise<Collection[]>
  /** `GET /v1/collections/{kind}/{slug}`: one collection, archived or not. */
  collection(kind: CollectionSegment, slug: string): Promise<Collection>
  /** `GET /v1/documents/{id}`: the metadata of a document and its effective header. */
  document(id: string): Promise<Document>
  /** `GET /v1/documents/{id}/content`: the file of the current revision, its links resolved or as stored. */
  content(id: string, query?: { readonly links?: 'original' | 'resolved' }): Promise<string>
  /** `GET /v1/documents/{id}/versions/{n}`: one version of a document, with the header it had there. */
  version(id: string, revision: number): Promise<Version>
  /** `GET /v1/documents/{id}/versions/{n}/content`: the file of one version, as it is stored. */
  versionContent(id: string, revision: number): Promise<string>
  /** `GET /v1/documents/{id}/links`: the links of the current revision, and whether they resolve. */
  links(id: string): Promise<DocumentLinks>
  /** `GET /v1/documents/{id}/assets`: the files attached to a document that are not deleted. */
  assets(id: string): Promise<AssetList>
  /** `GET /v1/resolve?reference=`: the document an id, a path or a former path names. */
  resolve(reference: string): Promise<ResolvedDocument>
  /** `GET /v1/jobs`: one page of jobs, by state and by document. */
  jobs(query?: {
    readonly status?: Job['status']
    readonly document_id?: string
    readonly limit?: number
  }): Promise<JobList>
  /**
   * A file the API serves, asked for with the credentials: an asset, whose
   * address starts with `/v1/documents/…/assets/…`. `path` is joined to the
   * origin of the API, wherever the link that named it pointed: the service
   * rewrites links to its public address (ui.md, section 7.8), which is not
   * always the one the portal calls, and the credentials are for the API alone.
   * A refusal is thrown as any other; what is returned is the answer, to read
   * as the caller needs.
   */
  file(path: string, options?: { readonly signal?: AbortSignal }): Promise<Response>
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
  /** The `fetch` of a file of the API: the one given, or that of the browser. */
  const fetcher: PortalFetch = options.fetch ?? ((input, init) => fetch(input, init))

  /** The credentials of a call: those it is given, or those of the person signed in. */
  const authorizationOf = (given: string | undefined): string | undefined =>
    given ?? options.authorization()

  /** The headers of a call that carries the credentials of the person signed in. None when nobody is. */
  const headers = (): Record<string, string> => {
    const authorization = options.authorization()
    return authorization === undefined ? {} : { Authorization: authorization }
  }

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

  /**
   * Sends a call and gives its answer. The body comes as text and is read as
   * JSON outside the call, as `whoami` reads it: read as JSON by the client,
   * one that is not JSON failed inside the call, where `send` could not tell
   * it from a call that did not complete. A document is then held to the
   * document of the API at run time, for what a server sends is not what a
   * file says: a page that would read a field that is not there is told so,
   * with the status. The file of a document is text, and is given as it came.
   */
  const ask = async <T>(
    call: () => Promise<{
      readonly data?: unknown
      readonly error?: unknown
      readonly response: Response
    }>,
    check: Check,
    reads: 'document' | 'text' = 'document',
  ): Promise<T> => {
    const { data, error, response } = await send(call)
    if (response.type === 'opaqueredirect') throw new ApiRedirectedError(apiOrigin)
    if (!response.ok) return refused(response, error)
    // A text is read as it came: what a file of the API answers is not checked against a document.
    if (reads === 'text') return data as T
    const value = documentOf(data as string | undefined, response.status)
    const wrong = check(value)
    if (wrong !== undefined) throw new ApiProtocolError(response.status, `the answer ${wrong}`)
    return value as T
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
    listDocuments(query) {
      return ask<DocumentList>(
        () =>
          client.GET('/v1/documents', { headers: headers(), params: { query }, parseAs: 'text' }),
        ANSWERS.documents,
      )
    },
    listFolders(query) {
      return ask<FolderList>(
        () =>
          client.GET('/v1/documents/folders', {
            headers: headers(),
            params: { query },
            parseAs: 'text',
          }),
        ANSWERS.folders,
      )
    },
    collections(query = {}) {
      return ask<components['schemas']['CollectionList']>(
        () =>
          client.GET('/v1/collections', { headers: headers(), params: { query }, parseAs: 'text' }),
        ANSWERS.collections,
      ).then((answer) => answer.collections)
    },
    collection(kind, slug) {
      return ask<components['schemas']['SingleCollection']>(
        () =>
          client.GET('/v1/collections/{kind}/{slug}', {
            headers: headers(),
            params: { path: { kind, slug } },
            parseAs: 'text',
          }),
        ANSWERS.collection,
      ).then((answer) => answer.collection)
    },
    document(id) {
      return ask<components['schemas']['SingleDocument']>(
        () =>
          client.GET('/v1/documents/{id}', {
            headers: headers(),
            params: { path: { id } },
            parseAs: 'text',
          }),
        ANSWERS.document,
      ).then((answer) => answer.document)
    },
    content(id, query = {}) {
      return ask<string>(
        () =>
          client.GET('/v1/documents/{id}/content', {
            headers: headers(),
            params: { path: { id }, query },
            parseAs: 'text',
          }),
        isText,
        'text',
      )
    },
    version(id, revision) {
      return ask<components['schemas']['SingleVersion']>(
        () =>
          client.GET('/v1/documents/{id}/versions/{n}', {
            headers: headers(),
            params: { path: { id, n: revision } },
            parseAs: 'text',
          }),
        ANSWERS.version,
      ).then((answer) => answer.version)
    },
    versionContent(id, revision) {
      return ask<string>(
        () =>
          client.GET('/v1/documents/{id}/versions/{n}/content', {
            headers: headers(),
            params: { path: { id, n: revision } },
            parseAs: 'text',
          }),
        isText,
        'text',
      )
    },
    links(id) {
      return ask<DocumentLinks>(
        () =>
          client.GET('/v1/documents/{id}/links', {
            headers: headers(),
            params: { path: { id } },
            parseAs: 'text',
          }),
        ANSWERS.links,
      )
    },
    assets(id) {
      return ask<AssetList>(
        () =>
          client.GET('/v1/documents/{id}/assets', {
            headers: headers(),
            params: { path: { id } },
            parseAs: 'text',
          }),
        ANSWERS.assets,
      )
    },
    resolve(reference) {
      return ask<ResolvedDocument>(
        () =>
          client.GET('/v1/resolve', {
            headers: headers(),
            params: { query: { reference } },
            parseAs: 'text',
          }),
        ANSWERS.resolved,
      )
    },
    jobs(query = {}) {
      // In one order, whoever calls: the address of a page is the same from one call to the next.
      const { status, document_id, limit } = query
      const asked = {
        ...(status === undefined ? {} : { status }),
        ...(document_id === undefined ? {} : { document_id }),
        ...(limit === undefined ? {} : { limit }),
      }
      return ask<JobList>(
        () =>
          client.GET('/v1/jobs', { headers: headers(), params: { query: asked }, parseAs: 'text' }),
        ANSWERS.jobs,
      )
    },
    async file(path, given = {}) {
      // The path alone is taken, and asked of the origin of the API: the credentials never go elsewhere, wherever
      // the link that named the file pointed.
      const where = new URL(path, apiOrigin)
      if (!where.pathname.startsWith('/v1/')) throw new RangeError(`not a path of the API: ${path}`)
      const url = new URL(where.pathname + where.search, apiOrigin)
      let response: Response
      try {
        response = await fetcher(url, {
          headers: headers(),
          redirect: 'manual',
          ...(given.signal === undefined ? {} : { signal: given.signal }),
        })
      } catch (error) {
        // A caller that went away is not an API that did not answer.
        if (given.signal?.aborted) throw error
        throw new ApiUnreachableError(apiOrigin, { cause: error })
      }
      if (response.type === 'opaqueredirect') throw new ApiRedirectedError(apiOrigin)
      if (!response.ok) return refused(response, problemIn(await response.text()))
      return response
    },
  }
}
