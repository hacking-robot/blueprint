import { existsSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { BunFile } from 'bun'
import type { MiddlewareHandler } from 'hono'
import { ConfigError } from '../config'
import type { AppEnv } from '../domain/http'
import { isApiPath, PORTAL_CONFIG_PATH } from './paths'
import { contentSecurityPolicy } from './policy'

/** The portal's files as a process serves them (D-17). */
export interface PortalFiles {
  /** The directory of the portal as built, absolute. Its entry page is `index.html`. */
  readonly directory: string
  /** `PORTAL_API_BASE_URL` as configured: empty when the portal calls the origin that serves it. */
  readonly apiBaseUrl: string
  /** The content security policy every answer for the portal carries (ui.md, 7.7). */
  readonly contentSecurityPolicy: string
}

/**
 * Where the portal's files are: `web/dist`, beside the sources of the API.
 * The image builds them there (D-16), and a build of the portal on the host
 * leaves them there too.
 */
export const PORTAL_DIRECTORY = resolve(import.meta.dir, '..', '..', 'web', 'dist')

/**
 * What a process without the files of the portal names: the setting of its
 * own that is wrong, and what it says of the directory. The service names its
 * switch; the dev server names its directory (`missingInTheDevServer`).
 */
export interface MissingPortalFiles {
  name: string
  message: (where: string) => string
}

/** As the service names them: the switch is on, and the files are neither in the image nor in the checkout. */
const missingInTheService: MissingPortalFiles = {
  name: 'PORTAL_ENABLED',
  message: (where) =>
    `is on, but the portal's files are not at ${where}: the image of the service carries them, and a checkout has them once the portal is built there`,
}

/**
 * As the dev server names them. The message of the service was used as it was
 * until the fourth review of P2: it named `PORTAL_ENABLED`, a variable the
 * dev server never reads, and what the image carries, which it never serves.
 */
export const missingInTheDevServer: MissingPortalFiles = {
  name: 'PORTAL_DEV_DIRECTORY',
  message: (where) =>
    `names a directory with no entry page: there is no index.html at ${where}. The dev server serves the web/ of the checkout as it is, and looks for its entry page, index.html, there`,
}

/**
 * The portal's files for a process that serves them, looking for them in
 * `directory`. None there is a configuration problem, named as the others
 * are, with `missing`: the image always carries the files, and a checkout has
 * them once the portal is built there.
 */
export function loadPortalFiles(
  apiBaseUrl: string,
  directory = PORTAL_DIRECTORY,
  missing: MissingPortalFiles = missingInTheService,
): PortalFiles {
  const where = resolve(directory)
  if (!existsSync(join(where, 'index.html'))) {
    throw new ConfigError([{ name: missing.name, message: missing.message(where) }])
  }
  return {
    directory: where,
    apiBaseUrl,
    contentSecurityPolicy: contentSecurityPolicy({ apiOrigin: apiOriginOf(apiBaseUrl) }),
  }
}

/**
 * The origin the portal calls the API on, for its content security policy:
 * none when the address is empty, as the portal then calls the origin that
 * serves it. The setting is read as an http or https URL before it comes here
 * (`PORTAL_API_BASE_URL`); one that is neither is left out (`new URL` reads
 * `api:3000` as an address of the scheme `api`, of no origin), and the portal
 * then calls its own origin alone.
 */
function apiOriginOf(apiBaseUrl: string): string | undefined {
  try {
    const url = new URL(apiBaseUrl)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

/**
 * The URL of a request, or `undefined` when it has none that can be read.
 * Bun builds `request.url` from the `Host` header: with none at all it is
 * what the request line holds, and with a header that is not a host (`]`,
 * `a b`, `%zz`) a string that is not a URL. Such a request was a 500 on the
 * API and on the dev server, with a line at `error` for each, until the second
 * review of P2.
 */
export function urlOf(request: Request): URL | undefined {
  try {
    return new URL(request.url)
  } catch {
    return undefined
  }
}

/**
 * The path of a request, decoded, or `undefined` when it cannot be the path
 * of a file: an encoding that is not valid, or a NUL byte, which Bun refuses
 * in the path of a file.
 */
function decodedPath(url: URL): string | undefined {
  let path: string
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    return undefined
  }
  return path.includes('\0') ? undefined : path
}

/**
 * Whether a request is for the portal's files: a read, and not for a path of
 * the API, in the spelling it was sent in or in the one it decodes to. A
 * write is never the portal's, as it has none: the API answers it as a route
 * that does not exist.
 *
 * `url` is as `urlOf` read it. A request whose URL cannot be read is not
 * brought here: the API answers it as it does with the portal off, and the
 * dev server with a 400.
 */
export function isPortalRequest(request: Request, url: URL): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  if (isApiPath(url.pathname)) return false
  const path = decodedPath(url)
  return path === undefined || !isApiPath(path)
}

/**
 * Whether a request asks for `config.json`, by the one path that names it:
 * the path as it decodes, as `answerTo` reads it. The API and the dev server
 * decide on it alike, so that a spelling that is encoded (`/%63onfig.json`)
 * is answered from the setting on both, and never by the dev server alone.
 */
export function asksForTheConfig(url: URL): boolean {
  return decodedPath(url) === PORTAL_CONFIG_PATH
}

/**
 * The file a path names in the directory of the portal, and the entry page
 * for every other path, as a single-page application needs: a route of the
 * portal, a file that is not there, a directory, a path that cannot be one,
 * and a path that would leave the directory. The last is resolved and
 * compared with the directory on every request: a `..` written with an
 * encoded slash reaches a handler as it was sent, and nothing outside the
 * directory is sent. A link inside the directory is followed as any file is:
 * the directory is what the image built, or the checkout of the developer.
 *
 * The `config.json` of the directory is never one of its files: the API makes
 * that answer from its setting, under the one path that asks for it, as it
 * decodes (`asksForTheConfig`). Any other spelling that would name the same
 * file (`/config.json/`, `//config.json`, `/%2fconfig.json`) is the entry page.
 */
async function fileOf(portal: PortalFiles, path: string | undefined): Promise<BunFile> {
  // Resolved here as well, so that the directory is compared as a path is, however it was written.
  const root = resolve(portal.directory)
  const entry = Bun.file(join(root, 'index.html'))
  if (path === undefined) return entry
  const target = resolve(root, `.${path}`)
  if (!target.startsWith(`${root}${sep}`)) return entry
  // Without regard to case, as a file system may find the file under another.
  if (target.toLowerCase() === join(root, 'config.json').toLowerCase()) return entry
  let file: BunFile
  try {
    file = Bun.file(target)
  } catch {
    // A path the system cannot open is not the name of a file. `Bun.file` throws for one longer
    // than it takes (1,024 bytes on macOS, 4,096 on Linux), and the answer was a 500.
    return entry
  }
  return (await file.exists()) ? file : entry
}

/**
 * The validator of a file: its size and the time it was last written. Bun
 * sends none with a file of its own, and without one `no-cache` would send
 * the whole file again on every load of the page.
 */
function etagOf(file: BunFile): string {
  return `"${file.size.toString(16)}-${file.lastModified.toString(16)}"`
}

/**
 * Whether the file a request holds is the one to be sent, by `If-None-Match`
 * (RFC 9110, 13.1.2): it may name several, compared without regard to their
 * weakness, and `*` is any file.
 */
function holdsCurrent(request: Request, etag: string): boolean {
  const held = request.headers.get('If-None-Match')
  if (held === null) return false
  return held.split(',').some((tag) => {
    const trimmed = tag.trim()
    return trimmed === '*' || trimmed.replace(/^W\//, '') === etag
  })
}

/**
 * Every file of the portal is sent with this but the hashed assets, as the
 * entry page and `config.json` are on a static host (ui.md, 13.4): a browser
 * asks again before it uses what it holds, so a release is seen at once, and
 * the validator makes the asking cheap.
 */
const NO_CACHE = 'no-cache'

/**
 * The name of a file whose name carries a hash of its content, as the build
 * writes them: Vite names one `<name>-<hash>.<ext>`, with a hash of eight
 * characters at least (`web/vite.config.ts` names the files, and a test of the
 * build holds every file under `assets/` to this).
 */
const HASHED_NAME = /^.+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/

/**
 * Whether the file to be sent is a hashed asset of the build: under `assets/`
 * alone, and named as the build names one. Its name changes when its content
 * does, so a browser that holds one never needs to ask for it again: the entry
 * page, which is asked for each time, names the files of its release.
 *
 * Read from the file that is sent, and not from the path that was asked for:
 * a path with `..` in it, or with another case, may name the same file.
 */
function isHashedAsset(portal: PortalFiles, file: BunFile): boolean {
  const [folder, name, ...deeper] = relative(resolve(portal.directory), file.name ?? '').split(sep)
  return folder === 'assets' && deeper.length === 0 && name !== undefined && HASHED_NAME.test(name)
}

/** For a hashed asset: kept for a year, and not asked for again even when a page reloads (RFC 9111, 5.2.2.4). */
const IMMUTABLE = 'public, max-age=31536000, immutable'

/** An answer to a request for the files of the portal: what to send, and a response without a body that holds its status and its headers. */
interface PortalAnswer {
  body: BunFile | string | null
  response: Response
}

/** `config.json`: the address of the backend as the setting gives it, empty when the portal calls its own origin. Small and made from a setting, it is sent whole on each request and carries no validator. */
function configAnswer(portal: PortalFiles, method: string): PortalAnswer {
  const body = JSON.stringify({ apiBaseUrl: portal.apiBaseUrl })
  const headers = new Headers({
    'Cache-Control': NO_CACHE,
    'Content-Security-Policy': portal.contentSecurityPolicy,
    'Content-Type': 'application/json; charset=utf-8',
  })
  // Bun gives the length of a body it sends, and none to a body it must not send.
  if (method === 'HEAD') {
    headers.set('Content-Length', String(Buffer.byteLength(body)))
    return { body: null, response: new Response(null, { headers }) }
  }
  return { body, response: new Response(null, { headers }) }
}

/**
 * Answers a request for the files of the portal (FR-P3): `config.json` from
 * the setting, a file of the directory when the path is one, and the entry
 * page for any other path. For a `GET` and a `HEAD` whose URL `urlOf` read.
 */
async function answerTo(portal: PortalFiles, request: Request, url: URL): Promise<PortalAnswer> {
  if (asksForTheConfig(url)) return configAnswer(portal, request.method)
  const file = await fileOf(portal, decodedPath(url))
  // The entry page answers for a hashed asset that is not there, as for any file, and is not kept: it is
  // not under `assets/`.
  const etag = etagOf(file)
  const headers = new Headers({
    'Cache-Control': isHashedAsset(portal, file) ? IMMUTABLE : NO_CACHE,
    'Content-Security-Policy': portal.contentSecurityPolicy,
    ETag: etag,
  })
  if (holdsCurrent(request, etag))
    return { body: null, response: new Response(null, { status: 304, headers }) }
  headers.set('Content-Type', file.type)
  if (request.method === 'HEAD') {
    headers.set('Content-Length', String(file.size))
    return { body: null, response: new Response(null, { headers }) }
  }
  return { body: file, response: new Response(null, { headers }) }
}

/**
 * Answers with the files of the portal what no route of the API answered. It
 * is registered after the routes, so that a request an API route answers
 * never reaches it, and it lets a path of the API through to the 404 of the
 * API, as for a route that does not exist under one of them. A request whose
 * URL cannot be read is left to the API as well: it answers 404 for a path
 * of the portal, as with the portal off.
 */
export function portalMiddleware(portal: PortalFiles): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const url = urlOf(c.req.raw)
    if (url === undefined || !isPortalRequest(c.req.raw, url)) return next()
    const { body, response } = await answerTo(portal, c.req.raw, url)
    // Made through the context, which adds the headers set on it before this
    // handler ran, as the request ID: a response made without it gets none of
    // them. The file itself is what is passed, so that Bun sends it with its
    // length.
    return c.newResponse(body, response)
  }
}
