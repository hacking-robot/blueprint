import { ConfigError } from '../config'
import {
  asksForTheConfig,
  isPortalRequest,
  loadPortalFiles,
  missingInTheDevServer,
  portalResponse,
  urlOf,
} from './files'

/** What the dev server of the portal needs (D-17). */
export interface PortalDevServerOptions {
  /** The files of the portal, as they are on the host: `web/`, mounted. */
  directory: string
  /** The API that what is not a file of the portal is sent to: the service `api` of the Compose file. */
  apiUrl: string
  /** Defaults to 5173, as the Compose file publishes it. A test passes 0. */
  port?: number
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
 * A caller that goes away is not that, and is logged as nothing. Its body may
 * stop arriving, or its connection may close while the API answers: Bun ends
 * the request then (`request.signal`), the call fails, and there is no
 * connection left to answer on. Until the third review of P2 each wrote the
 * line that says the API did not answer: one in the log of `web` for every
 * upload cut off and every page left while a call was on its way.
 */
async function forward(request: Request, api: URL): Promise<Response> {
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
    // The caller went away: the API is not to blame, and nothing can be sent. 499 is what nginx
    // logs for a request its caller closed.
    if (request.signal.aborted) return new Response(null, { status: 499 })
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`the API did not answer at ${api.origin}: ${reason}`)
    return new Response(`The API did not answer at ${api.origin}: ${reason}\n`, {
      status: 502,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }
}

/**
 * The answer to a request whose URL cannot be read (`urlOf`): there is no
 * path to serve and none to send on. Bun answers 400 itself to an HTTP/1.1
 * request without a `Host` header; one whose header is not a host gets the
 * same here, as RFC 9112, 3.2 asks. Made for each request, as a response is
 * sent once.
 */
function unreadableRequest(): Response {
  return new Response(
    'Bad Request: the request has no URL that can be read. Its Host header is missing, empty, or not a host.\n',
    {
      status: 400,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    },
  )
}

/**
 * The dev server of the portal, as the Compose service `web` runs it. It
 * serves the files of the portal from the directory they are edited in, and
 * sends everything else to the API: the paths that stay the API's (FR-P3), a
 * write, and `config.json`, which the API makes from its setting as when it
 * serves the portal itself, under every spelling that asks for it. So the
 * browser sees one origin, as in the deployment where the API serves the
 * portal. A request whose URL cannot be read, as with a `Host` header that is
 * not a host, has no path to serve or to send on: it is answered 400 here
 * (`unreadableRequest`).
 *
 * The portal has no build of its own yet (P3 gives it one), so a file is read
 * from the disk on each request: an edit shows on the next load of the page.
 * The server of a bundler, with its hot reload, replaces this one, and keeps
 * the forwarding of the paths of the API.
 *
 * A fault inside the server is left to Bun, which writes it to the log with
 * its place, answers 500 and goes on serving (measured on 1.4.5).
 */
export function startPortalDevServer(options: PortalDevServerOptions): {
  server: ReturnType<typeof Bun.serve>
  /** Where the server listens, as `localhost` and its port. */
  url: string
} {
  // Read at the start, where a wrong one is named, and not on the first request as a 500. As
  // the service reads `PORTAL_API_BASE_URL`: an http or https URL, and `api:3000` is a URL of another scheme.
  const api = URL.parse(options.apiUrl)
  if (api === null || (api.protocol !== 'http:' && api.protocol !== 'https:')) {
    throw new ConfigError([
      { name: 'PORTAL_DEV_API_URL', message: `must be an http or https URL: ${options.apiUrl}` },
    ])
  }
  // The files of the portal, as the service looks for them; named as the dev server's when there are none.
  const portal = loadPortalFiles('', options.directory, missingInTheDevServer)
  const server = Bun.serve({
    port: options.port ?? 5173,
    idleTimeout: 30,
    async fetch(request) {
      // Read here, once: what follows needs a URL, and one that cannot be read is answered at once.
      const url = urlOf(request)
      if (url === undefined) return unreadableRequest()
      // `config.json` goes to the API by the path as it decodes, as the API itself answers it.
      return !isPortalRequest(request, url) || asksForTheConfig(url)
        ? forward(request, api)
        : portalResponse(portal, request, url)
    },
  })
  const { port } = server
  if (port === undefined) throw new Error('the dev server of the portal opened no port')
  return { server, url: `http://localhost:${port}` }
}
