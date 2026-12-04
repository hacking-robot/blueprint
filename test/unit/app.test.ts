import { describe, expect, test } from 'bun:test'
import { HTTPException } from 'hono/http-exception'
import { validator } from 'hono-openapi'
import { z } from 'zod'
import type { AppDeps } from '../../src/app'
import {
  problemBody,
  problemResponse,
  problems,
  problemTypes,
  toProblem,
} from '../../src/domain/problems'
import { onInvalid } from '../../src/routes/validation'
import type { ReadinessReport } from '../../src/storage/readiness'
import { createTestApp, READY, readinessWith } from '../helpers/app'

function appWith(overrides: Partial<AppDeps> = {}) {
  const { app } = createTestApp(overrides)
  // Routes that only exist to exercise the error handling.
  app.get('/boom', () => {
    throw new Error('a database password in a message that must not leave the service')
  })
  app.get('/forbidden-resource', () => {
    throw problems.notFound('document')
  })
  app.get('/slow', async () => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return new Response('late')
  })
  app.get(
    '/search',
    validator('query', z.object({ limit: z.coerce.number().int().max(200) }), onInvalid('query')),
    (c) => c.text('ok'),
  )
  return app
}

describe('the application', () => {
  test('answers liveness with the service and the request ID', async () => {
    const response = await appWith().request('/healthz')
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const requestId = response.headers.get('X-Request-Id')
    expect(requestId).toMatch(/^[\da-f-]{36}$/)
    expect(await response.json()).toEqual({
      status: 'ok',
      service: 'blueprint',
      version: '0.0.0',
      role: 'all',
      uptime_seconds: expect.any(Number),
    })
  })

  test('keeps the request ID a client sends', async () => {
    const response = await appWith().request('/healthz', {
      headers: { 'X-Request-Id': 'req_from_client' },
    })
    expect(response.headers.get('X-Request-Id')).toBe('req_from_client')
  })

  test('answers readiness with 200 when every dependency is ready', async () => {
    const response = await appWith().request('/readyz')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(READY)
  })

  test('answers readiness with 503 and the failing checks otherwise', async () => {
    const unavailable: ReadinessReport = {
      status: 'unavailable',
      checks: [
        { name: 'database', ok: true, duration_ms: 1, detail: undefined, versioning: undefined },
        {
          name: 'object store',
          ok: false,
          duration_ms: 4,
          detail: 'ECONNREFUSED',
          versioning: undefined,
        },
      ],
    }
    const response = await appWith({ readiness: readinessWith(unavailable) }).request('/readyz')
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual(unavailable)
  })

  test('sends the security headers on every response', async () => {
    const response = await appWith().request('/healthz')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  test('sends the request ID on every response', async () => {
    const response = await appWith().request('/boom')
    expect(response.headers.get('X-Request-Id')).toBeTruthy()
  })
})

describe('errors', () => {
  test('an unknown route is an RFC 9457 problem that names the request', async () => {
    const response = await appWith().request('/nothing-here')
    expect(response.status).toBe(404)
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await response.json()).toEqual({
      type: `https://blueprint.example/problems/${problemTypes.notFound}`,
      title: 'Not found',
      status: 404,
      detail: 'No route exists at this path or identifier.',
      instance: '/nothing-here',
      request_id: response.headers.get('X-Request-Id'),
    })
  })

  test('a problem a handler raises keeps its status and type', async () => {
    const response = await appWith().request('/forbidden-resource')
    expect(response.status).toBe(404)
    const body = (await response.json()) as { type: string; detail: string }
    expect(body.type).toBe(`https://blueprint.example/problems/${problemTypes.notFound}`)
    expect(body.detail).toBe('No document exists at this path or identifier.')
  })

  test('an unexpected error becomes an internal problem that hides the message', async () => {
    const response = await appWith().request('/boom')
    expect(response.status).toBe(500)
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    const text = await response.text()
    expect(text).toContain(`"type":"https://blueprint.example/problems/${problemTypes.internal}"`)
    expect(text).not.toContain('database password')
  })

  test('a request that exceeds the timeout is answered with 503', async () => {
    const response = await appWith({ requestTimeoutMs: 50 }).request('/slow')
    expect(response.status).toBe(503)
    const body = (await response.json()) as { type: string }
    expect(body.type).toBe(`https://blueprint.example/problems/${problemTypes.timeout}`)
  }, 5_000)

  test('a request that fails validation lists every field, as problem details', async () => {
    const response = await appWith().request('/search?limit=lots&other=1')
    expect(response.status).toBe(400)
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    const body = (await response.json()) as {
      type: string
      request_id: string
      errors: { path: string; message: string }[]
    }
    expect(body.type).toBe(`https://blueprint.example/problems/${problemTypes.requestValidation}`)
    expect(body.errors).toEqual([{ path: 'query.limit', message: expect.any(String) }])
    expect(response.headers.get('X-Request-Id')).toBe(body.request_id)
  })

  test('a valid request reaches its handler', async () => {
    const response = await appWith().request('/search?limit=50')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
  })

  test('toProblem passes a Problem through and turns the rest into internal problems', () => {
    const problem = problems.validation(
      [{ path: 'title', message: 'Required' }],
      'The header is not valid',
    )
    expect(toProblem(problem)).toBe(problem)
    expect(toProblem(new Error('unexpected'))).toMatchObject({
      status: 500,
      type: problemTypes.internal,
    })
    expect(toProblem(new HTTPException(503, { cause: problem }))).toBe(problem)
    expect(problemResponse(problem, { requestId: 'req_1' }).status).toBe(422)
    expect(problemBody(problem, { requestId: 'req_1' })).toEqual({
      type: 'https://blueprint.example/problems/validation',
      title: 'Validation failed',
      status: 422,
      detail: 'The header is not valid',
      request_id: 'req_1',
      errors: [{ path: 'title', message: 'Required' }],
    })
  })
})

describe('the documentation routes', () => {
  test('the documentation page has a policy that allows its pinned script only', async () => {
    const response = await appWith().request('/docs')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/html')
    const policy = response.headers.get('Content-Security-Policy') ?? ''
    expect(policy).toContain(
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.85.0",
    )
    expect(policy).not.toContain('https://cdn.jsdelivr.net/npm/@scalar/api-reference;')
    expect(policy).not.toMatch(/script-src[^;]*\*/)
  })

  test('the reference page switches off the developer tools of Scalar, which open it with an advertisement', async () => {
    const html = await (await appWith().request('/docs')).text()
    expect(html).toContain('"showDeveloperTools": "never"')
  })

  test('the page of the reference stands under the request timeout, as its 503 says', () => {
    // The page is drawn in the browser from a script a CDN serves: its request is answered at
    // once, so the timeout cannot be seen on it. What can be held is the order of the handlers:
    // a middleware guards the routes registered after it, and the page is registered early,
    // before the general security headers, since it has a policy of its own.
    const { app } = createTestApp()
    const guardsOf = (path: string) => {
      const route = app.routes.findIndex((r) => r.method === 'GET' && r.path === path)
      if (route === -1) throw new Error(`No route ${path}`)
      return app.routes
        .slice(0, route)
        .filter((r) => r.method === 'ALL' && r.path === '/*')
        .map((r) => r.handler)
    }
    const ofThePage = guardsOf('/docs')
    const ofLiveness = guardsOf('/healthz')
    // Liveness is a route like any other. The one middleware it has and the page has not is the general security headers.
    expect(ofLiveness.filter((handler) => !ofThePage.includes(handler)).map((h) => h.name)).toEqual(
      ['secureHeaders'],
    )
    // And the page is guarded by more than the request ID and the request log: by the timeout too.
    expect(ofThePage.length).toBeGreaterThan(2)
  })

  test('the document names the public address of the service as its server', async () => {
    const { app } = createTestApp({ publicBaseUrl: 'https://blueprint.example' })
    const document = (await (await app.request('/v1/openapi.json')).json()) as { servers: unknown }
    expect(document.servers).toEqual([{ url: 'https://blueprint.example' }])
  })

  test('publishes an OpenAPI 3.1 document that covers every route', async () => {
    // The application without the routes this file adds to exercise error handling.
    const response = await createTestApp().app.request('/v1/openapi.json')
    expect(response.status).toBe(200)
    const document = (await response.json()) as {
      openapi: string
      info: { title: string; version: string }
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>
      components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> }
    }
    expect(document.openapi).toBe('3.1.0')
    expect(document.info.title).toBe('Blueprint API')
    expect(Object.keys(document.paths).sort()).toEqual(
      [
        // The page of the reference is a route of the API too (prd.md, section 9, Meta).
        '/docs',
        '/healthz',
        '/readyz',
        '/v1/assets/{id}/restore',
        '/v1/audit',
        '/v1/clients',
        '/v1/clients/{id}',
        '/v1/jobs',
        '/v1/jobs/{id}',
        '/v1/jobs/{id}/retry',
        '/v1/collections',
        '/v1/collections/{kind}/{slug}',
        '/v1/documents',
        '/v1/documents/folders',
        '/v1/documents/{id}',
        '/v1/documents/{id}/assets',
        '/v1/documents/{id}/assets/{name}',
        '/v1/documents/{id}/assets/{name}/versions',
        '/v1/documents/{id}/assets/{name}/versions/{n}',
        '/v1/documents/{id}/content',
        '/v1/documents/{id}/links',
        '/v1/documents/{id}/restore',
        '/v1/documents/{id}/revert',
        '/v1/documents/{id}/versions',
        '/v1/documents/{id}/versions/{n}',
        '/v1/documents/{id}/versions/{n}/content',
        '/v1/openapi.json',
        '/v1/resolve',
        '/v1/search',
        '/v1/templates/{type}',
        '/v1/whoami',
      ].sort(),
    )
    expect(document.paths['/readyz']?.get?.responses['503']).toBeDefined()
    expect(Object.keys(document.components.schemas).sort()).toEqual(
      [
        'Asset',
        'AssetList',
        'AssetVersion',
        'AssetVersionList',
        'AuditEvent',
        'AuditList',
        'Client',
        'ClientList',
        'Collection',
        'CollectionList',
        'CreateClientRequest',
        'CreateCollectionRequest',
        'CreateDocumentRequest',
        'CreatedClient',
        'Document',
        'DocumentLink',
        'DocumentLinks',
        'DocumentList',
        'FolderList',
        'HeaderIssue',
        'Health',
        'Job',
        'JobList',
        'ListedDocument',
        'ListedFolder',
        'Principal',
        'Problem',
        'Readiness',
        'RenameAssetRequest',
        'ReplaceContentRequest',
        'ResolvedDocument',
        'RestoreAssetRequest',
        'RestoreDocumentRequest',
        'RevertDocumentRequest',
        'SearchResponse',
        'SearchResult',
        'SearchSnippet',
        'SingleAsset',
        'SingleCollection',
        'SingleDocument',
        'SingleVersion',
        'UpdateCollectionRequest',
        'UpdateDocumentRequest',
        'UploadedAssets',
        'Version',
        'VersionList',
        'VersionSummary',
        'WrittenDocument',
      ].sort(),
    )
    expect(Object.keys(document.components.securitySchemes).sort()).toEqual([
      'basicAuth',
      'bearerAuth',
    ])
  })
})
