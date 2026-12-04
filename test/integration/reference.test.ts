import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { type AppDeps, createApp } from '../../src/app'
import { newId } from '../../src/domain/ids'
import { ARCHIVED_COLLECTION, DELETED_LONG_AGO, EXAMPLES } from '../../src/routes/openapi'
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
import { hostileFiles, pdfFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'
import { addressOf, exampleOf, fits, type Operation } from '../helpers/reference'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** A well-formed identifier that no document, client or job has. */
const UNKNOWN_UUID = '01a228c3-b808-7e41-9a6b-000000000000'
/** A version no document of the test has. */
const NO_SUCH_VERSION = 999_999
/** Values that fail the schema of the parameter they are sent as. */
const BAD_PATH_VALUE: Record<string, string> = { id: 'not-a-uuid', kind: 'widgets', type: 'memo' }
const BAD_QUERY_VALUE: Record<string, string> = {
  limit: 'notanumber',
  kind: 'widgets',
  reference: '',
}
/** Bodies that fail the schema of the route, for the routes whose example of the 400 is about the body. */
const BAD_BODY: Record<string, unknown> = {
  'POST /v1/clients': { name: 'empty', scopes: [] },
  'POST /v1/collections': { ...EXAMPLES.createCollection, kind: 'widget' },
  'POST /v1/documents': { path: 'checkout.md', content: '# hi' },
}
/** What the service says of a body over a limit: the reference leaves the limit open. */
const TOO_LARGE =
  /^(The request body is larger than the \d+ bytes the service reads|The asset ".*" is \d+ bytes, and an asset may be at most \d+ bytes)$/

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

/** The file of a document as lines write a header: its first and third version. */
const BLOCK_HEADER_V1 = [
  '---',
  'schema_version: 1',
  'title: Flow',
  'type: prd',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'prd:',
  '  priority: P1',
  '---',
  '',
  '# Flow v1',
  '',
].join('\n')
const BLOCK_HEADER_V3 = BLOCK_HEADER_V1.replace('# Flow v1', '# Flow v3')
/** The file of the examples, naming a collection that does not exist. */
const IN_A_COLLECTION_THAT_IS_NOT = EXAMPLES.createDocument.request.content.replace(
  'collection: applications/checkout',
  'collection: applications/ledger',
)
/** The file of the examples, naming the collection that is archived. */
const IN_THE_ARCHIVED_COLLECTION = EXAMPLES.createDocument.request.content.replace(
  'collection: applications/checkout',
  `collection: ${ARCHIVED_COLLECTION}`,
)
/** The collection that is archived in the examples: the generation before the collection of the examples. */
const RETIRED_COLLECTION = {
  kind: 'application',
  slug: 'checkout-v1',
  name: 'Checkout v1',
  description: 'The first generation of the checkout service, replaced by Checkout.',
  owners: ['payments-platform'],
  default_classification: 'confidential',
  labels: { team: 'payments' },
}
/** A collection that is active in the examples, beside the one of the examples: a document moves from one to the other. */
const PAYMENTS_COLLECTION = {
  kind: 'application',
  slug: 'payments',
  name: 'Payments',
  description: 'The payments platform.',
  owners: ['payments-platform'],
  default_classification: 'confidential',
  labels: { team: 'payments' },
}
/** The time the examples name, as the rows of the test are set to it. */
const LONG_AGO = new Date(DELETED_LONG_AGO)
/** A service token of the shape the service reads, which no client has: the credentials are not recognised. */
const NO_SUCH_TOKEN = `bp_${'0'.repeat(43)}`
/**
 * The file of a document as a header is written in one collection in braces.
 * No line can be added to a header written this way, so it is accepted only with the fields the service owns in it: a replacement may send them.
 */
const inBraces = (id: string, created: string, updated: string, title = 'Flow'): string =>
  `---\n{ schema_version: 1, title: ${title}, type: prd, collection: applications/checkout, owners: [payments-platform], prd: { priority: P1 }, id: ${id}, created: ${created}, updated: ${updated}, revision: 1 }\n---\n\n# ${title}\n`
/** A file that names its collection through an anchor that another field uses: the collection cannot be changed where it stands. */
const ANCHORED_HEADER = [
  '---',
  'schema_version: 1',
  'title: Reconcile payments',
  'type: prd',
  'collection: &home applications/checkout',
  'owners: [payments-platform]',
  'prd:',
  '  priority: P1',
  '  applications: [*home]',
  '---',
  '',
  '# Reconcile payments',
  '',
].join('\n')
/** A document whose file is read from its bytes: a PDF deck of the collection of the examples, with its header as JSON. */
const DECK = {
  path: 'applications/checkout/slides/checkout-flow.pdf',
  header: JSON.stringify({
    title: 'The flow of the checkout',
    type: 'guide',
    collection: 'applications/checkout',
    owners: ['payments-platform'],
    guide: { applies_to: ['applications/checkout'] },
  }),
}

/** An error the reference documents, on the operation that gives it. */
interface Keyed {
  path: string
  method: string
  status: number
  /** The name of the example asked for, where a status has one per reason. */
  named?: string
}

/** An error the reference documents, and the request that gets it. */
interface Documented extends Keyed {
  name: string
  /** The answer differs from the example in this field alone, which is checked apart: the 413 names the limit of the service, and the reference leaves it open. */
  withoutDetail?: boolean
  /** For an answer that names a row of the test where the example names the document or the asset of the examples: it puts the name of the example in the place of the other. */
  normalize?: (value: Json) => Json
  // What `app.request` answers: a response, or the promise of one.
  request: () => Response | Promise<Response>
}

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
  /** An asset deleted past the retention, and one whose document is deleted. */
  let expiredAssetId = ''
  let orphanAssetId = ''
  let deletedDocId = ''
  /** A document deleted past the retention, and one that is deleted with an asset of its own. */
  let expiredDocId = ''
  let nightlyDocId = ''
  let movedDocId = ''
  let flowDocId = ''
  /** A document whose header is written in one collection in braces. */
  let bracedDocId = ''
  /** A document that changed collection since its first version, whose file cannot take the change. */
  let anchoredDocId = ''
  /** A document whose file is read from its bytes. */
  let deckId = ''
  let pendingJobId = ''
  let reader = ''
  let writer = ''
  /** A service client for a set of scopes the examples name, by the scopes joined, as the promise of its token. */
  const tokens = new Map<string, Promise<string>>()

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

  /** A service client that holds exactly these scopes: one is made for a set that has none yet. */
  const clientHolding = (held: readonly string[]): Promise<string> => {
    const key = held.join(',')
    let token = tokens.get(key)
    if (token === undefined) {
      token = (async () => {
        const res = await json('POST', '/v1/clients', {
          name: `holds-${tokens.size + 1}`,
          scopes: [...held],
        })
        const text = await res.text()
        expect(res.status, text).toBe(201)
        return (JSON.parse(text) as { token: string }).token
      })()
      tokens.set(key, token)
    }
    return token
  }

  /** The operation of the document an error belongs to. */
  const operationOf = (error: Keyed): Operation => {
    const paths = (whole as unknown as { paths: Record<string, Record<string, Operation>> }).paths
    const operation = paths[error.path]?.[error.method]
    if (operation === undefined) {
      throw new Error(`No ${error.method.toUpperCase()} ${error.path} in the document`)
    }
    return operation
  }

  /** The example the reference documents for an error of an operation. */
  const documented = (error: Keyed) => {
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

  /** A request in multipart, as a person makes it: each part a text or a file. */
  const multipartOf = (
    method: string,
    path: string,
    parts: Record<string, string | File>,
    headers: Record<string, string> = {},
  ) => {
    const form = new FormData()
    for (const [name, value] of Object.entries(parts)) form.append(name, value)
    return app.request(path, {
      method,
      headers: { Authorization: human, ...headers },
      body: form,
    })
  }

  /** A request without a body, as a person makes it. */
  const bare = (method: string, path: string) =>
    app.request(path, { method, headers: { Authorization: human } })

  /** The identifier of the document a creation answers. */
  const idOf = async (res: Response) => {
    const text = await res.text()
    expect(res.status, text).toBe(201)
    return (JSON.parse(text) as { document: { id: string } }).document.id
  }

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
    // A document created and deleted at the path of the examples before the live document takes it,
    // so restoring it collides with `EXAMPLES.document.id` verbatim.
    const prior = await json('POST', '/v1/documents', {
      path: 'applications/checkout/prd/checkout-v2.md',
      content: EXAMPLES.createDocument.request.content,
    })
    const priorText = await prior.text()
    expect(prior.status, priorText).toBe(201)
    deletedDocId = (JSON.parse(priorText) as { document: { id: string } }).document.id
    expect(
      (
        await app.request(`/v1/documents/${deletedDocId}`, {
          method: 'DELETE',
          headers: { Authorization: human },
        })
      ).status,
    ).toBe(204)
    // The document of the examples, under the id the examples name, since its ETag is in them: a header may choose the id.
    const created = await json('POST', '/v1/documents', {
      path: 'applications/checkout/prd/checkout-v2.md',
      content: EXAMPLES.createDocument.request.content.replace(
        'schema_version: 1\n',
        `schema_version: 1\nid: ${EXAMPLES.document.id}\n`,
      ),
    })
    expect(created.status, await created.text()).toBe(201)
    // A second live document, for testing a move onto the taken path of the examples.
    const second = await json('POST', '/v1/documents', {
      path: 'applications/checkout/prd/other.md',
      content: EXAMPLES.createDocument.request.content,
    })
    const secondText = await second.text()
    expect(second.status, secondText).toBe(201)
    movedDocId = (JSON.parse(secondText) as { document: { id: string } }).document.id
    // A document whose v2 has a flow-style YAML header and v3 has a block header, for revert 422.
    const flow = await json('POST', '/v1/documents', {
      path: 'applications/checkout/prd/flow.md',
      content: BLOCK_HEADER_V1,
    })
    const flowText = await flow.text()
    expect(flow.status, flowText).toBe(201)
    const flowDoc = (
      JSON.parse(flowText) as {
        document: { id: string; header: { created: string; updated: string } }
      }
    ).document
    flowDocId = flowDoc.id
    const bracesV2 = `---\n{ schema_version: 1, title: Flow, type: prd, collection: applications/checkout, owners: [payments-platform], prd: { priority: P1 }, id: ${flowDocId}, created: ${flowDoc.header.created}, updated: ${flowDoc.header.updated}, revision: 1 }\n---\n\n# Flow v2\n`
    expect(
      (await json('PUT', `/v1/documents/${flowDocId}/content`, { content: bracesV2 })).status,
    ).toBe(200)
    expect(
      (await json('PUT', `/v1/documents/${flowDocId}/content`, { content: BLOCK_HEADER_V3 }))
        .status,
    ).toBe(200)
    // The pending index job enqueued by creating the document of the examples, for retry 409.
    const jobsRes = await app.request(`/v1/jobs?document_id=${EXAMPLES.document.id}`, {
      headers: { Authorization: human },
    })
    expect(jobsRes.status).toBe(200)
    pendingJobId = ((await jobsRes.json()) as { jobs: { id: string }[] }).jobs[0]?.id ?? ''
    expect(pendingJobId).not.toBe('')
    // The clients of the requests: the example of the 403 for a scope shows a client that holds docs:read alone.
    const pipeline = await json('POST', '/v1/clients', EXAMPLES.request)
    expect(pipeline.status).toBe(201)
    const asReader = await json('POST', '/v1/clients', { name: 'reader', scopes: ['docs:read'] })
    expect(asReader.status).toBe(201)
    const asReaderText = await asReader.text()
    expect(asReader.status, asReaderText).toBe(201)
    reader = (JSON.parse(asReaderText) as { token: string }).token
    const asWriter = await json('POST', '/v1/clients', { name: 'writer', scopes: ['docs:write'] })
    const asWriterText = await asWriter.text()
    expect(asWriter.status, asWriterText).toBe(201)
    writer = (JSON.parse(asWriterText) as { token: string }).token
    tokens.set('docs:read', Promise.resolve(reader))
    tokens.set('docs:write', Promise.resolve(writer))
    // A collection that is archived: its slug stays taken, and it takes no document. And one that is active, beside the collection of the examples, for a document that changes collection.
    expect((await json('POST', '/v1/collections', RETIRED_COLLECTION)).status).toBe(201)
    expect((await bare('DELETE', `/v1/collections/${ARCHIVED_COLLECTION}`)).status).toBe(204)
    expect((await json('POST', '/v1/collections', PAYMENTS_COLLECTION)).status).toBe(201)
    /** The file of the examples under another title. */
    const story = (title: string) =>
      EXAMPLES.createDocument.request.content.replace(
        'title: Checkout v2: asynchronous payment reconciliation',
        `title: ${title}`,
      )
    // A document deleted long enough ago that it can no longer be brought back: at the time the examples name.
    expiredDocId = await idOf(
      await json('POST', '/v1/documents', {
        path: 'applications/checkout/prd/sunset-legacy-checkout.md',
        content: story('Sunset the legacy checkout'),
      }),
    )
    expect((await bare('DELETE', `/v1/documents/${expiredDocId}`)).status).toBe(204)
    await database.pool.query('update documents set deleted_at = $1::timestamptz where id = $2', [
      DELETED_LONG_AGO,
      expiredDocId,
    ])
    // A document that is deleted with an asset of its own, which cannot come back before it does.
    nightlyDocId = await idOf(
      await json('POST', '/v1/documents', {
        path: 'applications/checkout/runbooks/nightly-reconciliation.md',
        content: story('Nightly reconciliation'),
      }),
    )
    // A document whose header is written in one collection in braces: a change cannot add a field to it.
    bracedDocId = await idOf(
      await json('POST', '/v1/documents', {
        path: 'applications/checkout/prd/reconcile.md',
        content: BLOCK_HEADER_V1,
      }),
    )
    const braced = (await (await bare('GET', `/v1/documents/${bracedDocId}`)).json()) as {
      document: { header: { created: string; updated: string } }
    }
    expect(
      (
        await json('PUT', `/v1/documents/${bracedDocId}/content`, {
          content: inBraces(
            bracedDocId,
            braced.document.header.created,
            braced.document.header.updated,
          ),
        })
      ).status,
    ).toBe(200)
    // A document whose first version names its collection through an anchor that another field uses, and which has changed collection since: the anchor stops a revert.
    anchoredDocId = await idOf(
      await json('POST', '/v1/documents', {
        path: 'applications/checkout/prd/reconcile-payments.md',
        content: ANCHORED_HEADER,
      }),
    )
    expect(
      (
        await json('PUT', `/v1/documents/${anchoredDocId}/content`, {
          content: BLOCK_HEADER_V1,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await json('PATCH', `/v1/documents/${anchoredDocId}`, {
          path: 'applications/payments/prd/reconcile-payments.md',
        })
      ).status,
    ).toBe(200)
    // A document whose file is read from its bytes.
    deckId = await idOf(
      await multipartOf('POST', '/v1/documents', {
        path: DECK.path,
        header: DECK.header,
        file: new File([pdfFile()], 'checkout-flow.pdf', { type: 'application/pdf' }),
      }),
    )
    // The asset of the examples under the id and the name the examples name, a second live asset for
    // rename 409, and a deleted asset with the same name so restoring it collides with `EXAMPLES.asset.id`.
    const bytes = new TextEncoder().encode(EXAMPLES.assetContent)
    const sha256 = sha256Hex(bytes)
    deletedAssetId = newId()
    expiredAssetId = newId()
    orphanAssetId = newId()
    const otherAssetId = newId()
    const now = new Date()
    await database.db.transaction(async (tx) => {
      /** An asset at its first version, deleted where a time of deletion is given. */
      const seedAsset = async (id: string, documentId: string, name: string, deletedAt?: Date) => {
        const at = deletedAt ?? now
        await insertAsset(tx, {
          id,
          documentId,
          name,
          contentType: 'image/svg+xml',
          currentVersion: 1,
          sha256,
          sizeBytes: bytes.byteLength,
          createdAt: at,
          updatedAt: at,
        })
        await insertAssetVersion(tx, {
          assetId: id,
          version: 1,
          sha256,
          sizeBytes: bytes.byteLength,
          contentType: 'image/svg+xml',
          author: 'alice',
          authorClientId: null,
          createdAt: at,
        })
        if (deletedAt !== undefined) expect(await softDeleteAsset(tx, id, deletedAt)).toBe(true)
      }
      // Seed and soft-delete the deleted asset first so the live asset can reuse `EXAMPLES.asset.name`.
      await seedAsset(deletedAssetId, EXAMPLES.document.id, EXAMPLES.asset.name, now)
      await seedAsset(EXAMPLES.asset.id, EXAMPLES.document.id, EXAMPLES.asset.name)
      await seedAsset(otherAssetId, EXAMPLES.document.id, 'other.svg')
      // An asset deleted past the retention, and one whose document is deleted.
      await seedAsset(expiredAssetId, EXAMPLES.document.id, 'checkout-flow-v0.svg', LONG_AGO)
      await seedAsset(orphanAssetId, nightlyDocId, 'nightly-flow.svg', now)
    })
    expect((await bare('DELETE', `/v1/documents/${nightlyDocId}`)).status).toBe(204)
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await Promise.all([container.stop(), store.stop()])
  }, 60_000)

  /**
   * The request that gets the error an example shows, where it follows from
   * the operation and from the example alone: the 401 for the reason its
   * detail shows; the 400 for the parameter or the body its issue names; the
   * 403 for the scope its detail says the caller lacks; and the 404 for what
   * its detail says is missing. `undefined` where getting the error takes a
   * state the service was put in: those are written out in the test.
   */
  const follows = async (
    error: Keyed,
  ): Promise<(() => Response | Promise<Response>) | undefined> => {
    const operation = operationOf(error)
    const example = documented(error) as { detail?: string; errors?: { path: string }[] }
    const method = error.method.toUpperCase()
    const standIns: Record<string, string> = {}
    // What is sent instead of the example of a query parameter.
    const instead: Record<string, string> = {}
    // Whether the other query parameters keep their examples: a required one must be sent, and the example must be the only fault.
    let exampleQuery = false
    let body: unknown
    let credentials: string | undefined = human
    switch (error.status) {
      case 401: {
        // Which of the three reasons, the example says: no credentials; credentials that are not recognised, as a token that no client has gets; or a scheme the API does not take, which the detail names.
        const detail = example.detail ?? ''
        const scheme = /carries "([a-z]+)"/.exec(detail)?.[1]
        credentials = undefined
        if (detail === 'The credentials are not recognised.')
          credentials = `Bearer ${NO_SUCH_TOKEN}`
        else if (scheme !== undefined) credentials = `${scheme} not-a-token`
        break
      }
      case 400: {
        const [root, field] = (example.errors?.[0]?.path ?? '').split('.')
        if (root === 'param') standIns[field ?? ''] = BAD_PATH_VALUE[field ?? ''] ?? ''
        else if (root === 'query' && field !== undefined) {
          exampleQuery = true
          instead[field] = BAD_QUERY_VALUE[field] ?? ''
        } else if (root === 'body') body = BAD_BODY[`${method} ${error.path}`]
        break
      }
      case 403: {
        // `This route needs the scope "…". The caller has: ….`
        const needs = /scope "([^"]+)"/.exec(example.detail ?? '')?.[1]
        const held = /The caller has: ([^.]+)\./.exec(example.detail ?? '')?.[1]
        if (needs === undefined || held === undefined) return undefined
        credentials = `Bearer ${await clientHolding(held.split(', '))}`
        // The second reason of the 403 on a listing: the documents or the assets that are deleted are asked for without the scope that lets a caller see them.
        if (error.named === 'withoutDeleteScope') instead.include_deleted = 'true'
        break
      }
      case 404: {
        if (error.path === '/v1/resolve') instead.reference = UNKNOWN_UUID
        else {
          const missing = /^No (\w+) exists/.exec(example.detail ?? '')?.[1]
          if (missing === 'document' || missing === 'client' || missing === 'job') {
            standIns.id = UNKNOWN_UUID
          } else if (missing === 'collection') {
            standIns.slug = 'no-such-collection'
          } else if (missing === 'version') {
            // The document of the examples has one version. The routes of a version name it in the path, and a revert in its body.
            if (error.path.includes('{n}')) standIns.n = String(NO_SUCH_VERSION)
            else body = { revision: NO_SUCH_VERSION }
          } else if (missing === 'asset') {
            if (error.path.includes('{name}')) standIns.name = 'no-such-asset.svg'
            else standIns.id = UNKNOWN_UUID
          } else {
            return undefined
          }
        }
        break
      }
      default:
        return undefined
    }
    // The parameters the recipe does not replace keep their examples: the document and the asset of the examples.
    const [address = '', ofTheExample] = addressOf(operation, error.path, whole, standIns).split(
      '?',
    )
    const query = new URLSearchParams(exampleQuery ? (ofTheExample ?? '') : '')
    for (const [name, value] of Object.entries(instead)) query.set(name, value)
    // A route that reads a body gets it, or the request fails on the body before it reaches what the example is about: the example of its first media type, or, where it reads nothing but a file, a file.
    const requestMedia = Object.entries(operation.requestBody?.content ?? {})[0]
    if (requestMedia !== undefined && body === undefined) {
      // A route that reads nothing but a file: the upload.
      const onlyFile = !('application/json' in (operation.requestBody?.content ?? {}))
      if (requestMedia[0] === 'multipart/form-data' && onlyFile) {
        const part = (
          (requestMedia[1].schema as { required?: string[] } | undefined)?.required ?? []
        ).includes('file')
          ? 'file'
          : 'files'
        const form = new FormData()
        form.append(part, new File([EXAMPLES.assetContent], 'flow.svg', { type: 'image/svg+xml' }))
        body = form
      } else {
        body = exampleOf(requestMedia[1], whole)
      }
    }
    const headers: Record<string, string> = {}
    if (credentials !== undefined) headers.Authorization = credentials
    if (body !== undefined && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json'
    }
    const sent =
      body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body)
    return () =>
      app.request(query.size === 0 ? address : `${address}?${query}`, {
        method,
        headers,
        body: sent,
      })
  }

  /** Every error example of the document, as the test names one: the operation, the status, and the name of the example where a status has more than one. */
  const everyExample = (): string[] => {
    const paths = (whole as unknown as { paths: Record<string, Record<string, Operation>> }).paths
    const keys: string[] = []
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        for (const [status, response] of Object.entries(operation.responses ?? {})) {
          const media = response.content?.['application/problem+json']
          if (!status.startsWith('4') || media === undefined) continue
          const names =
            media.examples !== undefined && !Array.isArray(media.examples)
              ? Object.keys(media.examples as Record<string, unknown>)
              : [undefined]
          for (const named of names)
            keys.push(keyOf({ path, method, status: Number(status), named }))
        }
      }
    }
    return keys.sort()
  }

  const keyOf = (error: Keyed): string =>
    `${error.method.toUpperCase()} ${error.path} ${error.status}${error.named === undefined ? '' : ` (${error.named})`}`

  test('every error example of every operation is the answer of the service to a request that gets it', async () => {
    const document = `/v1/documents/${EXAMPLES.document.id}`
    const asset = `${document}/assets/${EXAMPLES.asset.name}`
    /** The answer names a row of the test where the example names the document or the asset of the examples. */
    const namedFor =
      (row: string, ofTheExamples: string) =>
      (value: Json): Json =>
        JSON.parse(JSON.stringify(value).replaceAll(row, ofTheExamples)) as Json
    // Documents whose file is not Markdown, for the writes that send a file: their header comes as JSON, so a refused approval has no place in a file, as the example shows.
    const csv = EXAMPLES.createDocument.multipart.file
    const headerOf = (status: string): Record<string, unknown> => ({
      ...(JSON.parse(EXAMPLES.createDocument.multipart.header) as Record<string, unknown>),
      status,
    })
    const csvPath = (name: string) => `applications/checkout/runbooks/${name}`
    const create = async (path: string, header: Record<string, unknown>) => {
      const res = await json('POST', '/v1/documents', { path, header, content: csv })
      const text = await res.text()
      expect(res.status, text).toBe(201)
      return (JSON.parse(text) as { document: { id: string } }).document.id
    }
    const approvedId = await create(csvPath('approved.csv'), headerOf('approved'))
    // No longer approved, as a revert to an approved version needs the document to be.
    expect(
      (await json('PATCH', `/v1/documents/${approvedId}`, { header: { status: 'draft' } })).status,
    ).toBe(200)
    const reportId = await create(csvPath('report.csv'), headerOf('draft'))
    // A document may be 1 KiB and an asset as much in this service, so a body of 200 KB is over what it reads.
    const tiny = build({ documentBytes: 1024, assetBytes: 1024 })
    /** A body over every limit a route reads, sent where the route looks for its body. */
    const oversized = (method: string, path: string) =>
      tiny.request(path, {
        method,
        headers: { Authorization: human, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pad: 'a'.repeat(200_000) }),
      })
    /** A body in a media type no route reads. */
    const plain = (method: string, path: string) =>
      app.request(path, {
        method,
        headers: { Authorization: human, 'Content-Type': 'text/plain' },
        body: 'hello',
      })
    const multipart = (
      method: string,
      path: string,
      part: string,
      file: File,
      headers: Record<string, string> = {},
    ) => {
      const form = new FormData()
      form.append(part, file)
      return app.request(path, {
        method,
        headers: { Authorization: human, ...headers },
        body: form,
      })
    }
    const stale = { 'If-Match': 'no-such-etag' }

    // The errors that take a state the service was put in, in the order of their status.
    const states: Documented[] = [
      {
        name: '403 for an approval by a service client',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 403,
        named: 'approvalByAServiceClient',
        request: () =>
          app.request(document, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${writer}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ header: { status: 'approved' } }),
          }),
      },
      {
        name: '403 for a document created as approved by a service client',
        path: '/v1/documents',
        method: 'post',
        status: 403,
        named: 'approvalByAServiceClient',
        request: () =>
          json(
            'POST',
            '/v1/documents',
            { path: csvPath('refused.csv'), header: headerOf('approved'), content: csv },
            { Authorization: `Bearer ${writer}` },
          ),
      },
      {
        name: '403 for a file replaced with an approved header by a service client',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 403,
        named: 'approvalByAServiceClient',
        request: () =>
          json(
            'PUT',
            `/v1/documents/${reportId}/content`,
            { content: csv, header: headerOf('approved') },
            { Authorization: `Bearer ${writer}` },
          ),
      },
      {
        name: '403 for a revert to an approved version by a service client',
        path: '/v1/documents/{id}/revert',
        method: 'post',
        status: 403,
        named: 'approvalByAServiceClient',
        request: () =>
          json(
            'POST',
            `/v1/documents/${approvedId}/revert`,
            { revision: 1 },
            { Authorization: `Bearer ${writer}` },
          ),
      },
      {
        name: '409 for a client created a second time',
        path: '/v1/clients',
        method: 'post',
        status: 409,
        request: () => json('POST', '/v1/clients', EXAMPLES.request),
      },
      {
        name: '409 for a collection created a second time',
        path: '/v1/collections',
        method: 'post',
        status: 409,
        named: 'slugTaken',
        request: () => json('POST', '/v1/collections', EXAMPLES.createCollection),
      },
      {
        name: '409 for a collection created under the slug of an archived one',
        path: '/v1/collections',
        method: 'post',
        status: 409,
        named: 'archivedSlug',
        request: () => json('POST', '/v1/collections', RETIRED_COLLECTION),
      },
      {
        name: '409 for a document created at a taken path',
        path: '/v1/documents',
        method: 'post',
        status: 409,
        named: 'pathTaken',
        request: () => json('POST', '/v1/documents', EXAMPLES.createDocument.request),
      },
      {
        name: '409 for a document created under the id of a document',
        path: '/v1/documents',
        method: 'post',
        status: 409,
        named: 'idTaken',
        normalize: namedFor(movedDocId, EXAMPLES.document.id),
        request: () =>
          json('POST', '/v1/documents', {
            path: 'applications/checkout/prd/twin.md',
            content: EXAMPLES.createDocument.request.content.replace(
              'schema_version: 1\n',
              `schema_version: 1\nid: ${movedDocId}\n`,
            ),
          }),
      },
      {
        name: '409 for a document moved onto a taken path',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 409,
        request: () =>
          json('PATCH', `/v1/documents/${movedDocId}`, {
            path: 'applications/checkout/prd/checkout-v2.md',
          }),
      },
      {
        name: '409 for restoring a deleted document whose path was taken',
        path: '/v1/documents/{id}/restore',
        method: 'post',
        status: 409,
        named: 'pathTaken',
        request: () =>
          app.request(`/v1/documents/${deletedDocId}/restore`, {
            method: 'POST',
            headers: { Authorization: human },
          }),
      },
      {
        name: '409 for a document restored past the retention',
        path: '/v1/documents/{id}/restore',
        method: 'post',
        status: 409,
        named: 'retentionOver',
        request: () => bare('POST', `/v1/documents/${expiredDocId}/restore`),
      },
      {
        name: '409 for uploading an asset with a taken name',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 409,
        request: () =>
          multipart(
            'POST',
            `${document}/assets`,
            'files',
            new File([EXAMPLES.assetContent], EXAMPLES.asset.name),
          ),
      },
      {
        name: '409 for renaming an asset onto a taken name',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'patch',
        status: 409,
        request: () => json('PATCH', `${document}/assets/other.svg`, { name: EXAMPLES.asset.name }),
      },
      {
        name: '409 for restoring a deleted asset whose name was taken',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 409,
        named: 'nameTaken',
        request: () =>
          app.request(`/v1/assets/${deletedAssetId}/restore`, {
            method: 'POST',
            headers: { Authorization: human },
          }),
      },
      {
        name: '409 for an asset restored past the retention',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 409,
        named: 'retentionOver',
        request: () => bare('POST', `/v1/assets/${expiredAssetId}/restore`),
      },
      {
        name: '409 for an asset whose document is deleted',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 409,
        named: 'documentDeleted',
        normalize: namedFor(nightlyDocId, EXAMPLES.document.id),
        request: () => bare('POST', `/v1/assets/${orphanAssetId}/restore`),
      },
      {
        name: '409 for retrying a job that is not dead',
        path: '/v1/jobs/{id}/retry',
        method: 'post',
        status: 409,
        request: () =>
          app.request(`/v1/jobs/${pendingJobId}/retry`, {
            method: 'POST',
            headers: { Authorization: human },
          }),
      },
      {
        name: '412 for an If-Match of another revision',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 412,
        request: () => json('PATCH', document, { header: { milestone: 'v2.2' } }, stale),
      },
      {
        name: '412 for an If-Match of another revision on a deletion',
        path: '/v1/documents/{id}',
        method: 'delete',
        status: 412,
        request: () =>
          app.request(document, { method: 'DELETE', headers: { Authorization: human, ...stale } }),
      },
      {
        name: '412 for an If-Match of another revision on a replacement',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 412,
        request: () =>
          json(
            'PUT',
            `${document}/content`,
            { content: EXAMPLES.createDocument.request.content },
            stale,
          ),
      },
      {
        name: '412 for an If-Match of another revision on a restoring',
        path: '/v1/documents/{id}/restore',
        method: 'post',
        status: 412,
        normalize: namedFor(deletedDocId, EXAMPLES.document.id),
        request: () =>
          app.request(`/v1/documents/${deletedDocId}/restore`, {
            method: 'POST',
            headers: { Authorization: human, ...stale },
          }),
      },
      {
        name: '412 for an If-Match of another revision on a revert',
        path: '/v1/documents/{id}/revert',
        method: 'post',
        status: 412,
        request: () => json('POST', `${document}/revert`, { revision: 1 }, stale),
      },
      {
        name: '412 for an If-Match of another asset version',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'delete',
        status: 412,
        request: () =>
          app.request(asset, { method: 'DELETE', headers: { Authorization: human, ...stale } }),
      },
      {
        name: '412 for an If-Match of another asset version on a replacement',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'patch',
        status: 412,
        request: () =>
          multipart(
            'PATCH',
            asset,
            'file',
            new File([EXAMPLES.assetContent], EXAMPLES.asset.name, { type: 'image/svg+xml' }),
            stale,
          ),
      },
      {
        name: '412 for an If-Match of another asset version on a restoring',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 412,
        normalize: namedFor(deletedAssetId, EXAMPLES.asset.id),
        request: () =>
          app.request(`/v1/assets/${deletedAssetId}/restore`, {
            method: 'POST',
            headers: { Authorization: human, ...stale },
          }),
      },
      {
        name: '413 for a body over the limit',
        path: '/v1/clients',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', '/v1/clients'),
      },
      {
        name: '413 for a body over the limit on a creation of a collection',
        path: '/v1/collections',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', '/v1/collections'),
      },
      {
        name: '413 for a body over the limit on a change of a collection',
        path: '/v1/collections/{kind}/{slug}',
        method: 'patch',
        status: 413,
        withoutDetail: true,
        request: () => oversized('PATCH', '/v1/collections/applications/checkout'),
      },
      {
        name: '413 for a body over the limit on a creation of a document',
        path: '/v1/documents',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', '/v1/documents'),
      },
      {
        name: '413 for a body over the limit on a change of the header',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 413,
        withoutDetail: true,
        request: () => oversized('PATCH', document),
      },
      {
        name: '413 for a body over the limit on a restoring',
        path: '/v1/documents/{id}/restore',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', `${document}/restore`),
      },
      {
        name: '413 for a body over the limit on a replacement',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 413,
        withoutDetail: true,
        request: () => oversized('PUT', `${document}/content`),
      },
      {
        name: '413 for a body over the limit on a revert',
        path: '/v1/documents/{id}/revert',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', `${document}/revert`),
      },
      {
        name: '413 for a body over the limit on an upload',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', `${document}/assets`),
      },
      {
        name: '413 for a body over the limit on a replacement of an asset',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'patch',
        status: 413,
        withoutDetail: true,
        request: () => oversized('PATCH', asset),
      },
      {
        name: '413 for a body over the limit on a restoring of an asset',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 413,
        withoutDetail: true,
        request: () => oversized('POST', `/v1/assets/${EXAMPLES.asset.id}/restore`),
      },
      {
        name: '415 for a body that is not JSON',
        path: '/v1/clients',
        method: 'post',
        status: 415,
        request: () => plain('POST', '/v1/clients'),
      },
      {
        name: '415 for a body that is not JSON on a creation of a collection',
        path: '/v1/collections',
        method: 'post',
        status: 415,
        request: () => plain('POST', '/v1/collections'),
      },
      {
        name: '415 for a body that is not JSON on a change of a collection',
        path: '/v1/collections/{kind}/{slug}',
        method: 'patch',
        status: 415,
        request: () => plain('PATCH', '/v1/collections/applications/checkout'),
      },
      {
        name: '415 for a body that is neither JSON nor multipart on a creation of a document',
        path: '/v1/documents',
        method: 'post',
        status: 415,
        request: () => plain('POST', '/v1/documents'),
      },
      {
        name: '415 for a body that is not JSON on a change of the header',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 415,
        request: () => plain('PATCH', document),
      },
      {
        name: '415 for a body that is not JSON on a restoring',
        path: '/v1/documents/{id}/restore',
        method: 'post',
        status: 415,
        request: () => plain('POST', `${document}/restore`),
      },
      {
        name: '415 for a body that is neither JSON nor multipart on a replacement',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 415,
        request: () => plain('PUT', `${document}/content`),
      },
      {
        name: '415 for a body that is not JSON on a revert',
        path: '/v1/documents/{id}/revert',
        method: 'post',
        status: 415,
        request: () => plain('POST', `${document}/revert`),
      },
      {
        name: '415 for a body that is not multipart on an upload',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 415,
        request: () => json('POST', `${document}/assets`, {}),
      },
      {
        name: '415 for a body that is neither JSON nor multipart on a change of an asset',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'patch',
        status: 415,
        request: () => plain('PATCH', asset),
      },
      {
        name: '415 for a body that is not JSON on a restoring of an asset',
        path: '/v1/assets/{id}/restore',
        method: 'post',
        status: 415,
        request: () => plain('POST', `/v1/assets/${EXAMPLES.asset.id}/restore`),
      },
      {
        name: '422 for a field of the header refused in a file',
        path: '/v1/documents',
        method: 'post',
        status: 422,
        named: 'refusedField',
        request: () =>
          json('POST', '/v1/documents', {
            path: 'applications/checkout/prd/refused.md',
            content: REFUSED_HEADER_FILE,
          }),
      },
      {
        name: '422 for a document created in a collection that is not there',
        path: '/v1/documents',
        method: 'post',
        status: 422,
        named: 'noSuchCollection',
        request: () =>
          json('POST', '/v1/documents', {
            path: 'applications/ledger/prd/checkout-v2.md',
            content: IN_A_COLLECTION_THAT_IS_NOT,
          }),
      },
      {
        name: '422 for a document created in a collection that is archived',
        path: '/v1/documents',
        method: 'post',
        status: 422,
        named: 'archivedCollection',
        request: () =>
          json('POST', '/v1/documents', {
            path: `${ARCHIVED_COLLECTION}/prd/checkout.md`,
            content: IN_THE_ARCHIVED_COLLECTION,
          }),
      },
      {
        name: '422 for a creation whose file is of another type than its path names',
        path: '/v1/documents',
        method: 'post',
        status: 422,
        named: 'fileOfAnotherType',
        request: () =>
          multipartOf('POST', '/v1/documents', {
            ...DECK,
            file: new File([hostileFiles.png()], 'checkout-flow.pdf', { type: 'application/pdf' }),
          }),
      },
      {
        name: '422 for a field of the header sent as JSON that is refused',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 422,
        named: 'refusedField',
        request: () => json('PATCH', document, { header: { status: 'blessed' } }),
      },
      {
        name: '422 for a change of the header that names another collection',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 422,
        named: 'collectionWithoutPath',
        request: () => json('PATCH', document, { header: { collection: 'applications/ledger' } }),
      },
      {
        name: '422 for a change a header in braces cannot take',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 422,
        named: 'cannotChangeInPlace',
        request: () =>
          json('PATCH', `/v1/documents/${bracedDocId}`, { header: { status: 'in-review' } }),
      },
      {
        name: '422 for a document moved to a collection that is not there',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 422,
        named: 'noSuchCollection',
        request: () =>
          json('PATCH', `/v1/documents/${movedDocId}`, {
            path: 'applications/ledger/prd/other.md',
          }),
      },
      {
        name: '422 for a document moved into a collection that is archived',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 422,
        named: 'archivedCollection',
        request: () =>
          json('PATCH', `/v1/documents/${movedDocId}`, {
            path: `${ARCHIVED_COLLECTION}/prd/other.md`,
          }),
      },
      {
        name: '422 for a field of the header refused in a file that replaces another',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 422,
        named: 'refusedField',
        request: () => json('PUT', `${document}/content`, { content: REFUSED_HEADER_FILE }),
      },
      {
        name: '422 for a replacement whose header names another collection',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 422,
        named: 'anotherCollection',
        request: () => json('PUT', `${document}/content`, { content: IN_A_COLLECTION_THAT_IS_NOT }),
      },
      {
        name: '422 for a replacement whose file is of another type than its path names',
        path: '/v1/documents/{id}/content',
        method: 'put',
        status: 422,
        named: 'fileOfAnotherType',
        request: () =>
          multipartOf('PUT', `/v1/documents/${deckId}/content`, {
            header: DECK.header,
            file: new File([hostileFiles.png()], 'checkout-flow.pdf', { type: 'application/pdf' }),
          }),
      },
      {
        name: '422 for reverting to a version whose header is in braces',
        path: '/v1/documents/{id}/revert',
        method: 'post',
        status: 422,
        named: 'inBraces',
        normalize: namedFor(flowDocId, EXAMPLES.document.id),
        request: () => json('POST', `/v1/documents/${flowDocId}/revert`, { revision: 2 }),
      },
      {
        name: '422 for reverting to a version whose collection cannot be changed where it stands',
        path: '/v1/documents/{id}/revert',
        method: 'post',
        status: 422,
        named: 'collectionCannotChange',
        request: () => json('POST', `/v1/documents/${anchoredDocId}/revert`, { revision: 1 }),
      },
      {
        name: '422 for an uploaded file with a disallowed extension',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 422,
        named: 'disallowedExtension',
        request: () =>
          multipart(
            'POST',
            `${document}/assets`,
            'files',
            new File(['#!/bin/sh\necho hi\n'], 'deploy.sh'),
          ),
      },
      {
        name: '422 for an uploaded script under an extension that is allowed',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 422,
        named: 'refusedScript',
        request: () =>
          multipart(
            'POST',
            `${document}/assets`,
            'files',
            new File(['#!/bin/sh\necho hi\n'], 'deploy.txt'),
          ),
      },
      {
        name: '422 for an upload of bytes of no type the service recognises',
        path: '/v1/documents/{id}/assets',
        method: 'post',
        status: 422,
        named: 'unrecognisedBytes',
        request: () =>
          multipart(
            'POST',
            `${document}/assets`,
            'files',
            new File([new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 1, 2])], 'checkout-flow.png', {
              type: 'image/png',
            }),
          ),
      },
      {
        name: '422 for replacement asset bytes that are refused',
        path: '/v1/documents/{id}/assets/{name}',
        method: 'patch',
        status: 422,
        named: 'refusedBytes',
        request: () =>
          multipart(
            'PATCH',
            asset,
            'file',
            new File(['#!/bin/sh\necho hi\n'], EXAMPLES.asset.name),
          ),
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
    ]

    // Every other example of a 4xx: its request follows from the operation and from the example.
    const followed: Documented[] = []
    const written = new Set(states.map(keyOf))
    for (const key of everyExample()) {
      if (written.has(key)) continue
      // `GET /v1/documents 403`, or `GET /v1/documents 403 (withoutReadScope)` where the status has more than one example.
      const [, method, path, ofStatus, named] =
        /^(\S+) (\S+) (\d+)(?: \(([^)]+)\))?$/.exec(key) ?? []
      if (method === undefined || path === undefined || ofStatus === undefined) {
        throw new Error(`Not a key of an example: ${key}`)
      }
      const error = { path, method: method.toLowerCase(), status: Number(ofStatus), named }
      const request = await follows(error)
      if (request === undefined) continue
      followed.push({ name: key, ...error, request })
    }

    // Nothing documented is left without a request, and nothing is asked for a status or a name the document does not have.
    const covered = new Set([...states, ...followed].map(keyOf))
    expect(everyExample().filter((key) => !covered.has(key))).toEqual([])
    expect([...covered].filter((key) => !everyExample().includes(key))).toEqual([])

    for (const error of [...followed, ...states]) {
      const res = await error.request()
      expect(res.status, error.name).toBe(error.status)
      const answered = (await res.json()) as Json
      const example = comparable(documented(error))
      expect(res.headers.get('content-type'), error.name).toContain('application/problem+json')
      expect(res.headers.get('x-request-id'), error.name).toBe(
        (answered as { request_id: string }).request_id,
      )
      // What the answer and the example both hold: every field but the identifier of the request, which is the request's own, and the instance, which is its path.
      const normalize = error.normalize
      const body = comparable(normalize === undefined ? answered : normalize(answered))
      if (error.withoutDetail) {
        const { detail: said, ...rest } = body as { detail: string }
        const { detail: shown, ...restOfExample } = example as { detail: string }
        // The service names its limit; the reference, where the limit is a setting, does not.
        expect(said, error.name).toMatch(TOO_LARGE)
        expect(shown, error.name).toBe(
          'The request body is larger than the limit the service reads.',
        )
        expect(rest, error.name).toEqual(restOfExample)
      } else {
        expect(body, error.name).toEqual(example)
      }
    }
  }, 60_000)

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
