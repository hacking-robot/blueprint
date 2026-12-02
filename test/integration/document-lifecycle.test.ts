import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import { readFile } from '../../src/markdown/header'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { type AuthService, createAuthService } from '../../src/services/auth/service'
import {
  type CollectionService,
  createCollectionService,
} from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { blobKey } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { ASSET_BYTES, PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

const LIMIT = 2 * 1024 * 1024
const alice: Principal = { kind: 'human', name: 'alice' }

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
const inFolder = (folder: string, name: string) => `${folder}/${name}.md`
const PRD = 'applications/checkout/prd'
const RUNBOOKS = 'applications/checkout/runbooks'

/**
 * A Markdown document with the shortest header that passes, in a collection;
 * more lines of header when a test asks, and without its `collection` line
 * when a test asks, since a header may leave it out and take it from the path.
 */
function markdown(
  body: string,
  options: { collection?: string; withoutCollection?: boolean; header?: string[] } = {},
): string {
  const collection = options.collection ?? 'applications/checkout'
  return [
    '---',
    'title: "Reconcile payments"',
    'type: runbook',
    ...(options.withoutCollection === true ? [] : [`collection: ${collection}`]),
    'owners: [payments-platform]',
    'runbook: {}',
    ...(options.header ?? []),
    '---',
    '',
    '# Reconcile payments',
    '',
    body,
  ].join('\n')
}

/** The header of a document whose file holds none. */
const reportHeader = (collection = 'applications/checkout') => ({
  title: 'A report',
  type: 'runbook',
  collection,
  owners: ['payments-platform'],
  runbook: {},
})

interface ProblemBody {
  type: string
  title: string
  status: number
  detail?: string
  request_id: string
  errors?: { path: string; message: string; line?: number; column?: number }[]
}

interface DocumentBody {
  id: string
  path: string
  collection: string
  media_type: string
  revision: number
  sha256: string
  size_bytes: number
  index_status: string
  updated_at: string
  aliases: string[]
  header: Record<string, unknown> & {
    collection: string
    classification: string
    authors?: string[]
    aliases?: string[]
  }
}

interface EventRow {
  actor: string
  client_id: string | null
  action: string
  revision: number
  request_id: string
  detail: Record<string, unknown>
}

const problemOf = async (response: Response): Promise<ProblemBody> =>
  (await response.json()) as ProblemBody
const documentOf = async (response: Response): Promise<DocumentBody> =>
  ((await response.json()) as { document: DocumentBody }).document
const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

/** What an author wrote in a file: the file without the lines of the fields the service stamps, which every version writes anew. */
function authored(bytes: Uint8Array): Uint8Array {
  const file = readFile(bytes)
  if (file?.authored === undefined) throw new Error('The file cannot be read as a document')
  return new Uint8Array(file.authored)
}

/** The bytes after the closing fence of a file: what the service must not touch. */
function afterHeader(bytes: Uint8Array): Uint8Array {
  const text = decode(bytes)
  const closing = /\r?\n---[ \t]*(\r?\n)/.exec(text)
  if (closing === null || closing.index === undefined)
    throw new Error('The file has no closing fence')
  const start = encode(text.slice(0, closing.index + closing[0].length)).byteLength
  return bytes.subarray(start)
}

describe('moving, deleting and restoring a document against PostgreSQL and the object store', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let auth: AuthService
  let collections: CollectionService
  let app: ReturnType<typeof createApp>
  /** A service client that may read and write documents, and not delete them. */
  let writer: Record<string, string>
  /** A service client that may read and delete documents, and not write them. */
  let eraser: Record<string, string>
  /** The ids of the collections the tests use. */
  let checkoutId: string
  let paymentsId: string
  let documents: DocumentService
  /** A document that was in `applications/retired` before that collection was archived. */
  let insideRetired: string
  const logger = pino({ level: 'silent' })
  let request = 0
  const nextRequest = () => `req_${++request}`

  const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })
  const asBob = () => ({ Authorization: basicCredentials('bob', 'bob-password') })

  const buildApp = (service: DocumentService) =>
    createApp({
      role: 'all',
      logger,
      readiness: { check: async () => READY },
      auth,
      collections,
      documents: service,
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
      verifyPassword: (name, password) =>
        (name === 'alice' && password === 'alice-password') ||
        (name === 'bob' && password === 'bob-password'),
      documentBytes: LIMIT,
      assetBytes: ASSET_BYTES,
      publicBaseUrl: PUBLIC_BASE_URL,
    })

  const json = (credentials: Record<string, string>, more: Record<string, string> = {}) => ({
    'Content-Type': 'application/json',
    ...credentials,
    ...more,
  })

  /** Creates a Markdown document over HTTP, as alice unless told otherwise, and fails when it is refused. */
  const create = async (
    path: string,
    content: string,
    credentials: Record<string, string> = asAlice(),
  ): Promise<DocumentBody> => {
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: json(credentials),
      body: JSON.stringify({ path, content }),
    })
    expect(response.status, await response.clone().text()).toBe(201)
    return await documentOf(response)
  }
  const patch = (id: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/v1/documents/${id}`, {
      method: 'PATCH',
      headers: json(asAlice(), headers),
      body: JSON.stringify(body),
    })
  const get = (path: string, credentials: Record<string, string> = asAlice()) =>
    app.request(path, { headers: credentials })
  const remove = (id: string, headers: Record<string, string> = {}) =>
    app.request(`/v1/documents/${id}`, { method: 'DELETE', headers: { ...asAlice(), ...headers } })
  const restore = (id: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(`/v1/documents/${id}/restore`, {
      method: 'POST',
      headers: body === undefined ? { ...asAlice(), ...headers } : json(asAlice(), headers),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  /** What a reference resolves to: the status, how, and the document. */
  const resolve = async (reference: string) => {
    const response = await get(`/v1/resolve?reference=${encodeURIComponent(`/${reference}`)}`)
    const body = (await response.json()) as { document?: DocumentBody; resolved_by?: string }
    return { status: response.status, how: body.resolved_by, document: body.document }
  }

  const documentRow = (id: string) =>
    database.pool.query('select * from documents where id = $1', [id]).then((r) => r.rows[0])
  const versionRows = (id: string) =>
    database.pool
      .query('select * from document_versions where document_id = $1 order by revision', [id])
      .then(
        (r) =>
          r.rows as {
            revision: number
            sha256: string
            header: DocumentBody['header']
            author: string
            change_note: string | null
          }[],
      )
  const jobRows = (id: string) =>
    database.pool
      .query("select * from jobs where payload->>'document_id' = $1 order by id", [id])
      .then((r) => r.rows.map((row) => (row as { payload: { revision: number } }).payload.revision))
  const auditRows = async (id: string) =>
    (
      await database.pool.query(
        'select * from audit_events where document_id = $1 order by ts, id',
        [id],
      )
    ).rows as EventRow[]
  const aliasRows = async (id: string) =>
    (
      await database.pool.query(
        'select alias from document_aliases where document_id = $1 order by created_at',
        [id],
      )
    ).rows.map((row) => (row as { alias: string }).alias)
  /** What a document has behind its id: how many versions, jobs and events. */
  const behind = async (id: string) => ({
    versions: (await versionRows(id)).length,
    jobs: (await jobRows(id)).length,
    events: (await auditRows(id)).length,
  })
  /** The bytes the object store holds under a checksum. */
  const storedBytes = async (sha256: string) => {
    const blob = await blobs.get(blobKey(sha256))
    if (blob === undefined) throw new Error(`Nothing is stored under ${sha256}`)
    return new Uint8Array(await new Response(blob.body).arrayBuffer())
  }

  /**
   * A service of documents whose write to the object store waits, for a move
   * that makes a version: a test holds the write where it wants it, inside
   * its transaction, with the share lock on the collection it goes to.
   */
  const heldService = () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let arrived = () => {}
    const atTheStore = new Promise<void>((resolve) => {
      arrived = resolve
    })
    const service = createDocumentService({
      database,
      blobs: {
        putIfAbsent: async (...args: Parameters<S3BlobStore['putIfAbsent']>) => {
          arrived()
          await gate
          return blobs.putIfAbsent(...args)
        },
        get: (key) => blobs.get(key),
      },
      documentBytes: LIMIT,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      publicBaseUrl: PUBLIC_BASE_URL,
      logger,
    })
    return { service, atTheStore, release }
  }

  /**
   * A document that is not deleted, at a path, held in a transaction of
   * another connection that is not committed: a write that looked for the path
   * found nothing, and the unique index meets the row when the write comes.
   * `commit` lets that write be answered with the conflict, and `rollback`
   * lets it land.
   */
  const holdLiveDocumentAt = async (path: string) => {
    const other = await database.pool.connect()
    await other.query('begin')
    await other.query(
      `insert into documents (id, collection_id, path, title, type, status, owners, tags, labels, classification, language, header, media_type, current_revision, current_sha256, current_size_bytes, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, 'Held', 'runbook', 'draft', '{held}', '{}', '{}', 'internal', 'en', '{"title": "Held", "type": "runbook", "status": "draft"}'::jsonb, 'text/markdown', 1, $3, 0, now(), now())`,
      [checkoutId, path, '0'.repeat(64)],
    )
    return {
      async commit() {
        await other.query('commit')
        other.release()
      },
      async rollback() {
        await other.query('rollback')
        other.release()
      },
    }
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
      bucket: 'blueprint-test',
      region: LOCAL_S3_REGION,
      logger,
    })
    await blobs.ensureBucket()
    auth = createAuthService({ database, logger })
    collections = createCollectionService({ database })
    documents = createDocumentService({
      database,
      blobs,
      documentBytes: LIMIT,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      publicBaseUrl: PUBLIC_BASE_URL,
      logger,
    })
    app = buildApp(documents)
    for (const [name, scopes] of [
      ['lifecycle-writer', ['docs:read', 'docs:write']],
      ['lifecycle-eraser', ['docs:read', 'docs:delete']],
    ] as const) {
      const client = await auth.createClient({ name, scopes: [...scopes] }, alice, nextRequest())
      const credentials = { Authorization: `Bearer ${client.token}` }
      if (name === 'lifecycle-writer') writer = credentials
      else eraser = credentials
    }
    checkoutId = (
      await collections.create(
        {
          kind: 'application',
          slug: 'checkout',
          name: 'Checkout',
          owners: ['payments-platform'],
          default_classification: 'confidential',
        },
        alice,
        nextRequest(),
      )
    ).id
    paymentsId = (
      await collections.create(
        {
          kind: 'application',
          slug: 'payments',
          name: 'Payments',
          owners: ['payments-platform'],
        },
        alice,
        nextRequest(),
      )
    ).id
    await collections.create(
      { kind: 'application', slug: 'retired', name: 'Retired', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    // A document of a collection that is archived afterwards stays there, to be moved and restored inside it.
    insideRetired = (
      await documents.create(
        {
          path: inFolder('applications/retired/prd', 'r16-inside'),
          content: encode(markdown('One.', { collection: 'applications/retired' })),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    await collections.archive('application', 'retired', alice, nextRequest())
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await container.stop()
    await store.stop()
  }, 60_000)

  // ---- Moving and renaming ----

  test('a rename inside the collection keeps the id, makes no version, and the old path resolves to the same document', async () => {
    const before = inFolder(PRD, 'r16-renamed')
    const after = inFolder(PRD, 'r16-renamed-to')
    const created = await create(before, markdown('One.'))
    const beforeBytes = await storedBytes(created.sha256)
    const response = await patch(created.id, { path: after })
    expect(response.status, await response.clone().text()).toBe(200)
    const written = (await response.json()) as { document: DocumentBody; warnings: unknown[] }
    const moved = written.document
    expect(moved.id).toBe(created.id)
    expect(moved.path).toBe(after)
    expect(moved.collection).toBe('applications/checkout')
    expect(moved.revision).toBe(1)
    expect(moved.sha256).toBe(created.sha256)
    expect(moved.updated_at).toBe(created.updated_at)
    expect(moved.aliases).toEqual([before])
    expect(moved.header.aliases).toEqual([before])
    expect(moved.index_status).toBe('pending')
    expect(written.warnings).toEqual([])
    expect(response.headers.get('ETag')).toBe(`"${created.id}-r1"`)

    // Nothing of the document changed but where it lives: one version, the same file, and a job for the revision it is at.
    expect((await versionRows(created.id)).map((version) => version.revision)).toEqual([1])
    expect((await storedBytes(moved.sha256)).every((byte, at) => byte === beforeBytes[at])).toBe(
      true,
    )
    expect(await jobRows(created.id)).toEqual([1, 1])
    const row = await documentRow(created.id)
    expect(row.path).toBe(after)
    expect(row.collection_id).toBe(checkoutId)
    expect((row.header as { aliases: string[] }).aliases).toEqual([before])
    expect(row.deleted_at).toBeNull()
    expect(await aliasRows(created.id)).toEqual([before])
    const events = await auditRows(created.id)
    expect(events.map((event) => event.action)).toEqual(['document.created', 'document.moved'])
    expect(events[1]).toMatchObject({
      actor: 'alice',
      client_id: null,
      action: 'document.moved',
      revision: 1,
      request_id: response.headers.get('X-Request-Id'),
      detail: {
        kind: 'move',
        from_path: before,
        path: after,
        from_revision: 1,
        revision: 1,
      },
    })

    // The former path resolves to the same document, as a former path; the new one as a path.
    expect(await resolve(before)).toMatchObject({
      status: 200,
      how: 'alias',
      document: { id: created.id },
    })
    expect(await resolve(after)).toMatchObject({
      status: 200,
      how: 'path',
      document: { id: created.id },
    })
    expect((await documentOf(await get(`/v1/documents/${created.id}`))).path).toBe(after)
    const content = await get(`/v1/documents/${created.id}/content`)
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(beforeBytes)

    // Another folder of the collection is the same move: the first path stays a former path too.
    const elsewhere = inFolder(RUNBOOKS, 'r16-renamed-to')
    const again = await documentOf(await patch(created.id, { path: elsewhere }))
    expect(again.revision).toBe(1)
    expect(again.aliases).toEqual([before, after])
    expect((await resolve(after)).how).toBe('alias')
    const trail = await auditRows(created.id)
    expect(trail.map((event) => event.action)).toEqual([
      'document.created',
      'document.moved',
      'document.moved',
    ])
    expect(
      trail
        .filter((event) => event.action === 'document.moved')
        .map((event) => [event.detail.from_path, event.detail.path]),
    ).toEqual([
      [before, after],
      [after, elsewhere],
    ])
  })

  test('a path equal to the one the document has changes nothing, and no event is written', async () => {
    const created = await create(inFolder(PRD, 'r16-same'), markdown('One.'))
    const was = await behind(created.id)
    const response = await patch(created.id, { path: created.path, change_note: 'Nowhere' })
    expect(response.status).toBe(200)
    expect((await documentOf(response)).aliases).toEqual([])
    expect(await behind(created.id)).toEqual(was)
  })

  test('the former path is nobody’s former path once another document takes it', async () => {
    const before = inFolder(PRD, 'r16-taken')
    const created = await create(before, markdown('One.'))
    await patch(created.id, { path: inFolder(PRD, 'r16-taken-to') })

    // The path is free: a new document takes it, and it leads to that document from now on.
    const other = await create(before, markdown('Another one.'))
    expect((await documentOf(await get(`/v1/documents/${created.id}`))).aliases).toEqual([])
    // In the header of the answer too: the document that lost the path wrote nothing, so the copy its own writes keep in `header` still named the path as a former one, beside an `aliases` that no longer had it (found in the review of R1.6).
    expect(await documentOf(await get(`/v1/documents/${created.id}`))).toMatchObject({
      aliases: [],
      header: { aliases: [] },
    })
    expect(await aliasRows(created.id)).toEqual([])
    expect(await resolve(before)).toMatchObject({
      status: 200,
      how: 'path',
      document: { id: other.id },
    })
    const events = await auditRows(other.id)
    expect(events.map((event) => event.action)).toEqual(['document.created'])
    expect(events[0]?.detail.took_former_path_of).toBe(created.id)

    // The former path belongs to the document that has it now: when that one moves on, the path is its former path.
    await patch(other.id, { path: inFolder(PRD, 'r16-taken-on') })
    expect(await aliasRows(other.id)).toEqual([before])
    expect((await resolve(before)).document?.id).toBe(other.id)
  })

  test('a document may move to a path that is another document’s former path, which that document then loses', async () => {
    const former = inFolder(PRD, 'r16-had')
    const first = await create(former, markdown('First.'))
    const secondPath = inFolder(PRD, 'r16-second')
    const second = await create(secondPath, markdown('Second.'))
    await patch(first.id, { path: inFolder(PRD, 'r16-had-to') })
    expect((await resolve(former)).document?.id).toBe(first.id)

    const response = await patch(second.id, { path: former })
    expect(response.status).toBe(200)
    expect(await resolve(former)).toMatchObject({
      status: 200,
      how: 'path',
      document: { id: second.id },
    })
    expect((await documentOf(await get(`/v1/documents/${first.id}`))).aliases).toEqual([])
    // The second document left its own path, which is its former path now.
    expect((await documentOf(response)).aliases).toEqual([secondPath])
    const events = await auditRows(second.id)
    expect(events.at(-1)).toMatchObject({
      action: 'document.moved',
      detail: { from_path: secondPath, path: former, took_former_path_of: first.id },
    })
  })

  test('moving back to a path the document had leaves the path it leaves as its only former path', async () => {
    const first = inFolder(PRD, 'r16-back')
    const second = inFolder(PRD, 'r16-forth')
    const created = await create(first, markdown('One.'))
    await patch(created.id, { path: second })
    const back = await documentOf(await patch(created.id, { path: first }))
    expect(back.aliases).toEqual([second])
    expect(await aliasRows(created.id)).toEqual([second])
    expect(await resolve(second)).toMatchObject({
      status: 200,
      how: 'alias',
      document: { id: created.id },
    })
    expect((await resolve(first)).how).toBe('path')
  })

  test('a move to another collection makes a version, writes the collection of the file and of the document, and keeps the text', async () => {
    const before = inFolder(PRD, 'r16-crossing')
    const after = inFolder('applications/payments/runbooks', 'r16-crossing')
    const created = await create(before, markdown('One.\r\nTwo lines.\r\n'))
    const beforeBytes = await storedBytes(created.sha256)
    const response = await patch(
      created.id,
      { path: after, change_note: 'Belongs to payments' },
      { 'If-Match': `"${created.id}-r1"` },
    )
    expect(response.status, await response.clone().text()).toBe(200)
    const moved = await documentOf(response)
    expect(moved.path).toBe(after)
    expect(moved.collection).toBe('applications/payments')
    expect(moved.revision).toBe(2)
    expect(moved.aliases).toEqual([before])
    expect(moved.header.collection).toBe('applications/payments')
    // The file names no classification: it takes the one of the collection it lives in now, which sets none.
    expect(moved.header.classification).toBe('internal')
    expect(response.headers.get('ETag')).toBe(`"${created.id}-r2"`)

    // In the file, the line of the collection is rewritten where it stood, and nothing else: the text is as it was.
    const afterBytes = await storedBytes(moved.sha256)
    expect(decode(afterBytes)).toContain('collection: applications/payments\n')
    expect(decode(afterBytes)).not.toContain('applications/checkout')
    expect(afterHeader(afterBytes)).toEqual(afterHeader(beforeBytes))
    const versions = await versionRows(created.id)
    expect(
      versions.map((version) => [version.revision, version.author, version.change_note]),
    ).toEqual([
      [1, 'alice', null],
      [2, 'alice', 'Belongs to payments'],
    ])
    expect(versions[1]?.header.collection).toBe('applications/payments')
    const row = await documentRow(created.id)
    expect(row.collection_id).toBe(paymentsId)
    expect(row.classification).toBe('internal')
    expect(await jobRows(created.id)).toEqual([1, 2])
    const events = await auditRows(created.id)
    expect(events.map((event) => event.action)).toEqual(['document.created', 'document.moved'])
    expect(events[1]).toMatchObject({
      action: 'document.moved',
      revision: 2,
      detail: {
        kind: 'move',
        from_path: before,
        path: after,
        from_revision: 1,
        revision: 2,
        change_note: 'Belongs to payments',
        authors: ['alice'],
        fields: ['classification', 'collection'],
        size_bytes: moved.size_bytes,
        sha256: moved.sha256,
      },
    })
    // The former path still resolves to it.
    expect(await resolve(before)).toMatchObject({
      status: 200,
      how: 'alias',
      document: { id: created.id },
    })
  })

  test('a move to another collection of a file that leaves the collection out makes a version with the same file', async () => {
    const before = inFolder(PRD, 'r16-leaves-out')
    const after = inFolder('applications/payments/runbooks', 'r16-leaves-out')
    const created = await create(before, markdown('One.', { withoutCollection: true }))
    const moved = await documentOf(await patch(created.id, { path: after }))
    expect(moved.revision).toBe(2)
    expect(moved.header.collection).toBe('applications/payments')
    // The version differs from the first in the two service fields every write stamps, and in nothing else.
    expect(moved.sha256).not.toBe(created.sha256)
    expect(authored(await storedBytes(moved.sha256))).toEqual(
      authored(await storedBytes(created.sha256)),
    )
    expect(decode(await storedBytes(moved.sha256))).toContain('revision: 2')
    // The file never gets a line its author did not write.
    expect(decode(await storedBytes(moved.sha256))).not.toContain('collection:')
    const events = await auditRows(created.id)
    expect(events[1]?.detail.fields).toEqual(['classification', 'collection'])
  })

  test('a document whose file holds no header moves to another collection with a version and the same file', async () => {
    const before = 'applications/checkout/reports/r16-report.csv'
    const after = 'applications/payments/reports/r16-report.csv'
    const content = 'day,amount\n2026-11-28,12\n'
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: json(asAlice()),
      body: JSON.stringify({ path: before, content, header: reportHeader() }),
    })
    expect(response.status).toBe(201)
    const created = await documentOf(response)
    // The move and a change of the header in one write: the service holds the former paths the move gives, and the change is not refused for the ones the document had.
    const moved = await documentOf(
      await patch(created.id, { path: after, header: { title: 'A report of payments' } }),
    )
    expect(moved.path).toBe(after)
    expect(moved.revision).toBe(2)
    expect(moved.sha256).toBe(created.sha256)
    expect(moved.media_type).toBe('text/csv')
    expect(moved.aliases).toEqual([before])
    expect(moved.header).toMatchObject({
      collection: 'applications/payments',
      title: 'A report of payments',
      aliases: [before],
    })
    const contentAfter = await get(`/v1/documents/${created.id}/content`)
    expect(decode(await bytesOf(contentAfter))).toBe(content)
    const events = await auditRows(created.id)
    expect(events[1]).toMatchObject({
      action: 'document.moved',
      detail: { kind: 'move', from_path: before, path: after, fields: ['collection', 'title'] },
    })
  })

  test('a document whose header is one collection in braces moves to another collection, and its collection changes where it stands', async () => {
    /** The fields the service owns, as a stored file carries them. A file with a header in braces cannot be given a line, so a replacement sends them as the document holds them. */
    const stampsIn = (file: string) => {
      const field = (name: string) => new RegExp(`\\b${name}: ([^,}\\n]+)`).exec(file)?.[1]?.trim()
      const [id, created, updated, revision] = ['id', 'created', 'updated', 'revision'].map(field)
      if (
        id === undefined ||
        created === undefined ||
        updated === undefined ||
        revision === undefined
      ) {
        throw new Error('The file carries no stamp of the service')
      }
      return `id: ${id}, created: ${created}, updated: ${updated}, revision: ${revision}`
    }
    const inBraces = (collection: string, stamps: string) =>
      `---\n{ title: "Reconcile payments", type: runbook, collection: ${collection}, owners: [payments-platform], runbook: {}, ${stamps} }\n---\n\n# Reconcile payments\n\nOne.\n`
    const created = await create(inFolder(PRD, 'r16-braces'), markdown('One.'))
    const replaced = await app.request(`/v1/documents/${created.id}/content`, {
      method: 'PUT',
      headers: json(asAlice()),
      body: JSON.stringify({
        content: inBraces(
          'applications/checkout',
          stampsIn(decode(await storedBytes(created.sha256))),
        ),
      }),
    })
    expect(replaced.status, await replaced.clone().text()).toBe(200)
    const braces = await documentOf(replaced)
    expect(braces.revision).toBe(2)
    // Inside the collection, the move is the same as for any file: no version.
    const inside = await documentOf(
      await patch(created.id, { path: inFolder(RUNBOOKS, 'r16-braces') }),
    )
    expect(inside.revision).toBe(2)
    // To another collection, the collection is a single value changed where it stands, on the line of the fields the service owns.
    const response = await patch(created.id, {
      path: inFolder('applications/payments/prd', 'r16-braces'),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const moved = await documentOf(response)
    expect(moved.revision).toBe(3)
    expect(moved.header.collection).toBe('applications/payments')
    const text = decode(await storedBytes(moved.sha256))
    expect(text).toContain(
      'collection: applications/payments, owners: [payments-platform], runbook: {},',
    )
    expect(text).toContain('revision: 3 }')
    expect(afterHeader(encode(text))).toEqual(afterHeader(await storedBytes(braces.sha256)))
    expect((await auditRows(created.id)).map((event) => event.action)).toEqual([
      'document.created',
      'document.updated',
      'document.moved',
      'document.moved',
    ])
  })

  test('a move into an archived collection is refused, as a creation there is, and so is one into a collection that is not there', async () => {
    const created = await create(inFolder(PRD, 'r16-refused'), markdown('One.'))
    const was = await behind(created.id)
    const archived = await patch(created.id, {
      path: inFolder('applications/retired/prd', 'r16-refused'),
    })
    expect(archived.status).toBe(422)
    const problem = await problemOf(archived)
    expect(problem.title).toBe('Validation failed')
    expect(problem.errors).toEqual([
      {
        path: 'body.path',
        message:
          'places the document in applications/retired, which is archived, and an archived collection takes no document, new or moved. Move the document to a collection that is active',
      },
    ])
    const missing = await patch(created.id, {
      path: inFolder('applications/nowhere/prd', 'r16-refused'),
    })
    expect(missing.status).toBe(422)
    expect((await problemOf(missing)).errors?.[0]?.message).toBe(
      'places the document in applications/nowhere, which is not a collection',
    )
    expect(await behind(created.id)).toEqual(was)
    // A document of an archived collection moves inside it all the same: it exists already.
    const inside = await patch(insideRetired, {
      path: inFolder('applications/retired/runbooks', 'r16-inside'),
    })
    expect(inside.status, await inside.clone().text()).toBe(200)
  })

  test('a path that a document has is a 409, and a path of another kind of file is a 400 about the path', async () => {
    const taken = await create(inFolder(PRD, 'r16-occupied'), markdown('Here.'))
    const created = await create(inFolder(PRD, 'r16-moving'), markdown('One.'))
    const conflict = await patch(created.id, { path: taken.path })
    expect(conflict.status).toBe(409)
    expect((await problemOf(conflict)).detail).toContain(taken.path)
    for (const path of [`${PRD}/r16-moving.txt`, 'applications/checkout/prd/r16-moving.html']) {
      const refused = await patch(created.id, { path })
      expect(refused.status, path).toBe(400)
      const errors = (await problemOf(refused)).errors ?? []
      expect(
        errors.map((issue) => issue.path),
        path,
      ).toEqual(['body.path'])
    }
    // The same name with the other extension of Markdown is the same file.
    const same = await documentOf(
      await patch(created.id, { path: inFolder(PRD, 'r16-moving.markdown') }),
    )
    expect(same.path).toBe(inFolder(PRD, 'r16-moving.markdown'))
    expect(same.media_type).toBe('text/markdown')
    expect((await documentRow(created.id)).path).toBe(inFolder(PRD, 'r16-moving.markdown'))
  })

  test('a change that sets the collection of the header on its own is refused, and says to send a path', async () => {
    const created = await create(inFolder(PRD, 'r16-collection'), markdown('One.'))
    const response = await patch(created.id, { header: { collection: 'applications/payments' } })
    expect(response.status).toBe(422)
    expect((await problemOf(response)).errors).toEqual([
      {
        path: 'collection',
        message:
          'names applications/payments, but the path of the document places it in applications/checkout. To move the document to another collection, send path instead',
      },
    ])
    // Naming the collection the document is in changes nothing, and naming the one it goes to with a path is allowed.
    expect(
      (await patch(created.id, { header: { collection: 'applications/checkout' } })).status,
    ).toBe(200)
    const moved = await patch(created.id, {
      path: inFolder('applications/payments/prd', 'r16-collection'),
      header: { collection: 'applications/payments' },
    })
    expect(moved.status).toBe(200)
    expect((await documentOf(moved)).collection).toBe('applications/payments')
  })

  test('a move with a change of the header inside the collection makes one version and one event', async () => {
    const created = await create(inFolder(PRD, 'r16-together'), markdown('One.'))
    const response = await patch(created.id, {
      path: inFolder(RUNBOOKS, 'r16-together'),
      header: { tags: ['payments'] },
      change_note: 'A runbook now',
    })
    expect(response.status).toBe(200)
    const moved = await documentOf(response)
    expect(moved.revision).toBe(2)
    expect(moved.aliases).toEqual([created.path])
    const events = await auditRows(created.id)
    expect(events.map((event) => event.action)).toEqual(['document.created', 'document.moved'])
    expect(events[1]).toMatchObject({
      revision: 2,
      detail: {
        kind: 'move',
        from_path: created.path,
        path: inFolder(RUNBOOKS, 'r16-together'),
        from_revision: 1,
        revision: 2,
        change_note: 'A runbook now',
        fields: ['tags'],
      },
    })
    expect(await jobRows(created.id)).toEqual([1, 2])
  })

  test('If-Match is honoured on a move: a stale one is a 412 and moves nothing', async () => {
    const created = await create(inFolder(PRD, 'r16-stale'), markdown('One.'))
    const response = await patch(
      created.id,
      { path: inFolder(PRD, 'r16-stale-to') },
      { 'If-Match': `"${created.id}-r2"` },
    )
    expect(response.status).toBe(412)
    expect((await documentRow(created.id)).path).toBe(created.path)
    expect(await behind(created.id)).toEqual({ versions: 1, jobs: 1, events: 1 })
  })

  test('a revert after a move to another collection keeps the document where it is', async () => {
    const created = await create(
      inFolder(PRD, 'r16-reverted'),
      markdown('First text.', { header: ['tags: [first]'] }),
    )
    const second = await documentOf(
      await patch(created.id, { path: inFolder('applications/payments/prd', 'r16-reverted') }),
    )
    expect(second.revision).toBe(2)
    // Reverting to the first version right away changes nothing: the move wrote that file again, with the collection the document is in now.
    const nothing = await app.request(`/v1/documents/${created.id}/revert`, {
      method: 'POST',
      headers: json(asAlice()),
      body: JSON.stringify({ revision: 1 }),
    })
    expect(nothing.status).toBe(200)
    expect((await documentOf(nothing)).revision).toBe(2)
    // With a change in between, the revert writes again, and keeps the document where it is.
    const third = await documentOf(await patch(created.id, { header: { tags: ['second'] } }))
    expect(third.revision).toBe(3)
    const reverted = await app.request(`/v1/documents/${created.id}/revert`, {
      method: 'POST',
      headers: json(asAlice()),
      body: JSON.stringify({ revision: 1 }),
    })
    expect(reverted.status, await reverted.clone().text()).toBe(200)
    const back = await documentOf(reverted)
    expect(back.revision).toBe(4)
    expect(back.path).toBe(second.path)
    expect(back.collection).toBe('applications/payments')
    expect(back.header.collection).toBe('applications/payments')
    expect(back.header.tags).toEqual(['first'])
    // The file is the one of the first version, with the collection the document is in now where it wrote its own.
    const text = decode(await storedBytes(back.sha256))
    expect(text).toContain('First text.')
    expect(text).toContain('collection: applications/payments')
    expect(text).not.toContain('applications/checkout')
  })

  test('a move into a collection waits for an archive of it that is under way, and then sees it', async () => {
    const created = await create(inFolder(PRD, 'r16-racing'), markdown('One.'))
    const other = await database.pool.connect()
    try {
      await other.query('begin')
      // An archive under way: the row is changed and not yet committed.
      await other.query('update collections set archived_at = now() where id = $1', [paymentsId])
      let done = false
      const moving = Promise.resolve(
        patch(created.id, { path: inFolder('applications/payments/prd', 'r16-racing') }),
      ).then((response) => {
        done = true
        return response
      })
      await Bun.sleep(400)
      // The move has not been answered: it waits for the row.
      expect(done).toBe(false)
      await other.query('commit')
      const response = await moving
      expect(response.status).toBe(422)
      expect((await problemOf(response)).errors?.[0]?.message).toContain('is archived')
    } finally {
      other.release()
    }
    expect((await documentRow(created.id)).path).toBe(created.path)
  })

  test('a move holds a share lock on the collection it goes to, so that an archive waits for it', async () => {
    const heldCollection = (
      await collections.create(
        { kind: 'application', slug: 'held', name: 'Held', owners: ['payments-platform'] },
        alice,
        nextRequest(),
      )
    ).id
    const created = await create(inFolder(PRD, 'r16-held'), markdown('One.'))
    const { service: held, atTheStore: reached, release } = heldService()
    let moved = false
    const moving = held
      .patch(
        created.id,
        { path: inFolder('applications/held/prd', 'r16-held') },
        alice,
        nextRequest(),
      )
      .then((result) => {
        moved = true
        return result
      })
    await reached
    let archived = false
    const archiving = collections
      .archive('application', 'held', alice, nextRequest())
      .then((outcome) => {
        archived = true
        return outcome
      })
    await Bun.sleep(400)
    // The archive has not been answered: it waits for the lock the move holds.
    expect(archived).toBe(false)
    expect(moved).toBe(false)
    release()
    expect((await moving).document.path).toBe(inFolder('applications/held/prd', 'r16-held'))
    expect(await archiving).toBe('archived')
    // Both landed, in one order: the document was moved into the collection, and the collection was then archived.
    expect((await documentRow(created.id)).collection_id).toBe(heldCollection)
    expect(await collections.stateOf('applications/held')).toBe('archived')
  })

  // ---- The two faults of the change of the header that building this slice found ----

  test('a change of the header by an account that is not among the authors adds it, where the answer was a 500', async () => {
    const created = await create(inFolder(PRD, 'r16-authors'), markdown('One.'))
    expect(created.header.authors).toEqual(['alice'])
    const response = await app.request(`/v1/documents/${created.id}`, {
      method: 'PATCH',
      headers: json(asBob()),
      body: JSON.stringify({ header: { tags: ['by-bob'] } }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const changed = await documentOf(response)
    expect(changed.revision).toBe(2)
    expect(changed.header.authors).toEqual(['alice', 'bob'])
    // The file never gets a line its author did not write.
    expect(decode(await storedBytes(changed.sha256))).not.toContain('authors:')
    const events = await auditRows(created.id)
    expect(events[1]).toMatchObject({ actor: 'bob', detail: { fields: ['authors', 'tags'] } })
  })

  test('a change of the header after the default classification of the collection changed takes the new one, where the answer was a 500', async () => {
    const created = await create(inFolder(PRD, 'r16-classification'), markdown('One.'))
    expect(created.header.classification).toBe('confidential')
    const changed = await app.request('/v1/collections/applications/checkout', {
      method: 'PATCH',
      headers: json(asAlice()),
      body: JSON.stringify({ default_classification: 'restricted' }),
    })
    expect(changed.status).toBe(200)
    try {
      const response = await patch(created.id, { header: { tags: ['after'] } })
      expect(response.status, await response.clone().text()).toBe(200)
      const patched = await documentOf(response)
      expect(patched.header.classification).toBe('restricted')
      // The file names no classification, and gets no line.
      expect(decode(await storedBytes(patched.sha256))).not.toContain('classification:')
      expect((await auditRows(created.id))[1]?.detail.fields).toEqual(['classification', 'tags'])
    } finally {
      await app.request('/v1/collections/applications/checkout', {
        method: 'PATCH',
        headers: json(asAlice()),
        body: JSON.stringify({ default_classification: 'confidential' }),
      })
    }
  })

  // ---- Deleting ----

  test('a deleted document is not found, keeps its versions, its file and its former paths, and is deleted once', async () => {
    const former = inFolder(PRD, 'r16-deleted')
    const created = await create(former, markdown('One.', { header: ['tags: [first]'] }))
    await patch(created.id, { header: { tags: ['second'] } })
    await patch(created.id, { path: inFolder(RUNBOOKS, 'r16-deleted') })
    const beforeRow = await documentRow(created.id)
    const sha = beforeRow.current_sha256 as string
    const was = await behind(created.id)

    const response = await remove(created.id)
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    // Not by its id, not by its path, not by a former path, and not for a write.
    for (const path of [
      `/v1/documents/${created.id}`,
      `/v1/documents/${created.id}/content`,
      `/v1/documents/${created.id}/versions`,
      `/v1/documents/${created.id}/versions/1`,
    ]) {
      expect((await get(path)).status, path).toBe(404)
    }
    expect((await resolve(inFolder(RUNBOOKS, 'r16-deleted'))).status).toBe(404)
    expect((await resolve(former)).status).toBe(404)
    expect((await patch(created.id, { header: { tags: ['third'] } })).status).toBe(404)
    expect((await patch(created.id, { path: inFolder(PRD, 'r16-elsewhere') })).status).toBe(404)
    // A reference in a header finds no document there.
    const other = await create(
      inFolder(PRD, 'r16-refers'),
      markdown('One.', { header: [`related: [/${former}]`] }),
    )
    expect(other.id).not.toBe(created.id)

    // Nothing is removed, and nothing changes: the versions, the file and the former paths stay.
    const row = await documentRow(created.id)
    expect(row.deleted_at).toBeInstanceOf(Date)
    expect(row.current_revision).toBe(2)
    // Nothing in it changed: not its revision, not the time of its last change.
    expect(row.updated_at.getTime()).toBe(beforeRow.updated_at.getTime())
    expect(row.index_status).toBe(beforeRow.index_status)
    expect(await behind(created.id)).toEqual({ ...was, events: was.events + 1 })
    expect(await aliasRows(created.id)).toEqual([former])
    expect(decode(await storedBytes(sha))).toContain('tags:\n  - second')
    const events = await auditRows(created.id)
    expect(events.map((event) => event.action)).toEqual([
      'document.created',
      'document.updated',
      'document.moved',
      'document.deleted',
    ])
    expect(events.at(-1)).toMatchObject({
      actor: 'alice',
      action: 'document.deleted',
      revision: 2,
      request_id: response.headers.get('X-Request-Id'),
      detail: {
        document: {
          id: created.id,
          path: inFolder(RUNBOOKS, 'r16-deleted'),
          collection: 'applications/checkout',
          type: 'runbook',
          title: 'Reconcile payments',
          status: 'draft',
        },
      },
    })

    // Deleting again is not an error, and writes nothing.
    const again = await remove(created.id, { 'If-Match': `"${created.id}-r9"` })
    expect(again.status).toBe(204)
    expect((await auditRows(created.id)).length).toBe(events.length)
    const never = await remove('00000000-0000-7000-8000-0000000000ff')
    expect(never.status).toBe(404)
  })

  test('a deleted document leaves its path free, and a restoring whose path is taken is refused unless it names another path', async () => {
    const path = inFolder(PRD, 'r16-freed')
    const created = await create(path, markdown('One.'))
    expect((await remove(created.id)).status).toBe(204)
    const deletedAt = ((await documentRow(created.id)).deleted_at as Date).toISOString()
    const squatter = await create(path, markdown('Mine now.'))
    expect(squatter.path).toBe(path)

    const refused = await restore(created.id)
    expect(refused.status).toBe(409)
    expect((await problemOf(refused)).detail).toContain(squatter.id)
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(404)

    const elsewhere = inFolder(RUNBOOKS, 'r16-freed')
    const back = await restore(
      created.id,
      { path: elsewhere },
      { 'If-Match': `"${created.id}-r1"` },
    )
    expect(back.status, await back.clone().text()).toBe(200)
    expect(back.headers.get('ETag')).toBe(`"${created.id}-r1"`)
    expect(back.headers.get('Location')).toBe(`/v1/documents/${created.id}`)
    const restored = await documentOf(back)
    expect(restored.path).toBe(elsewhere)
    expect(restored.revision).toBe(1)
    expect(restored.aliases).toEqual([])
    expect(restored.index_status).toBe('pending')
    // Found again by its id and by its new path; the one it was deleted from is the other document's.
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(200)
    expect((await resolve(elsewhere)).document?.id).toBe(created.id)
    expect((await resolve(path)).document?.id).toBe(squatter.id)
    const row = await documentRow(created.id)
    expect(row.deleted_at).toBeNull()
    expect(row.updated_at.toISOString()).toBe(created.updated_at)
    expect(await jobRows(created.id)).toEqual([1, 1])
    const events = await auditRows(created.id)
    expect(events.map((event) => event.action)).toEqual([
      'document.created',
      'document.deleted',
      'document.restored',
    ])
    expect(events[2]).toMatchObject({
      action: 'document.restored',
      revision: 1,
      request_id: back.headers.get('X-Request-Id'),
      detail: {
        document: { id: created.id, path: elsewhere, collection: 'applications/checkout' },
        from_path: path,
      },
    })
    expect(events[2]?.detail.deleted_at).toBe(deletedAt)
  })

  test('a restoring brings the document back where it was, with its former paths, and answers a document that is not deleted as it is', async () => {
    const former = inFolder(PRD, 'r16-restored')
    const created = await create(former, markdown('One.'))
    await patch(created.id, { path: inFolder(RUNBOOKS, 'r16-restored') })
    expect((await remove(created.id)).status).toBe(204)
    expect((await resolve(former)).status).toBe(404)

    const back = await restore(created.id)
    expect(back.status).toBe(200)
    const restored = await documentOf(back)
    expect(restored.path).toBe(inFolder(RUNBOOKS, 'r16-restored'))
    expect(restored.aliases).toEqual([former])
    expect(await resolve(former)).toMatchObject({
      status: 200,
      how: 'alias',
      document: { id: created.id },
    })
    expect(await aliasRows(created.id)).toEqual([former])
    const versions = await versionRows(created.id)
    expect(versions.map((version) => version.revision)).toEqual([1])

    // A document that is not deleted is answered as it is, and nothing is written.
    const was = await behind(created.id)
    const again = await restore(created.id, {}, { 'If-Match': `"${created.id}-r1"` })
    expect(again.status).toBe(200)
    expect(await documentOf(again)).toEqual(restored)
    expect(await behind(created.id)).toEqual(was)
    const none = await restore('00000000-0000-7000-8000-0000000000ff')
    expect(none.status).toBe(404)
  })

  test('a restoring at a path the document had makes that path its path alone, in its header too, where the header went on listing it as a former path', async () => {
    const first = inFolder(PRD, 'r16-again')
    const second = inFolder(PRD, 'r16-again-second')
    const created = await create(first, markdown('One.'))
    await patch(created.id, { path: second })
    expect((await remove(created.id)).status).toBe(204)
    await create(second, markdown('Mine now.'))

    // It comes back at the path it had: the path stops being a former path of it, and the answer says so in both places it names its former paths.
    const back = await restore(created.id, { path: first })
    expect(back.status, await back.clone().text()).toBe(200)
    const restored = await documentOf(back)
    expect(restored.path).toBe(first)
    expect(restored.aliases).toEqual([])
    expect(restored.header.aliases).toEqual([])
    // Until the review of R1.6 the header of the answer still listed the path: the restoring wrote no header, and the one the document kept named the path as a former one.
    const read = await documentOf(await get(`/v1/documents/${created.id}`))
    expect(read.aliases).toEqual([])
    expect(read.header.aliases).toEqual([])
    expect((await documentRow(created.id)).header.aliases).toEqual([])
    expect(await aliasRows(created.id)).toEqual([])
    expect(await resolve(first)).toMatchObject({ status: 200, how: 'path' })
    expect(await resolve(second)).toMatchObject({
      status: 200,
      how: 'path',
      document: { path: second },
    })
    // A document that comes back where it was keeps a former path it still has, in its header as in its aliases.
    const start = inFolder(PRD, 'r16-again-other')
    const third = inFolder(PRD, 'r16-again-third')
    const other = await create(start, markdown('Other.'))
    await patch(other.id, { path: third })
    await remove(other.id)
    const kept = await documentOf(await restore(other.id))
    expect(kept.aliases).toEqual([start])
    expect(kept.header.aliases).toEqual([start])
  })

  test('a restoring that loses the race for a path to another write is a 409, where the answer was a 500', async () => {
    const path = inFolder(PRD, 'r16-racing-back')
    const created = await create(path, markdown('One.'))
    expect((await remove(created.id)).status).toBe(204)
    // Another writer takes the path and holds its row uncommitted. The restoring finds no document there, and meets the unique index when it writes.
    const held = await holdLiveDocumentAt(path)
    let answered: Response | undefined
    const restoring = (async () => {
      const response = await restore(created.id)
      answered = response
      return response
    })()
    try {
      await Bun.sleep(400)
      // It is not answered: it waits for the row the other writer holds.
      expect(answered).toBeUndefined()
      await held.commit()
    } catch (error) {
      // Let the restoring end, so that a failed check does not leave it waiting for a row nobody frees.
      await held.rollback()
      throw error
    }
    const response = await restoring
    // The index refused the path, and the answer is the conflict a client can act on, as it is for a creation and for a move that lose the race. Until the review of R1.6 nothing caught the refusal here, and the answer was a 500.
    expect(response.status).toBe(409)
    const problem = await problemOf(response)
    expect(problem.type).toBe('https://blueprint.example/problems/conflict')
    expect(problem.detail).toContain(path)
    expect(problem.detail).toContain('another path in applications/checkout')
    // Nothing was written: the document is still deleted, and has no event for a restoring.
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(404)
    expect((await auditRows(created.id)).map((event) => event.action)).toEqual([
      'document.created',
      'document.deleted',
    ])
    expect(await jobRows(created.id)).toEqual([1])

    // The way the message names: another path, and the document is back.
    const elsewhere = inFolder(RUNBOOKS, 'r16-racing-back')
    const back = await restore(created.id, { path: elsewhere })
    expect(back.status, await back.clone().text()).toBe(200)
    expect((await documentOf(back)).path).toBe(elsewhere)
    // The other way round: a writer that holds the path and then goes away lets the restoring land.
    const again = inFolder(PRD, 'r16-racing-back-again')
    const second = await create(again, markdown('One.'))
    expect((await remove(second.id)).status).toBe(204)
    const gone = await holdLiveDocumentAt(again)
    const racing = restore(second.id)
    await Bun.sleep(400)
    await gone.rollback()
    const landed = await racing
    expect(landed.status, await landed.clone().text()).toBe(200)
    expect((await documentRow(second.id)).path).toBe(again)
  })

  test('a deleted document comes back into its collection even when the collection was archived meanwhile: a restoring is not a creation', async () => {
    await collections.create(
      { kind: 'application', slug: 'late', name: 'Late', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    const path = inFolder('applications/late/prd', 'r16-late')
    const created = await create(path, markdown('One.', { collection: 'applications/late' }))
    expect((await remove(created.id)).status).toBe(204)
    expect(await collections.archive('application', 'late', alice, nextRequest())).toBe('archived')
    const back = await restore(created.id)
    expect(back.status, await back.clone().text()).toBe(200)
    expect(await documentOf(back)).toMatchObject({ id: created.id, path, revision: 1 })
    // It is a document of an archived collection from then on, and moves inside it as any of them does.
    expect(
      (await patch(created.id, { path: inFolder('applications/late/runbooks', 'r16-late') }))
        .status,
    ).toBe(200)
  })

  test('a restoring names another path in the collection the document was deleted from, and of the same kind of file', async () => {
    const created = await create(inFolder(PRD, 'r16-elsewhere'), markdown('One.'))
    expect((await remove(created.id)).status).toBe(204)
    const elsewhere = [
      ['applications/payments/prd/r16-elsewhere.md', 'was deleted from applications/checkout'],
      // The message names the write that keeps the file: it said "a move" until the review of R1.6.
      [`${PRD}/r16-elsewhere.txt`, 'A restoring keeps the file as it is'],
      ['checkout/r16-elsewhere.md', 'names no file inside a collection'],
    ] as const
    for (const [path, message] of elsewhere) {
      const response = await restore(created.id, { path })
      expect(response.status, path).toBe(400)
      const errors = (await problemOf(response)).errors ?? []
      expect(
        errors.map((issue) => issue.path),
        path,
      ).toEqual(['body.path'])
      expect(errors[0]?.message, path).toContain(message)
    }
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(404)
    const empty = await app.request(`/v1/documents/${created.id}/restore`, {
      method: 'POST',
      headers: json(asAlice()),
    })
    expect(empty.status).toBe(200)
  })

  test('a document cannot be restored once the retention is over', async () => {
    const created = await create(inFolder(PRD, 'r16-retention'), markdown('One.'))
    expect((await remove(created.id)).status).toBe(204)
    // A day past the retention, as the clock would have it.
    await database.pool.query(
      `update documents set deleted_at = now() - interval '${
        RETENTION_DELETED_DAYS + 1
      } days' where id = $1`,
      [created.id],
    )
    const response = await restore(created.id)
    expect(response.status).toBe(409)
    expect((await problemOf(response)).detail).toBe(
      `The document was deleted on ${(await documentRow(created.id)).deleted_at.toISOString()}, more than ${RETENTION_DELETED_DAYS} days ago, and can no longer be restored`,
    )
    expect((await auditRows(created.id)).map((event) => event.action)).toEqual([
      'document.created',
      'document.deleted',
    ])
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(404)
    // Inside the retention it can.
    await database.pool.query(
      `update documents set deleted_at = now() - interval '${
        RETENTION_DELETED_DAYS - 1
      } days' where id = $1`,
      [created.id],
    )
    expect((await restore(created.id)).status).toBe(200)
  })

  test('If-Match is honoured on a deletion and on a restoring', async () => {
    const created = await create(inFolder(PRD, 'r16-precondition'), markdown('One.'))
    const stale = await remove(created.id, { 'If-Match': `"${created.id}-r2"` })
    expect(stale.status).toBe(412)
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(200)
    expect((await remove(created.id, { 'If-Match': `"${created.id}-r1"` })).status).toBe(204)
    const staleRestore = await restore(created.id, undefined, { 'If-Match': `"${created.id}-r2"` })
    expect(staleRestore.status).toBe(412)
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(404)
    expect((await restore(created.id, undefined, { 'If-Match': '*' })).status).toBe(200)
  })

  test('deleting a document and bringing it back need docs:delete, and moving one needs docs:write', async () => {
    const created = await create(inFolder(PRD, 'r16-scopes'), markdown('One.'))
    const refusedDelete = await app.request(`/v1/documents/${created.id}`, {
      method: 'DELETE',
      headers: writer,
    })
    expect(refusedDelete.status).toBe(403)
    expect((await problemOf(refusedDelete)).detail).toContain('"docs:delete"')
    expect(
      (await app.request(`/v1/documents/${created.id}`, { method: 'DELETE', headers: eraser }))
        .status,
    ).toBe(204)
    expect((await get(`/v1/documents/${created.id}`)).status).toBe(404)
    const refusedBack = await app.request(`/v1/documents/${created.id}/restore`, {
      method: 'POST',
      headers: writer,
    })
    expect(refusedBack.status).toBe(403)
    expect((await problemOf(refusedBack)).detail).toContain('"docs:delete"')
    const moved = await app.request(`/v1/documents/${created.id}`, {
      method: 'PATCH',
      headers: { ...json(eraser) },
      body: JSON.stringify({ path: inFolder(PRD, 'r16-scopes-moved') }),
    })
    // The eraser may not write: refused before the document is looked for.
    expect(moved.status).toBe(403)
    expect((await problemOf(moved)).detail).toContain('"docs:write"')
    const back = await app.request(`/v1/documents/${created.id}/restore`, {
      method: 'POST',
      headers: eraser,
    })
    expect(back.status).toBe(200)
    const movedByWriter = await app.request(`/v1/documents/${created.id}`, {
      method: 'PATCH',
      headers: json(writer),
      body: JSON.stringify({ path: inFolder(PRD, 'r16-scopes-moved') }),
    })
    expect(movedByWriter.status).toBe(200)
  })
})
