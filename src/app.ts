import { Scalar } from '@scalar/hono-api-reference'
import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import { timeout } from 'hono/timeout'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { z } from 'zod'
import type { Config } from './config'
import { requestBodyLimit } from './domain/documents'
import type { AppEnv } from './domain/http'
import { problemResponse, problems, toProblem } from './domain/problems'
import { SERVICE_VERSION } from './domain/service'
import { requestLogging } from './obs/http'
import type { Logger } from './obs/logger'
import { type PortalFiles, portalMiddleware } from './portal/files'
import { assetRoutes } from './routes/assets'
import { auditRoutes } from './routes/audit'
import { authenticate, type PasswordVerifier } from './routes/auth'
import { clientRoutes } from './routes/clients'
import { collectionRoutes } from './routes/collections'
import { documentRoutes } from './routes/documents'
import { jobRoutes } from './routes/jobs'
import { metaRoutes } from './routes/meta'
import {
  API_INTRODUCTION,
  API_TAGS,
  jsonContent,
  securitySchemes,
  serverProblems,
} from './routes/openapi'
import { searchRoutes } from './routes/search'
import { templateRoutes } from './routes/templates'
import { bodyWithin } from './routes/validation'
import { whoamiRoute } from './routes/whoami'
import type { AssetService } from './services/asset/service'
import type { AuditService } from './services/audit/service'
import type { AuthService } from './services/auth/service'
import type { CollectionService } from './services/collection/service'
import type { DocumentService } from './services/document/service'
import type { JobService } from './services/job/service'
import type { SearchService } from './services/search/service'
import type { Readiness } from './storage/readiness'

/** A request that has not been answered after this long gets a 503. */
export const REQUEST_TIMEOUT_MS = 30_000

/**
 * The same for the two routes that read the body of an asset, an upload and a
 * replacement. Their bodies are the largest the service reads (D-02), and
 * most of their time is the time the body takes to arrive: under the limit of
 * an ordinary request, an upload of one file of 25 MiB had to arrive in 30 s,
 * and was answered 503 on a slower link although nothing was wrong with it
 * (found in the review of R1.12). A body that stops arriving is still ended by
 * `idleTimeout`, which is 30 s of silence.
 */
export const ASSET_BODY_TIMEOUT_MS = 5 * 60_000

const ASSET_UPLOAD_PATH = /^\/v1\/documents\/[^/]+\/assets$/
const ASSET_ITEM_PATH = /^\/v1\/documents\/[^/]+\/assets\/[^/]+$/

/** Whether the request is an upload or a replacement: the two routes that read the body of an asset, and set their own limits (D-02). */
function readsAnAssetBody(c: Context<AppEnv>): boolean {
  const method = c.req.method
  return (
    (method === 'POST' && ASSET_UPLOAD_PATH.test(c.req.path)) ||
    (method === 'PATCH' && ASSET_ITEM_PATH.test(c.req.path))
  )
}

/**
 * Scalar's script, loaded by the browser from a CDN. The version is the one
 * released together with `@scalar/hono-api-reference`; bump both together.
 */
const DOCS_CDN = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.85.0'

/** How the page of the reference begins. A test holds the page to start with it. */
const DOCS_PAGE_START = '<!doctype html>\n<html>\n  <head>\n    <title>Blueprint API</title>'

export interface AppDeps {
  role: Config['role']
  logger: Logger
  readiness: Readiness
  auth: AuthService
  collections: CollectionService
  documents: DocumentService
  assets: AssetService
  jobs: JobService
  search: SearchService
  audit: AuditService
  verifyPassword: PasswordVerifier
  /** The most the file of a document may be, in bytes. The limit of a non-asset request body follows from it. */
  documentBytes: number
  /** The most one asset file may be, in bytes (`MAX_ASSET_BYTES`). Asset upload and replace body limits follow from it. */
  assetBytes: number
  /** The address the service is reached at. The reference names it as its server. */
  publicBaseUrl: string
  /**
   * The files of the portal and the backend it calls, when `PORTAL_ENABLED`
   * is on (D-17). Left out, the portal is off: `/` answers 404 and nothing
   * else changes.
   */
  portal?: PortalFiles
  /** Defaults to `REQUEST_TIMEOUT_MS`. Tests pass a shorter one. */
  requestTimeoutMs?: number
  /** Defaults to `ASSET_BODY_TIMEOUT_MS`. Tests pass a longer one than `requestTimeoutMs`. */
  assetBodyTimeoutMs?: number
  /** The day a template dates an ADR and an RFC with. Defaults to the clock. Tests pass the day of the examples. */
  today?: () => Date
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  app.use(requestId())
  app.use(requestLogging(deps.logger))

  const timedOut = () => new HTTPException(503, { cause: problems.timeout() })
  const requestTimeout = timeout(deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, timedOut)
  const assetBodyTimeout = timeout(deps.assetBodyTimeoutMs ?? ASSET_BODY_TIMEOUT_MS, timedOut)
  app.use(async (c, next) =>
    readsAnAssetBody(c) ? assetBodyTimeout(c, next) : requestTimeout(c, next),
  )

  // The documentation page loads its script from a CDN, so it has a content
  // security policy of its own. It is registered before the general one, which
  // therefore does not apply to it. Scalar's developer tools are switched off:
  // the Hono integration shows them on localhost together with an advertisement
  // of its hosting, in front of the reference.
  app.get(
    '/docs',
    describeRoute({
      summary: 'The reference of the API',
      description:
        'This page: every operation of the API with its errors and its examples, grouped by area, read from `GET /v1/openapi.json` and drawn in the browser by Scalar. It needs no credentials. The page loads its script from a CDN, so it needs a network; the document itself does not.',
      tags: ['Meta'],
      responses: {
        200: {
          description: 'The page, as HTML. The example shows how it starts, not all of it.',
          content: { 'text/html': { schema: { type: 'string' }, example: DOCS_PAGE_START } },
        },
        ...serverProblems,
      },
    }),
    secureHeaders({
      contentSecurityPolicy: {
        scriptSrc: ["'self'", "'unsafe-inline'", DOCS_CDN],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
      },
    }),
    Scalar({
      spec: { url: '/v1/openapi.json' },
      pageTitle: 'Blueprint API',
      cdn: DOCS_CDN,
      showDeveloperTools: 'never',
    }),
  )

  app.use(secureHeaders())

  app.route('/', metaRoutes(deps))

  app.get(
    '/v1/openapi.json',
    describeRoute({
      summary: 'The OpenAPI document',
      description: 'The OpenAPI 3.1 description of this API. It needs no credentials.',
      tags: ['Meta'],
      responses: {
        200: {
          description: 'The OpenAPI document. The example shows how it starts, not all of it.',
          content: jsonContent(z.record(z.string(), z.unknown()), {
            openapi: '3.1.0',
            info: { title: 'Blueprint API', version: SERVICE_VERSION },
            paths: { '/healthz': { get: { summary: 'Liveness', responses: {} } } },
          }),
        },
        ...serverProblems,
      },
    }),
    openAPIRouteHandler(app, {
      // The default drops every path whose last segment contains a period, which would drop this one.
      excludeStaticFile: false,
      documentation: {
        openapi: '3.1.0',
        info: {
          title: 'Blueprint API',
          version: SERVICE_VERSION,
          description: API_INTRODUCTION,
        },
        // Without a server, the snippets of the page and the generated clients name no host.
        servers: [{ url: deps.publicBaseUrl }],
        tags: [...API_TAGS],
        components: { securitySchemes },
      },
    }),
  )

  // Everything under /v1 that is registered from here on needs credentials. The
  // document above stays public because it was registered first.
  app.use('/v1/*', authenticate({ auth: deps.auth, verifyPassword: deps.verifyPassword }))
  // After the credentials, so that a body nobody may send is never read, and before any route that reads one (D-02).
  // Asset upload and replace routes enforce their own limits derived from `MAX_ASSET_BYTES` right after scope checks (R1.12).
  const documentBodyLimit = bodyWithin(requestBodyLimit(deps.documentBytes))
  app.use('/v1/*', async (c, next) => (readsAnAssetBody(c) ? next() : documentBodyLimit(c, next)))
  app.route('/', whoamiRoute())
  app.route('/', clientRoutes({ auth: deps.auth }))
  app.route('/', collectionRoutes({ collections: deps.collections }))
  app.route('/', templateRoutes({ today: deps.today }))
  app.route('/', documentRoutes({ documents: deps.documents }))
  app.route('/', assetRoutes({ assets: deps.assets, assetBytes: deps.assetBytes }))
  app.route('/', jobRoutes({ jobs: deps.jobs }))
  app.route('/', searchRoutes({ search: deps.search }))
  app.route('/', auditRoutes({ audit: deps.audit }))

  // After every route of the API, so that it answers what no route did, and
  // a path of the API stays the API's (FR-P3).
  if (deps.portal !== undefined) app.use('*', portalMiddleware(deps.portal))

  app.onError((error, c) => {
    const problem = toProblem(error)
    const logger = c.get('logger') ?? deps.logger
    if (problem.status >= 500) {
      logger.error({ err: error }, problem.title)
    }
    return problemResponse(problem, { requestId: c.get('requestId'), instance: c.req.path })
  })

  app.notFound((c) =>
    problemResponse(problems.notFound('route'), {
      requestId: c.get('requestId'),
      instance: c.req.path,
    }),
  )

  return app
}
