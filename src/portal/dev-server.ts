import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { ConfigError } from '../config'
import {
  asksForTheConfig,
  isPortalRequest,
  loadPortalFiles,
  missingInTheDevServer,
  PORTAL_DIRECTORY,
} from './files'
import { contentSecurityPolicy, nonceOfPage } from './policy'

/**
 * What the dev server asks of Vite, by its shape. Vite is a devDependency of
 * the portal (`web/package.json`), which the API does not resolve: neither its
 * module nor its types are reached from here by name. The module is loaded
 * from the directory of the portal at the start (`startPortalDevServer`), and
 * cast to this; the tests run it for real.
 */
interface ViteModule {
  createServer(options: {
    root: string
    /** Where Vite keeps what it makes for the browser: the dependencies it bundles anew. */
    cacheDir: string
    clearScreen: boolean
    html: { cspNonce: string }
    server: {
      host: boolean
      port: number
      open: boolean
      /** Vite handles no connection of its own: it is given the server below, for its hot reload. */
      middlewareMode: { server: HttpServer }
      ws: { server: HttpServer }
    }
    plugins: VitePlugin[]
  }): Promise<ViteServer>
}

interface ViteServer {
  /** What handles a request of the portal's files. An error of its own is given to the third argument. */
  middlewares(req: IncomingMessage, res: ServerResponse, onError: (error: unknown) => void): void
  /** The port the client of the hot reload is told of: the one this server listens on. */
  config: { server: { port: number } }
  close(): Promise<void>
}

/** The one hook of Vite the dev server needs: what a page is before it is sent. */
interface VitePlugin {
  name: string
  transformIndexHtml: { order: 'post'; handler(html: string): string }
}

/** What the dev server of the portal needs (D-17). */
export interface PortalDevServerOptions {
  /** The files of the portal, as they are on the host: `web/`, mounted. Its `vite.config.ts` is read there. */
  directory: string
  /** The API that what is not a file of the portal is sent to: the service `api` of the Compose file. */
  apiUrl: string
  /** Defaults to 5173, as the Compose file publishes it. A test passes 0. */
  port?: number
}

/** The server of the dev server: where it listens, and how it stops. */
export interface PortalDevServer {
  /** The port it listens on: the one asked for, or the one the system gave. */
  readonly port: number
  /** Stops it, and resolves when its port is free. */
  stop(): Promise<void>
}

/**
 * Headers that belong to the connection a request came on. The request the API
 * gets carries none of them: its own connection sets them, and its length is
 * the length of the body as it goes on.
 */
const OF_THE_REQUEST = [
  'connection',
  'proxy-connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

/**
 * The same for an answer of the API. The answer the browser gets carries none
 * of them, and keeps its length: it is the length of the body that goes on.
 */
const OF_THE_ANSWER = [
  'connection',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

/**
 * The fields a `Connection` header names, read before the header is taken out
 * (RFC 9110, 7.6.1: a field named there is for the connection alone, and an
 * intermediary takes it out as well).
 */
function namedByConnection(headers: Headers): string[] {
  return (headers.get('connection') ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== '')
}

/**
 * The headers of a request as the API gets them: those it came with, without
 * the ones of its connection and without the headers its `Connection` header
 * names. `Connection: X-For-The-Connection` with that header sent reached the
 * API until the third review of P2.
 */
function headersForTheApi(request: Request): Headers {
  const headers = new Headers(request.headers)
  for (const name of [...OF_THE_REQUEST, ...namedByConnection(headers)]) headers.delete(name)
  return headers
}

/**
 * The answer of the API as the browser gets it: its status, its headers and
 * its body as it comes, without the ones of the connection the API answered
 * on and without the headers that connection's `Connection` names. The rule
 * of the request, read in the other direction; until the fourth review of P2
 * the answer went on as it came, and `Connection`, the header it named,
 * `Keep-Alive`, `Proxy-Connection` and `Trailer` reached the browser. Made a
 * new response, as the headers of a response `fetch` gave cannot be changed.
 */
function answerForTheBrowser(answer: Response): Response {
  const headers = new Headers(answer.headers)
  for (const name of [...OF_THE_ANSWER, ...namedByConnection(headers)]) headers.delete(name)
  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  })
}

/**
 * Sends a request to the API as it came, but for its address: its method, its
 * headers and its body. The body is passed on as it arrives, with the length
 * the caller declared, so that the API decides on it as it does when it is
 * called straight: a route refuses from the declaration alone a body over its
 * limit, the server of the API cuts one over its own limit at the first byte,
 * and the time the API allows a request begins when its head arrives. Until
 * the fourth review of P2 the body was read whole first, and Bun's default
 * limit stood in place of the API's: the API saw nothing until the browser had
 * sent all of it to `web`, which held a second copy of every body (three to
 * five times its size in resident memory), and above 128 MiB the dev server
 * refused what an API with a larger limit for assets takes. A body in chunks
 * goes on in chunks, and the API reads it up to its limit.
 * When the API does not answer, the browser gets a 502 that says so, and the
 * log of the dev server a line.
 *
 * A caller that goes away is not that, and is logged as nothing: 499, which
 * nginx logs for a request its caller closed, and which nobody receives. It
 * went away when `gone` says so: its connection closed before the answer was
 * written, or its socket is gone. Until the third review of P2 each wrote the
 * line that says the API did not answer: one in the log of `web` for every
 * upload cut off and every page left while a call was on its way.
 *
 * The end of the request is not that. When the API answers before the body has
 * all arrived, the `fetch` of Bun gives up reading the body, and the request
 * of node ends as aborted (measured): that is the answer on its way, and the
 * caller gets it.
 */
async function forward(request: Request, api: URL, gone: () => boolean): Promise<Response> {
  const target = new URL(request.url)
  target.protocol = api.protocol
  target.host = api.host
  target.hash = ''
  const headers = headersForTheApi(request)
  // A read and a write are never sent on with a body, and the body of one is dropped, as before.
  const body = request.method === 'GET' || request.method === 'HEAD' ? null : request.body
  // The length the caller declared goes with the body it declared the length of: the API refuses by it.
  if (body !== null) {
    const declared = request.headers.get('content-length')
    if (declared !== null) headers.set('content-length', declared)
  }
  try {
    const answer = await fetch(target, {
      method: request.method,
      headers,
      body,
      // Said to `fetch`, which sends no body on as a stream without it.
      duplex: 'half',
      redirect: 'manual',
      signal: request.signal,
    })
    return answerForTheBrowser(answer)
  } catch (error) {
    // The caller went away: the API is not to blame, and nothing can be sent.
    if (gone()) return new Response(null, { status: 499 })
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`the API did not answer at ${api.origin}: ${reason}`)
    return new Response(`The API did not answer at ${api.origin}: ${reason}\n`, {
      status: 502,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }
}

/**
 * The URL of a request as the wire carries it. The target of the request line
 * is a path; in absolute form it is a URL of its own (RFC 9112, 3.2.2), whose
 * path is what is sent on. With the host of the connection before the path, as
 * Bun builds the URL of a request for the API.
 *
 * `undefined` when the request cannot be read as one. Such a request is
 * answered before Vite sees it: Vite reads the target of a request line that
 * does not start with a slash with the parser of node, which throws on one it
 * cannot read (`GET http://[/x`); with Vite's own server that throw ended the
 * process under Bun. Every target that parser refuses was one this cannot read
 * as well (measured, and held by a test of the dev server); and a throw of
 * Vite's own on any other is caught where it is handled (`answered`).
 */
/** A `Host` header as RFC 9112, 3.3 allows one: a name with its port, or an address of IPv6 in brackets with its port. */
const HOST_HEADER = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::\d{1,5})?$/

function urlOnTheWire(incoming: IncomingMessage): URL | undefined {
  // Read strictly, as Bun does for the API: the parser of a URL would read `a/b` as the host `a` and a
  // path, where a header with a slash in it is not a host (RFC 9112, 3.3). Without a host there is none
  // either: the parser would read the first segment of the path as the host.
  const host = incoming.headers.host
  if (host === undefined || host === '' || !HOST_HEADER.test(host)) return undefined
  const target = incoming.url ?? '/'
  try {
    if (/^https?:/i.test(target)) return new URL(target)
    return new URL(`http://${host}${target}`)
  } catch {
    return undefined
  }
}

/**
 * The request of a browser as a `Request`: its method, its URL, its headers,
 * its body as it arrives and a signal that ends when the caller goes away.
 */
function requestOnTheWire(incoming: IncomingMessage, url: URL, gone: AbortSignal): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    // Joined as a browser sent them on one line: a header that stands twice is two fields for `Headers`
    // alone, and the API reads them joined by a comma.
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD'
  return new Request(url.href, {
    method: incoming.method,
    headers,
    ...(hasBody
      ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half' as const }
      : {}),
    signal: gone,
  })
}

/** Writes an answer on the connection of the browser: its status, its headers, and its body as it comes. */
function write(answer: Response, res: ServerResponse): void {
  const headers: Record<string, string | string[]> = {}
  answer.headers.forEach((value, name) => {
    headers[name] = value
  })
  // Two cookies are two lines, as the API sent them: joined, no browser would read the second.
  const cookies = answer.headers.getSetCookie()
  if (cookies.length > 0) headers['set-cookie'] = cookies
  res.writeHead(answer.status, headers)
  if (answer.body === null) {
    res.end()
    return
  }
  const body = Readable.fromWeb(answer.body as ReadableStream<Uint8Array>)
  // The body that stops midway: the connection of the API broke while it answered. The caller is told
  // nothing more, as it would not be by the API itself, and the line names the fault.
  body.on('error', (error: unknown) => {
    console.error(`the answer of the API broke off before it was whole: ${String(error)}`)
    res.destroy()
  })
  body.pipe(res)
}

/**
 * The answer to a request that cannot be read: there is no path to serve and
 * none to send on. 400, as Bun answers 400 to an HTTP/1.1 request without a
 * `Host` header, and as RFC 9112, 3.2 asks.
 */
function unreadableRequest(): Response {
  return new Response(
    'Bad Request: the request has no URL that can be read. Its request line or its Host header is not one.\n',
    {
      status: 400,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    },
  )
}

/**
 * What the dev server gives every answer it makes itself, as the API gives
 * every route (`secureHeaders` in `src/app.ts`). A page is developed under
 * the headers it is served with, or a page is written that needs one gone. A
 * test holds this list to what the API answers.
 */
const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['Cross-Origin-Opener-Policy', 'same-origin'],
  ['Origin-Agent-Cluster', '?1'],
  ['Referrer-Policy', 'no-referrer'],
  ['Strict-Transport-Security', 'max-age=15552000; includeSubDomains'],
  ['X-Content-Type-Options', 'nosniff'],
  ['X-DNS-Prefetch-Control', 'off'],
  ['X-Download-Options', 'noopen'],
  ['X-Frame-Options', 'SAMEORIGIN'],
  ['X-Permitted-Cross-Domain-Policies', 'none'],
  ['X-XSS-Protection', '0'],
]

/**
 * The policy of the entry page as it is written in `web/index.html`, for a
 * host that adds no header. In development the dev server gives the policy as
 * a header, with a nonce for its own inline script: left in, the one in the
 * page would refuse that script.
 */
const POLICY_IN_THE_ENTRY_PAGE =
  /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*\/?>/

/**
 * Where Vite writes a nonce on the tags of a page it prepares, when it is
 * given one (`html.cspNonce`): a placeholder, which the server replaces. Vite
 * has one inline script of its own in development, the refresh runtime of
 * React, which no policy without a nonce lets run; a built page has none, and
 * carries no nonce.
 */
const NONCE_PLACEHOLDER = '__BLUEPRINT_NONCE__'

/**
 * Gives the page Vite prepares the nonce of this answer: writes it where Vite
 * put its placeholder, and gives the answer the policy that allows what
 * carries it. Anything else Vite sends goes as it is. Vite ends a page in one
 * piece, with `end`, which is what is wrapped here.
 */
function withTheNonceOfThePage(res: ServerResponse): void {
  const end = res.end as (chunk: unknown, ...rest: unknown[]) => unknown
  res.end = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string' && chunk.includes(NONCE_PLACEHOLDER)) {
      const nonce = nonceOfPage()
      res.setHeader('Content-Security-Policy', contentSecurityPolicy({ nonce }))
      // A page with a nonce is not kept by a browser: Vite sends it with `no-cache`, and a browser that asked
      // whether its copy stood was answered 304 with the policy of every other answer, which has no nonce, and
      // kept that policy with the copy it had (found by hand on 2026-12-06: on every load after the first, in
      // Chrome, the inline script of Vite was refused and the page stayed empty).
      res.setHeader('Cache-Control', 'no-store')
      chunk = chunk.replaceAll(NONCE_PLACEHOLDER, nonce)
    }
    return end.call(res, chunk, ...rest)
  }) as ServerResponse['end']
}

/** What Vite does with a page before it is sent. */
function pagesOfVite(): VitePlugin {
  return {
    name: 'blueprint-pages-of-vite',
    transformIndexHtml: {
      order: 'post',
      handler: (html) => html.replace(POLICY_IN_THE_ENTRY_PAGE, ''),
    },
  }
}

/**
 * The dev server of the portal, as the Compose service `web` runs it. The
 * server is this one's own, and Vite is given it (`middlewareMode`): Vite
 * serves the files of the portal from the directory they are edited in, with
 * its hot reload, and everything else is sent to the API before Vite sees it:
 * the paths that stay the API's (FR-P3), a write, and `config.json`, which
 * the API makes from its setting as when it serves the portal itself, under
 * every spelling that asks for it. So the browser sees one origin, as in the
 * deployment where the API serves the portal.
 *
 * The server is this one's own because a fault thrown while Vite handles a
 * request must be answered, and not end the process: the stack of Vite reads
 * the target of the request before any middleware with a parser that throws on
 * some a URL is read from (`//$@]#x`), and with Vite's own server that ended
 * the dev server (measured on Vite 8.4.1 and Bun 1.4.5). Here it is answered
 * 500, and the fault is named in the log.
 *
 * Vite is a devDependency of the portal (`web/package.json`), which the API
 * does not depend on: the dev server takes it from there, where the image of
 * the service `web` holds it. The configuration of the portal is read from
 * `directory` (`vite.config.ts`), as `bun run dev` in `web/` reads it.
 *
 * The answers of the dev server carry the headers of security of every route
 * of the API, the content security policy of the portal and a request ID, so
 * that a page is developed under what it is served with in a deployment. A
 * page gets the policy with a nonce, for the one inline script Vite has in
 * development (ui.md, 7.7).
 *
 * A page asked for under a host Vite does not allow (not `localhost`,
 * `127.0.0.1`, `::1` or a name under `.localhost`) is answered 403 by Vite:
 * its protection against a page of another site that reaches the dev server
 * by its name. The paths of the API are sent on as before, whatever the host.
 */
export async function startPortalDevServer(options: PortalDevServerOptions): Promise<{
  server: PortalDevServer
  /** Where the server listens, as `localhost` and its port. */
  url: string
}> {
  // Read at the start, where a wrong one is named, and not on the first request as a 500. As
  // the service reads `PORTAL_API_BASE_URL`: an http or https URL, and `api:3000` is a URL of another scheme.
  const parsed = URL.parse(options.apiUrl)
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new ConfigError([
      { name: 'PORTAL_DEV_API_URL', message: `must be an http or https URL: ${options.apiUrl}` },
    ])
  }
  const api: URL = parsed
  // The files of the portal, as the service looks for them; named as the dev server's when there are none.
  loadPortalFiles('', options.directory, missingInTheDevServer)

  // Made below, before the server listens: no request is answered without it.
  let vite: ViteServer
  const httpServer = createHttpServer((req, res) => void answered(req, res))
  /** Answers a request: the API's, Vite's, or what went wrong with either. */
  async function answered(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // What the API gives every route, given first, so that every answer carries it: Vite's own answers as well.
    for (const [name, value] of SECURITY_HEADERS) res.setHeader(name, value)
    res.setHeader('Content-Security-Policy', contentSecurityPolicy())
    res.setHeader('X-Request-Id', randomUUID())
    const url = urlOnTheWire(req)
    if (url === undefined) {
      write(unreadableRequest(), res)
      return
    }
    const gone = new AbortController()
    // The caller's connection closed before the answer was written: it went away, and the call to the API
    // is not kept waiting on it.
    res.on('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    // The request ends with an error when its body is not read to the end: the API answered before it had
    // all arrived, or the caller went away. Both are answered below, or have nobody to answer: nothing is
    // made of it. Without a listener, the error is one nobody handles, and under Bun it ends the process.
    req.on('error', () => {})
    const request = requestOnTheWire(req, url, gone.signal)
    /** The caller went away: its connection closed before it was answered, or its socket is gone. */
    const callerGone = () => gone.signal.aborted || req.socket?.destroyed === true
    // `config.json` goes to the API by the path as it decodes, as the API itself answers it.
    if (!isPortalRequest(request, url) || asksForTheConfig(url)) {
      write(await forward(request, api, callerGone), res)
      return
    }
    withTheNonceOfThePage(res)
    // A browser that kept a page asks whether its copy stands, with the ETag of Vite. It is not answered 304, for
    // the reason `withTheNonceOfThePage` writes: the page is sent whole, with a nonce of its own. A browser asks
    // so for a page alone, and says it with what it accepts.
    if (req.headers.accept?.includes('text/html')) delete req.headers['if-none-match']
    // A request in absolute form is answered as the path of its URL, as an origin server takes it (RFC 9112,
    // 3.2.2): given the absolute form, the stack of Vite finds no file in it, and answered the entry page.
    if (req.url !== undefined && !req.url.startsWith('/')) req.url = url.pathname + url.search
    // The stack of Vite reads the target before any middleware, with a parser that throws on some the URL is
    // read from here (`//$@]#x`): what it throws is answered below, where under Vite's own server it ended
    // the process.
    try {
      // A request the stack failed on comes back from its end: its error middleware wrote the fault to the
      // log and sent it to the page open in the browser, and in the middleware mode it hands the request on
      // without the fault.
      vite.middlewares(req, res, () => failed(res))
    } catch (error) {
      failed(res, error)
    }
  }

  /**
   * A request Vite failed on, answered as its own server answers one: 500, or the end of a connection
   * whose head was sent. The fault is written to the log when it is given: one the stack threw itself
   * was written by nobody, and one it handed on was written by its error middleware.
   */
  function failed(res: ServerResponse, fault?: unknown): void {
    if (fault !== undefined) {
      console.error(`the dev server of the portal failed on a request: ${String(fault)}`)
    }
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.statusCode = 500
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('The dev server of the portal failed on this request.\n')
  }

  const { createServer } = (await import(
    import.meta.resolve('vite', `${PORTAL_DIRECTORY}/`)
  )) as ViteModule
  const port = options.port ?? 5173
  // What Vite keeps for the browser (the dependencies it bundles anew) goes into a directory of
  // this server's own, which it may always write. Left to Vite, it goes under the `node_modules` of
  // the portal: in the container of the local stack that is the one of the image, where the server
  // may write nothing (`EACCES: permission denied, mkdir '/app/web/node_modules/.vite'`,
  // measured on 2026-12-05), and the page was drawn with a fault in the log at each start.
  const cache = mkdtempSync(join(tmpdir(), 'blueprint-portal-vite-'))
  try {
    vite = await createServer({
      root: resolve(options.directory),
      cacheDir: cache,
      // The log of the container is read as it is written: nothing clears a screen there.
      clearScreen: false,
      html: { cspNonce: NONCE_PLACEHOLDER },
      server: {
        host: true,
        port,
        // No page is opened: there is no browser in the container.
        open: false,
        middlewareMode: { server: httpServer },
        ws: { server: httpServer },
      },
      plugins: [pagesOfVite()],
    })
  } catch (error) {
    httpServer.close()
    rmSync(cache, { recursive: true, force: true })
    throw error
  }
  try {
    // The port asked for, and no other: 5173 is the one Compose publishes, and a test asks for any.
    await new Promise<void>((done, reject) => {
      httpServer.once('error', reject)
      httpServer.listen(port, () => done())
    })
  } catch (error) {
    try {
      await vite.close()
    } catch {
      // The fault of the port is the one to name: Vite is on its way out, and its own fault is none here.
    }
    rmSync(cache, { recursive: true, force: true })
    throw error
  }
  // A TCP server that listens: the address is a port.
  const address = httpServer.address() as AddressInfo
  // Told to the client of the hot reload, which is written into the files it loads.
  vite.config.server.port = address.port
  return {
    server: {
      port: address.port,
      async stop() {
        await vite.close()
        rmSync(cache, { recursive: true, force: true })
        // What is connected is ended: a connection kept alive would hold the port otherwise.
        httpServer.closeAllConnections()
        await new Promise<void>((done) => httpServer.close(() => done()))
      },
    },
    url: `http://localhost:${address.port}`,
  }
}
