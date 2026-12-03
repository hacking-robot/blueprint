import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { type AppDeps, createApp } from '../../src/app'
import { newId } from '../../src/domain/ids'
import { EXAMPLES } from '../../src/routes/openapi'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { createAuthService } from '../../src/services/auth/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { sha256Hex } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { insertAsset, insertAssetVersion, softDeleteAsset } from '../../src/storage/db/assets'
import { runMigrations } from '../../src/storage/db/migrate'
import type { ReadinessReport } from '../../src/storage/readiness'
import {
  ASSET_BYTES,
  DOCUMENT_BYTES,
  HUMANS,
  PUBLIC_BASE_URL,
  READY,
  RETENTION_DELETED_DAYS,
} from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'
import { fits, type Operation } from '../helpers/reference'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** The file of the example of a refused header: its status, on the seventh line, is none of the statuses of a document. */
const REFUSED_HEADER_FILE = [
  '---',
  'schema_version: 1',
  'title: Checkout',
  'type: prd',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'status: blessed',
  'prd:',
  '  priority: P1',
  '---',
  '',
  '# Checkout',
  '',
].join('\n')

/** An error the reference documents, and the request that gets it. */
interface Documented {
  name: string
  path: string
  method: string
  status: number
  /** The name of the example asked for, where a status has one per reason. */
  named?: string
  // What `app.request` answers: a response, or the promise of one.
  request: () => Response | Promise<Response>
}

/**
 * The error examples of the reference are the answers of the service (R1.D2).
 * The stand-ins of the contract tests answer with other words on some routes,
 * so each example is held here to what the service answers the request it
 * describes, on every field but the identifier of the request.
 */
describe('the error examples of the reference, against the service', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let app: ReturnType<typeof createApp>
  let whole: Json
  const logger = pino({ level: 'silent' })
  const human = basicCredentials('alice', HUMANS.alice)
  /** An asset of the document of the examples that is deleted, as the example of a restoring needs one. */
  let deletedAssetId = ''
  let reader = ''
  let writer = ''

  /** The service with its real stores. */
  const build = (overrides: Partial<AppDeps> = {}) =>
    createApp({
      role: 'all',
      logger,
      readiness: { check: async () => READY },
      auth: createAuthService({ database, logger }),
      collections: createCollectionService({ database }),
      documents: createDocumentService({
        database,
        blobs,
        documentBytes: DOCUMENT_BYTES,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        publicBaseUrl: PUBLIC_BASE_URL,
        logger,
      }),
      assets: createAssetService({
        database,
        blobs,
        assetBytes: ASSET_BYTES,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        logger,
      }),
      jobs: createJobService({ database }),
      search: createSearchService({ database }),
      audit: createAuditService({ database }),
      documentBytes: DOCUMENT_BYTES,
      assetBytes: ASSET_BYTES,
      verifyPassword: (name, password) => name === 'alice' && password === HUMANS.alice,
      publicBaseUrl: PUBLIC_BASE_URL,
      ...overrides,
    })

  /** The example the reference documents for an error of an operation. */
  const documented = (error: { path: string; method: string; status: number; named?: string }) => {
    const paths = (whole as unknown as { paths: Record<string, Record<string, Operation>> }).paths
    const media =
      paths[error.path]?.[error.method]?.responses?.[String(error.status)]?.content?.[
        'application/problem+json'
      ]
    if (media === undefined) {
      throw new Error(`No ${error.status} example for ${error.method.toUpperCase()} ${error.path}`)
    }
    const named =
      error.named === undefined
        ? undefined
        : (media.examples as Record<string, { value: Json }> | undefined)?.[error.named]?.value
    const found = named ?? media.example
    if (found === undefined || found === null) {
      throw new Error(
        `No example of the ${error.status} of ${error.method.toUpperCase()} ${error.path}`,
      )
    }
    return found
  }

  /** What the answer and the example both hold, to be compared: every field but the identifier of the request, which is the request's own, and the instance, which is its path. */
  const comparable = (body: Json): Json => {
    const {
      request_id: _requestId,
      instance: _instance,
      ...rest
    } = body as {
      request_id: Json
      instance?: Json
    }
    return rest as Json
  }

  const json = (
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      headers: { Authorization: human, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  beforeAll(async () => {
    ;[container, store] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    database = createDatabase(container.getConnectionUri(), logger)
    await runMigrations(database.pool)
    blobs = new S3BlobStore({
      client: createS3Client({
        endpoint: store.endpoint,
        region: LOCAL_S3_REGION,
        accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
        secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        forcePathStyle: true,
        checksumMode: 'WHEN_SUPPORTED',
      }),
      bucket: 'blueprint-reference',
      region: LOCAL_S3_REGION,
      logger,
    })
    await blobs.ensureBucket()
    app = build()
    whole = (await (await app.request('/v1/openapi.json')).json()) as Json

    // The collection of the examples.
    const collection = await json('POST', '/v1/collections', EXAMPLES.createCollection)
    expect(collection.status).toBe(201)
    // The document of the examples, under the id the examples name, since its ETag is in them: a header may choose the id.
    const created = await json('POST', '/v1/documents', {
      path: 'applications/checkout/prd/checkout-v2.md',
      content: EXAMPLES.createDocument.request.content.replace(
        'schema_version: 1\n',
        `schema_version: 1\nid: ${EXAMPLES.document.id}\n`,
      ),
    })
    expect(created.status, await created.text()).toBe(201)
    // The clients of the requests: the example of the 403 for a scope shows a client that holds docs:read alone.
    const pipeline = await json('POST', '/v1/clients', EXAMPLES.request)
    expect(pipeline.status).toBe(201)
    const asReader = await json('POST', '/v1/clients', { name: 'reader', scopes: ['docs:read'] })
    expect(asReader.status).toBe(201)
    reader = ((await asReader.json()) as { token: string }).token
    const asWriter = await json('POST', '/v1/clients', { name: 'writer', scopes: ['docs:write'] })
    expect(asWriter.status).toBe(201)
    writer = ((await asWriter.json()) as { token: string }).token
    // The asset of the examples under the id and the name the examples name, and one that is deleted.
    const bytes = new TextEncoder().encode(EXAMPLES.assetContent)
    const sha256 = sha256Hex(bytes)
    deletedAssetId = newId()
    const now = new Date()
    await database.db.transaction(async (tx) => {
      const seeded: [string, string][] = [
        [EXAMPLES.asset.id, EXAMPLES.asset.name],
        [deletedAssetId, 'deleted.svg'],
      ]
      for (const [id, name] of seeded) {
        await insertAsset(tx, {
          id,
          documentId: EXAMPLES.document.id,
          name,
          contentType: 'image/svg+xml',
          currentVersion: 1,
          sha256,
          sizeBytes: bytes.byteLength,
          createdAt: now,
          updatedAt: now,
        })
        await insertAssetVersion(tx, {
          assetId: id,
          version: 1,
          sha256,
          sizeBytes: bytes.byteLength,
          contentType: 'image/svg+xml',
          author: 'alice',
          authorClientId: null,
          createdAt: now,
        })
      }
      expect(await softDeleteAsset(tx, deletedAssetId, now)).toBe(true)
    })
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await Promise.all([container.stop(), store.stop()])
  }, 60_000)

  test('each example is the answer of the service to the request it describes, field for field', async () => {
    const document = `/v1/documents/${EXAMPLES.document.id}`
    const asset = `/v1/documents/${EXAMPLES.document.id}/assets/${EXAMPLES.asset.name}`
    const upload = () => {
      const form = new FormData()
      form.append('files', new File(['#!/bin/sh\necho hi\n'], 'deploy.sh', { type: 'text/plain' }))
      return app.request(`/v1/documents/${EXAMPLES.document.id}/assets`, {
        method: 'POST',
        headers: { Authorization: human },
        body: form,
      })
    }
    const errors: Documented[] = [
      {
        name: '401 without credentials',
        path: '/v1/whoami',
        method: 'get',
        status: 401,
        request: () => app.request('/v1/whoami'),
      },
      {
        name: '403 for a scope the client does not hold',
        path: '/v1/clients',
        method: 'get',
        status: 403,
        request: () =>
          app.request('/v1/clients', { headers: { Authorization: `Bearer ${reader}` } }),
      },
      {
        name: '403 for an approval by a service client',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 403,
        named: 'approvalByAServiceClient',
        request: () =>
          app.request(document, {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${writer}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ header: { status: 'approved' } }),
          }),
      },
      {
        name: '400 for a query that does not match the schema',
        path: '/v1/documents',
        method: 'get',
        status: 400,
        request: () =>
          app.request('/v1/documents?limit=notanumber', { headers: { Authorization: human } }),
      },
      {
        name: '404 for a document that is not there',
        path: '/v1/documents/{id}',
        method: 'get',
        status: 404,
        request: () =>
          app.request('/v1/documents/01a228c3-b808-7e41-9a6b-000000000000', {
            headers: { Authorization: human },
          }),
      },
      {
        name: '409 for a client created a second time',
        path: '/v1/clients',
        method: 'post',
        status: 409,
        request: () => json('POST', '/v1/clients', EXAMPLES.request),
      },
      {
        name: '412 for an If-Match of another revision',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 412,
        request: () =>
          json(
            'PATCH',
            document,
            { header: { milestone: 'v2.2' } },
            { 'If-Match': 'no-such-etag' },
          ),
      },
      {
        name: '415 for a body that is not JSON',
        path: '/v1/clients',
        method: 'post',
        status: 415,
        request: () =>
          app.request('/v1/clients', {
            method: 'POST',
            headers: { Authorization: human, 'Content-Type': 'text/plain' },
            body: 'hello',
          }),
      },
      {
        name: '422 for a header refused in a file',
        path: '/v1/documents',
        method: 'post',
        status: 422,
        request: () =>
          json('POST', '/v1/documents', {
            path: 'applications/checkout/prd/refused.md',
            content: REFUSED_HEADER_FILE,
          }),
      },
      {
        name: '422 for a change of the header that names another collection',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 422,
        request: () => json('PATCH', document, { header: { collection: 'applications/ledger' } }),
      },
      {
        name: '422 for an uploaded file that is refused',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 422,
        request: upload,
      },
      {
        name: '422 for a name that is refused',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'patch',
        status: 422,
        named: 'refusedName',
        request: () => json('PATCH', asset, { name: 'notes.html' }),
      },
      {
        name: '422 for the name a restoring sends, which is refused',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 422,
        request: () => json('POST', `/v1/assets/${deletedAssetId}/restore`, { name: 'notes.html' }),
      },
      {
        name: '412 for an If-Match of another asset version',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'delete',
        status: 412,
        request: () =>
          app.request(asset, {
            method: 'DELETE',
            headers: { Authorization: human, 'If-Match': 'no-such-etag' },
          }),
      },
    ]
    expect(errors.map((error) => error.status).sort((a, b) => a - b)).toEqual([
      400, 401, 403, 403, 404, 409, 412, 412, 415, 422, 422, 422, 422, 422,
    ])
    for (const error of errors) {
      const res = await error.request()
      expect(res.status, error.name).toBe(error.status)
      const body = (await res.json()) as Json
      const example = documented(error)
      expect(res.headers.get('content-type'), error.name).toContain('application/problem+json')
      expect(res.headers.get('x-request-id'), error.name).toBe(
        (body as { request_id: string }).request_id,
      )
      expect(comparable(body), error.name).toEqual(comparable(example))
    }
  })

  test('the 413 says the limit of the service, which the reference leaves open', async () => {
    // A document may be 1 KiB here, so the body of a request may be 137,200 bytes: the body is over that.
    const tiny = build({ documentBytes: 1024 })
    const res = await tiny.request('/v1/clients', {
      method: 'POST',
      headers: { Authorization: human, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'too-big', scopes: ['docs:read'], pad: 'a'.repeat(200_000) }),
    })
    expect(res.status).toBe(413)
    const body = comparable((await res.json()) as Json) as { detail: string }
    const example = comparable(
      documented({ path: '/v1/clients', method: 'post', status: 413 }),
    ) as { detail: string }
    // The service names its limit; the reference, where the limit is a setting, does not.
    expect(body.detail).toMatch(/^The request body is larger than the \d+ bytes the service reads$/)
    expect(example.detail).toBe('The request body is larger than the limit the service reads.')
    const { detail: _answered, ...answered } = body
    const { detail: _shown, ...shown } = example
    expect(answered).toEqual(shown)
  })

  test('the 500 of a readiness that throws, the 503 of one that is too slow, and the 503 of one that is not ready', async () => {
    const check = (readiness: AppDeps['readiness'], requestTimeoutMs?: number) => {
      const other = build({
        readiness,
        ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      })
      return other.request('/readyz')
    }
    const broken = await check({
      check: async () => {
        throw new Error('boom')
      },
    })
    expect(broken.status).toBe(500)
    expect(comparable((await broken.json()) as Json)).toEqual(
      comparable(documented({ path: '/readyz', method: 'get', status: 500 })),
    )

    const slow = await check(
      {
        check: () => new Promise((resolve) => setTimeout(() => resolve(READY), 200)),
      },
      25,
    )
    expect(slow.status).toBe(503)
    expect(slow.headers.get('content-type')).toContain('application/problem+json')
    expect(comparable((await slow.json()) as Json)).toEqual(
      comparable(documented({ path: '/readyz', method: 'get', status: 503 })),
    )

    const report: ReadinessReport = {
      status: 'unavailable',
      checks: [
        {
          name: 'database',
          ok: false,
          duration_ms: 1,
          detail: 'down',
          versioning: undefined,
          waiting_seconds: undefined,
        },
      ],
    }
    const down = await check({ check: async () => report })
    expect(down.status).toBe(503)
    expect(down.headers.get('content-type')).toContain('application/json')
    const paths = (whole as unknown as { paths: Record<string, Record<string, Operation>> }).paths
    const media = paths['/readyz']?.get?.responses?.['503']?.content?.['application/json']
    if (media === undefined) throw new Error('No JSON example of the 503 of /readyz')
    expect(fits(media.example ?? null, (await down.json()) as Json)).toEqual([])
  })
})
