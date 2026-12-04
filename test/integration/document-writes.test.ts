import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import { cursorOf } from '../../src/domain/cursor'
import { etagOf } from '../../src/domain/documents'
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
import { hostileFiles, pdfFile } from '../helpers/binary-files'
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
const pathOf = (name: string, folder = 'applications/checkout/prd') => `${folder}/${name}.md`

/** A Markdown document with the shortest header that passes, with more lines of header when a test asks. */
function markdown(
  body: string,
  options: { eol?: '\n' | '\r\n'; bom?: boolean; header?: string } = {},
): string {
  const eol = options.eol ?? '\n'
  const lines = [
    '---',
    'title: "Reconcile payments"',
    'type: runbook',
    'collection: applications/checkout',
    'owners: [payments-platform]',
    'runbook: {}',
    ...(options.header === undefined ? [] : options.header.split('\n')),
    '---',
    '',
    '# Reconcile payments',
    '',
    body,
  ]
  return `${options.bom === true ? '\uFEFF' : ''}${lines.join(eol)}`
}

/** The header of a document whose file holds none. */
const reportHeader = {
  title: 'A report',
  type: 'runbook',
  collection: 'applications/checkout',
  owners: ['payments-platform'],
  runbook: {},
}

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
  revision: number
  sha256: string
  size_bytes: number
  updated_at: string
  index_status: string
  indexed_revision: number | null
  header: Record<string, unknown> & {
    authors?: string[]
    status?: string
    approved_by?: string
    approved_at?: string
    summary?: string
  }
}

/** A row of a version, as a query written by hand gives it. A `bigint` comes back as text, so the size is read as text. */
interface VersionRow {
  revision: number
  sha256: string
  header: DocumentBody['header']
  change_note: string | null
  author: string
  author_client_id: string | null
  size_bytes: string
  created_at: Date
}

interface VersionBody {
  revision: number
  author: string
  author_client_id: string | null
  created_at: string
  change_note: string | null
  sha256: string
  size_bytes: number
  header?: DocumentBody['header']
}

const problemOf = async (response: Response): Promise<ProblemBody> =>
  (await response.json()) as ProblemBody
const documentOf = async (response: Response): Promise<DocumentBody> =>
  ((await response.json()) as { document: DocumentBody }).document
const versionListOf = async (response: Response) =>
  (await response.json()) as {
    current_revision: number
    versions: VersionBody[]
    next_cursor: string | null
  }
const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

/** The bytes after the closing fence of a file: what the service must not touch. */
function afterHeader(bytes: Uint8Array): Uint8Array {
  const text = decode(bytes)
  const closing = /\r?\n---[ \t]*(\r?\n)/.exec(text)
  if (closing === null || closing.index === undefined)
    throw new Error('The file has no closing fence')
  const start = encode(text.slice(0, closing.index + closing[0].length)).byteLength
  return bytes.subarray(start)
}

/** The lines of a file's header that the service does not own: the author's. */
function authoredHeaderLines(file: string): string[] {
  const header = /^---\r?\n([\s\S]*?\r?\n)---/.exec(file.replace(/^\uFEFF/, ''))
  if (header === null || header[1] === undefined) throw new Error('The file has no header')
  return header[1]
    .split(/\r?\n/)
    .filter(
      (line) =>
        line !== '' && !/^(id|created|updated|revision|approved_by|approved_at):/.test(line),
    )
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('the writes on a document against PostgreSQL and the object store', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let auth: AuthService
  let collections: CollectionService
  let documents: DocumentService
  let app: ReturnType<typeof createApp>
  /** The same service with a limit of 200 bytes, and an application around it. */
  let smallApp: ReturnType<typeof createApp>
  /** A service client that may read and write documents. */
  let writer: Principal
  let writerCredentials: Record<string, string>
  const logger = pino({ level: 'silent' })
  let request = 0
  const nextRequest = () => `req_${++request}`

  const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })
  const asBob = () => ({ Authorization: basicCredentials('bob', 'bob-password') })

  const buildApp = (service: DocumentService, documentBytes: number) =>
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
      documentBytes,
      assetBytes: ASSET_BYTES,
      publicBaseUrl: PUBLIC_BASE_URL,
    })

  /** The headers of a write: who writes, and the revision the write expects when it expects one. */
  interface Writing {
    ifMatch?: string
    by?: Record<string, string>
  }
  const headersOf = (options: Writing) => ({
    'Content-Type': 'application/json',
    ...(options.by ?? asAlice()),
    ...(options.ifMatch === undefined ? {} : { 'If-Match': options.ifMatch }),
  })

  /** Creates a document over HTTP, as alice unless told otherwise, and fails when it is refused. */
  const create = async (
    name: string,
    content: string | Uint8Array,
    credentials: Record<string, string> = asAlice(),
    extra: object = {},
  ): Promise<DocumentBody> => {
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...credentials },
      body: JSON.stringify({ path: pathOf(name), content, ...extra }),
    })
    expect(response.status, await response.clone().text()).toBe(201)
    return await documentOf(response)
  }

  const putOn = async (
    application: typeof app,
    id: string,
    body: unknown,
    options: Writing = {},
  ): Promise<Response> =>
    application.request(`/v1/documents/${id}/content`, {
      method: 'PUT',
      headers: headersOf(options),
      body: JSON.stringify(body),
    })
  const put = (id: string, body: unknown, options: Writing = {}) => putOn(app, id, body, options)
  const patch = async (id: string, body: unknown, options: Writing = {}): Promise<Response> =>
    app.request(`/v1/documents/${id}`, {
      method: 'PATCH',
      headers: headersOf(options),
      body: JSON.stringify(body),
    })
  const revert = async (id: string, body: unknown, options: Writing = {}): Promise<Response> =>
    app.request(`/v1/documents/${id}/revert`, {
      method: 'POST',
      headers: headersOf(options),
      body: JSON.stringify(body),
    })
  const get = async (
    path: string,
    credentials: Record<string, string> = asAlice(),
  ): Promise<Response> => app.request(path, { headers: credentials })

  /** A file sent as multipart, to create a document or to replace the file of one. */
  const sendMultipart = async (
    id: string | undefined,
    parts: Record<string, string | Uint8Array>,
    options: Writing = {},
  ): Promise<Response> => {
    const form = new FormData()
    for (const [name, value] of Object.entries(parts)) {
      form.set(
        name,
        typeof value === 'string'
          ? value
          : new File([new Uint8Array(value)], name, { type: 'application/octet-stream' }),
      )
    }
    return app.request(id === undefined ? '/v1/documents' : `/v1/documents/${id}/content`, {
      method: id === undefined ? 'POST' : 'PUT',
      headers: {
        ...(options.by ?? asAlice()),
        ...(options.ifMatch === undefined ? {} : { 'If-Match': options.ifMatch }),
      },
      body: form,
    })
  }

  const documentRow = (id: string) =>
    database.pool.query('select * from documents where id = $1', [id]).then((r) => r.rows[0])
  const versionRows = (id: string) =>
    database.pool
      .query('select * from document_versions where document_id = $1 order by revision', [id])
      .then((r) => r.rows as VersionRow[])
  const jobRows = (id: string) =>
    database.pool
      .query("select * from jobs where payload->>'document_id' = $1 order by id", [id])
      .then((r) => r.rows as { payload: { document_id: string; revision: number } }[])
  const auditRows = (id: string) =>
    database.pool
      .query('select * from audit_events where document_id = $1 order by ts, id', [id])
      .then(
        (r) =>
          r.rows as {
            actor: string
            client_id: string | null
            action: string
            revision: number
            request_id: string
            detail: Record<string, unknown>
          }[],
      )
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
   * A service of documents whose write to the object store waits. A test
   * holds a write where it wants it: inside its transaction, with the row of
   * the document locked, before anything is committed.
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
    return { app: buildApp(service, LIMIT), atTheStore, release }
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
    app = buildApp(documents, LIMIT)
    smallApp = buildApp(
      createDocumentService({
        database,
        blobs,
        documentBytes: 200,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        publicBaseUrl: PUBLIC_BASE_URL,
        logger,
      }),
      200,
    )
    const client = await auth.createClient(
      { name: 'pipeline', scopes: ['docs:read', 'docs:write'] },
      alice,
      nextRequest(),
    )
    writer = {
      kind: 'service',
      clientId: client.client.id,
      name: 'pipeline',
      scopes: ['docs:read', 'docs:write'],
    }
    writerCredentials = { Authorization: `Bearer ${client.token}` }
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
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await container.stop()
    await store.stop()
  }, 60_000)

  // ---- The checks that end the slice ----

  test('a service client that sends status approved gets 403 and an audit event, on every kind of write', async () => {
    const refusals = async () =>
      database.pool
        .query(
          "select * from audit_events where action = 'document.approval_refused' order by ts, id",
        )
        .then(
          (r) =>
            r.rows as {
              actor: string
              client_id: string | null
              document_id: string | null
              revision: number | null
              detail: Record<string, unknown>
            }[],
        )
    const APPROVAL_REFUSED =
      'is set to approved, which only a person can do. A service client cannot approve a document'
    const refused = async (response: Response, withPlace: boolean) => {
      expect(response.status).toBe(403)
      const problem = await problemOf(response)
      expect(problem.type).toBe('https://blueprint.example/problems/forbidden')
      expect(problem.detail).toContain('Only a person can set the status of a document to approved')
      expect(problem.errors).toHaveLength(1)
      expect(problem.errors?.[0]).toEqual({
        path: 'status',
        message: APPROVAL_REFUSED,
        ...(withPlace ? { line: 7, column: 1 } : {}),
      })
    }

    // On a creation, from a file and from a header sent as JSON: nothing is created.
    const before = (await refusals()).length
    const creations = [
      {
        path: pathOf('approval-create'),
        content: markdown('A runbook.', { header: 'status: approved' }),
      },
      {
        path: 'applications/checkout/runbooks/approval-create.csv',
        content: 'day,amount\n',
        header: { ...reportHeader, status: 'approved' },
      },
    ]
    for (const [index, body] of creations.entries()) {
      const response = await app.request('/v1/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...writerCredentials },
        body: JSON.stringify(body),
      })
      await refused(response, index === 0)
    }
    expect(
      (
        await database.pool.query(
          'select count(*)::int as n from documents where path = any($1::text[])',
          [creations.map((body) => body.path)],
        )
      ).rows,
    ).toEqual([{ n: 0 }])

    // On a document that exists, on a replacement, a change of the header and a revert.
    const document = await create('approval-on-writes', markdown('A runbook.'))
    const versionsBefore = (await versionRows(document.id)).length
    await refused(
      await put(
        document.id,
        { content: markdown('A runbook, again.', { header: 'status: approved' }) },
        { by: writerCredentials },
      ),
      true,
    )
    await refused(
      await patch(document.id, { header: { status: 'approved' } }, { by: writerCredentials }),
      false,
    )
    // A version that says approved, made by a person, which the document then left.
    await patch(document.id, { header: { status: 'approved' } })
    await patch(document.id, { header: { status: 'in-review' } })
    const nowVersions = (await versionRows(document.id)).length
    // The version says approved in its file, and the refusal says where.
    await refused(await revert(document.id, { revision: 2 }, { by: writerCredentials }), true)
    expect((await versionRows(document.id)).length).toBe(nowVersions)
    expect((await documentRow(document.id)).status).toBe('in-review')
    expect(versionsBefore).toBe(1)

    // Every refusal is in the audit trail, naming who tried, how, and the document when there is one.
    const events = await refusals()
    expect(events).toHaveLength(before + 5)
    // A document that is not created yet is named by its path alone; one that exists is named by its id too.
    const onDocument = { document: { id: document.id, path: document.path } }
    expect(
      events.slice(before).map((event) => [event.document_id, event.revision, event.detail]),
    ).toEqual([
      [null, null, { kind: 'create', path: creations[0]?.path }],
      [null, null, { kind: 'create', path: creations[1]?.path }],
      [document.id, null, { kind: 'content', path: document.path, ...onDocument }],
      [document.id, null, { kind: 'header', path: document.path, ...onDocument }],
      [document.id, null, { kind: 'revert', path: document.path, ...onDocument }],
    ])
    for (const event of events.slice(before)) {
      expect(event.actor).toBe('pipeline')
      expect(event.client_id).toBe(writer.kind === 'service' ? writer.clientId : null)
    }

    // A document that is approved stays approved whatever a service client writes to it: that is not an approval.
    await patch(document.id, { header: { status: 'approved' } })
    const kept = await put(
      document.id,
      { content: markdown('Approved text, corrected.', { header: 'status: approved' }) },
      { by: writerCredentials },
    )
    expect(kept.status).toBe(200)
    expect((await documentOf(kept)).header).toMatchObject({
      status: 'approved',
      approved_by: 'alice',
    })
  })

  test('a stale If-Match gets 412 on every write, and nothing is written', async () => {
    const document = await create('if-match', markdown('One.'))
    const { id } = document
    // A write without If-Match is unconditional: the last write wins.
    const second = await put(id, { content: markdown('Two.') })
    expect(second.status).toBe(200)
    expect((await documentOf(second)).revision).toBe(2)

    const before = await behind(id)
    const stale = `"${id}-r1"`
    for (const response of [
      await put(id, { content: markdown('Three.') }, { ifMatch: stale }),
      await patch(id, { header: { title: 'Changed' } }, { ifMatch: stale }),
      await revert(id, { revision: 1 }, { ifMatch: stale }),
      // The ETag of another document, a weak validator, and something that is no ETag.
      await put(
        id,
        { content: markdown('Three.') },
        { ifMatch: '"0193f3a0-6c1e-7c52-9b2e-3f6a9d0bffff-r2"' },
      ),
      await put(id, { content: markdown('Three.') }, { ifMatch: `W/"${id}-r2"` }),
      await put(id, { content: markdown('Three.') }, { ifMatch: '2' }),
    ]) {
      expect(response.status).toBe(412)
      const problem = await problemOf(response)
      expect(problem.type).toBe('https://blueprint.example/problems/precondition-failed')
      expect(problem.title).toBe('Precondition failed')
      expect(problem.detail).toContain(`The document is at revision 2, whose ETag is "${id}-r2"`)
    }
    expect(await behind(id)).toEqual(before)

    // The ETag of the current revision passes, in quotes or without, so does * and a list that holds it.
    expect((await put(id, { content: markdown('Three.') }, { ifMatch: `"${id}-r2"` })).status).toBe(
      200,
    )
    expect(
      (await patch(id, { header: { title: 'Changed once' } }, { ifMatch: `${id}-r3` })).status,
    ).toBe(200)
    expect((await patch(id, { header: { milestone: 'v1' } }, { ifMatch: '*' })).status).toBe(200)
    expect(
      (await put(id, { content: markdown('Four.') }, { ifMatch: `"${id}-r9", "${id}-r5"` })).status,
    ).toBe(200)
    expect((await documentRow(id)).current_revision).toBe(6)
  })

  test('identical content creates no version', async () => {
    // The same bytes as the stored file: what a client sends that read the document and changed nothing.
    const document = await create('identical', markdown('The same text.'))
    const { id } = document
    const stored = await storedBytes(document.sha256)
    const oneVersion = { versions: 1, jobs: 1, events: 1 }
    expect(await behind(id)).toEqual(oneVersion)
    const again = await put(id, {
      content: decode(stored),
      change_note: 'A note that has no version to go with',
    })
    expect(again.status).toBe(200)
    const body = await documentOf(again)
    expect(body.revision).toBe(1)
    expect(body.updated_at).toBe(document.updated_at)
    expect(body.sha256).toBe(document.sha256)
    expect(again.headers.get('ETag')).toBe(etagOf(body))
    expect(await behind(id)).toEqual(oneVersion)

    // A file that differs only in the lines the service stamps, which it leaves out: what a pipeline sends that kept its own source.
    const source = await put(id, { content: markdown('The same text.') })
    expect(source.status).toBe(200)
    expect((await documentOf(source)).revision).toBe(1)
    // One that carries them with a comment of its own: the values are checked, and nothing else differs.
    const commented = decode(stored).replace(/^revision: 1$/m, 'revision: 1   # the first')
    const withComment = await put(id, { content: commented })
    expect(withComment.status).toBe(200)
    expect((await documentOf(withComment)).revision).toBe(1)
    // A line the service owns that says something else is refused, as always.
    const wrong = await put(id, {
      content: decode(stored).replace(/^revision: 1$/m, 'revision: 5'),
    })
    expect(wrong.status).toBe(422)
    expect((await problemOf(wrong)).errors?.[0]).toMatchObject({
      path: 'revision',
      message:
        'does not match the document: the service holds 1. Leave the line out, or keep that value',
      line: 10,
      column: 1,
    })
    expect(await behind(id)).toEqual(oneVersion)

    // A document whose file holds no header: the same file and the same header as at the creation.
    const report = await create('identical-report', 'day,amount\n', asAlice(), {
      path: 'applications/checkout/runbooks/identical-report.csv',
      header: reportHeader,
    })
    const sameReport = await put(report.id, { content: 'day,amount\n', header: reportHeader })
    expect(sameReport.status).toBe(200)
    expect((await documentOf(sameReport)).revision).toBe(1)
    expect(await behind(report.id)).toEqual(oneVersion)
    // The file is not the same: that is a version.
    const otherFile = await put(report.id, {
      content: 'day,amount\n2026-11-29,1\n',
      header: reportHeader,
    })
    expect((await documentOf(otherFile)).revision).toBe(2)

    // A patch that changes nothing, and one that sends back the fields the service owns.
    const unchanged = await patch(id, {
      header: { title: 'Reconcile payments', runbook: {}, id, revision: 1 },
      change_note: 'Nothing moved',
    })
    expect(unchanged.status).toBe(200)
    expect((await documentOf(unchanged)).revision).toBe(1)
    expect(await behind(id)).toEqual(oneVersion)

    // Reverting to the current version.
    const current = await revert(id, { revision: 1 })
    expect(current.status).toBe(200)
    expect((await documentOf(current)).revision).toBe(1)
    expect(await behind(id)).toEqual(oneVersion)
  })

  test('a write that changes nothing answers with the warnings of its header, as any write does', async () => {
    const header = 'related: [/applications/checkout/prd/missing.md]'
    const creation = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: JSON.stringify({
        path: pathOf('unchanged-warnings'),
        content: markdown('One.', { header }),
      }),
    })
    const creationBody = (await creation.json()) as { document: DocumentBody; warnings: unknown }
    const { id } = creationBody.document
    const warning = {
      path: 'related.0',
      message: 'names a document that does not exist: /applications/checkout/prd/missing.md',
      line: 7,
      column: 11,
    }
    expect(creation.status).toBe(201)
    expect(creationBody.warnings).toEqual([warning])
    // The source of a pipeline, without the lines the service stamps; the stored file; a revert to the current version.
    const source = await put(id, { content: markdown('One.', { header }) })
    const stored = await put(id, {
      content: decode(await storedBytes(creationBody.document.sha256)),
    })
    const current = await revert(id, { revision: 1 })
    for (const [label, response] of [
      ['the source', source],
      ['the stored file', stored],
      ['a revert to the current version', current],
    ] as const) {
      expect(response.status, label).toBe(200)
      const body = (await response.json()) as { document: { revision: number }; warnings: unknown }
      expect(body.document.revision, label).toBe(1)
      expect(body.warnings, label).toEqual([warning])
    }
    expect(await behind(id)).toEqual({ versions: 1, jobs: 1, events: 1 })
  })

  // ---- Replacing the file ----

  test('a replacement makes a version with its author, its time, its note, its checksum and its size', async () => {
    const created = await create('replaced', markdown('One.'))
    const file = markdown('Two, with an emoji 💶.')
    const response = await put(
      created.id,
      { content: file, change_note: '  Add the euro  ' },
      { ifMatch: etagOf(created) },
    )
    expect(response.status).toBe(200)
    const replaced = await documentOf(response)
    expect(replaced).toMatchObject({
      id: created.id,
      path: created.path,
      revision: 2,
      index_status: 'pending',
      indexed_revision: null,
    })
    expect(replaced.updated_at > created.updated_at).toBe(true)
    expect(response.headers.get('ETag')).toBe(`"${created.id}-r2"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    // The stored file is the one sent, with the service fields written anew; the checksum and the size are its own.
    const stored = await storedBytes(replaced.sha256)
    expect(authoredHeaderLines(decode(stored))).toEqual(authoredHeaderLines(file))
    expect(afterHeader(stored)).toEqual(afterHeader(encode(file)))
    expect(decode(stored)).toMatch(
      new RegExp(
        `runbook: {}\nid: ${created.id}\ncreated: \\d{4}-\\d{2}-\\d{2}\nupdated: ${replaced.header.updated}\nrevision: 2\n---\n`,
      ),
    )
    expect(replaced.size_bytes).toBe(stored.byteLength)
    expect(replaced.header.revision).toBe(2)
    expect(await bytesOf(await get(`/v1/documents/${created.id}/content`))).toEqual(stored)

    const [first, second] = await versionRows(created.id)
    expect(first).toMatchObject({
      revision: 1,
      author: 'alice',
      author_client_id: null,
      change_note: null,
    })
    expect(second).toMatchObject({
      revision: 2,
      author: 'alice',
      author_client_id: null,
      change_note: 'Add the euro',
      sha256: replaced.sha256,
      size_bytes: String(stored.byteLength),
    })
    expect(second?.created_at).toBeInstanceOf(Date)
    expect(second?.created_at.getTime()).toBeLessThanOrEqual(Date.now())
    // Each version has its indexing job.
    expect((await jobRows(created.id)).map((job) => job.payload.revision)).toEqual([1, 2])
    expect(await documentRow(created.id)).toMatchObject({
      current_revision: 2,
      current_sha256: replaced.sha256,
      index_status: 'pending',
      indexed_revision: null,
    })

    const events = await auditRows(created.id)
    expect(events[0]?.action).toBe('document.created')
    const change = events[1] as (typeof events)[number]
    expect(change).toMatchObject({
      actor: 'alice',
      client_id: null,
      action: 'document.updated',
      revision: 2,
      request_id: response.headers.get('X-Request-Id'),
      detail: {
        kind: 'content',
        from_revision: 1,
        revision: 2,
        change_note: 'Add the euro',
        authors: ['alice'],
        size_bytes: stored.byteLength,
        sha256: replaced.sha256,
      },
    })
    // One field of the header changed with the text: the summary, which is the first paragraph of the body.
    expect(change.detail.fields).toEqual(['summary'])
    expect(change.detail).not.toHaveProperty('status')
  })

  test('a replacement keeps the body byte for byte, with Windows line endings and a byte order mark', async () => {
    const created = await create('replaced-crlf', markdown('One.\r\n', { eol: '\r\n' }))
    const file = `\uFEFF${markdown('Two. 💶\r\nRead the report.\r\n', { eol: '\r\n' })}`
    const replaced = await documentOf(await put(created.id, { content: file }))
    const stored = await storedBytes(replaced.sha256)
    expect(afterHeader(stored)).toEqual(afterHeader(encode(file)))
    expect(stored[0]).toBe(0xef) // the byte order mark stays
    expect(decode(stored)).toMatch(
      /runbook: \{\}\r\nid: [\da-f-]{36}\r\ncreated: \d{4}-\d{2}-\d{2}\r\nupdated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\r\nrevision: 2\r\n---\r\n/,
    )
    expect(authoredHeaderLines(decode(stored))).toEqual(authoredHeaderLines(file))
  })

  test('a replacement whose header changes the status records the change', async () => {
    const created = await create('status-by-file', markdown('One.'))
    const response = await put(created.id, {
      content: markdown('Two.', { header: 'status: in-review' }),
    })
    const replaced = await documentOf(response)
    expect(replaced.header.status).toBe('in-review')
    expect((await documentRow(created.id)).status).toBe('in-review')
    const events = await auditRows(created.id)
    expect(events.at(-1)).toMatchObject({
      action: 'document.updated',
      // The summary changed with it: it is the first paragraph of the body, which is another now.
      detail: {
        kind: 'content',
        status: { from: 'draft', to: 'in-review' },
        fields: ['status', 'summary'],
      },
    })
  })

  test('an update keeps the authors a document was given, and adds whoever writes', async () => {
    // The header names no author: the service filled in the account that created the document.
    const filled = await create('authors-filled', markdown('One.'))
    expect(filled.header.authors).toEqual(['alice'])
    const byBob = await documentOf(
      await put(filled.id, { content: markdown('Two.') }, { by: asBob() }),
    )
    expect(byBob.header.authors).toEqual(['alice', 'bob'])
    const byBobAgain = await documentOf(
      await put(filled.id, { content: markdown('Three.') }, { by: asBob() }),
    )
    expect(byBobAgain.header.authors).toEqual(['alice', 'bob'])
    const byPipeline = await documentOf(
      await put(filled.id, { content: markdown('Four.') }, { by: writerCredentials }),
    )
    expect(byPipeline.header.authors).toEqual(['alice', 'bob', 'pipeline'])
    // The file never gets a line the author did not write.
    expect(
      authoredHeaderLines(decode(await storedBytes(byPipeline.sha256))).some((line) =>
        line.startsWith('authors'),
      ),
    ).toBe(false)

    // The header names its authors: every write keeps them as written.
    const declared = await create(
      'authors-declared',
      markdown('One.', { header: 'authors: [david]' }),
    )
    const kept = await documentOf(
      await put(
        declared.id,
        { content: markdown('Two.', { header: 'authors: [david]' }) },
        { by: asBob() },
      ),
    )
    expect(kept.header.authors).toEqual(['david'])
  })

  test('a header whose list of authors is empty names no author, on every write', async () => {
    // Found while the page on the header of the guide was written (R1.D3): the
    // header module compared the file's `authors: []` with the authors the
    // service had filled in, so every write of such a file was a 500.
    // The document was created with a header that names no authors at all.
    const filled = await create('authors-empty', markdown('One.'))
    expect(filled.header.authors).toEqual(['alice'])
    const second = await put(
      filled.id,
      { content: markdown('Two.', { header: 'authors: []' }) },
      { by: asBob() },
    )
    expect(second.status, await second.clone().text()).toBe(200)
    const replaced = await documentOf(second)
    expect(replaced.revision).toBe(2)
    expect(replaced.header.authors).toEqual(['alice', 'bob'])
    // The line stays as its author wrote it.
    expect(authoredHeaderLines(decode(await storedBytes(replaced.sha256)))).toContain('authors: []')
    // And once more over the file that holds the empty list.
    const third = await put(filled.id, { content: markdown('Three.', { header: 'authors: []' }) })
    expect(third.status, await third.clone().text()).toBe(200)
    const again = await documentOf(third)
    expect(again.revision).toBe(3)
    expect(again.header.authors).toEqual(['alice', 'bob'])
    // Created with the empty list: the list names no author, and the creator is one.
    const empty = await create(
      'authors-empty-at-creation',
      markdown('One.', { header: 'authors: []' }),
    )
    expect(empty.header.authors).toEqual(['alice'])
  })

  test('a file that holds the marker that ends a document of YAML writes nothing on a replacement or an upload', async () => {
    // Found in the second review of R1.D3: such a file was stamped after its marker, did not
    // read back, and the answer was 500 (the creation is in documents.test.ts).
    const created = await create('document-end', markdown('One.'))
    const replaced = await put(created.id, { content: markdown('Two.', { header: '...' }) })
    const text = await replaced.text()
    expect(replaced.status, text).toBe(422)
    expect(JSON.parse(text).errors[0]).toMatchObject({
      path: 'header',
      message: expect.stringContaining('`...` ends a YAML document'),
    })
    const read = await documentOf(await get(`/v1/documents/${created.id}`))
    expect(read.revision).toBe(1)
    expect(decode(await storedBytes(read.sha256))).toContain('# Reconcile payments')
    // The same file as multipart.
    const uploaded = await sendMultipart(created.id, {
      file: encode(markdown('Three.', { header: '... # done' })),
    })
    expect(uploaded.status, await uploaded.text()).toBe(422)
    expect((await versionRows(created.id)).length).toBe(1)
  })

  test('the file of a document whose type is read from its bytes is read again on a replacement', async () => {
    const pdf = {
      path: 'applications/checkout/slides/deck.pdf',
      header: JSON.stringify({
        title: 'A deck',
        type: 'guide',
        collection: 'applications/checkout',
        owners: ['payments-platform'],
        guide: { applies_to: ['applications/checkout'] },
      }),
    }
    const created = await sendMultipart(undefined, { ...pdf, file: pdfFile() })
    expect(created.status).toBe(201)
    const { id } = await documentOf(created)
    const lies = await sendMultipart(id, { file: hostileFiles.png(), header: pdf.header })
    expect(lies.status).toBe(422)
    expect((await problemOf(lies)).errors?.[0]).toMatchObject({
      path: 'body.file',
      message: 'is not a .pdf file: its bytes are those of a .png file',
    })
    expect((await versionRows(id)).length).toBe(1)
    // A good replacement makes the second version, with the header sent beside the file. The same file again would be no change (FR-V4).
    const again = await sendMultipart(id, { file: pdfFile(), header: pdf.header })
    expect(again.status).toBe(200)
    expect((await documentOf(again)).revision).toBe(1)
    const otherDeck = new Uint8Array([...pdfFile(), ...encode('% A second version of the deck\n')])
    const replaced = await sendMultipart(id, {
      file: otherDeck,
      header: pdf.header,
      change_note: 'A second version',
    })
    expect(replaced.status).toBe(200)
    const body = await documentOf(replaced)
    expect(body.revision).toBe(2)
    expect(body.header.title).toBe('A deck')
    // The content answers with the bytes of the file, as a download.
    const content = await get(`/v1/documents/${id}/content`)
    expect(content.headers.get('Content-Disposition')).toBe('attachment; filename="deck.pdf"')
    expect(await bytesOf(content)).toEqual(otherDeck)
  })

  test('a replacement whose file cannot be read is refused as the creation of that file is, with the place of the fault', async () => {
    const created = await create('unreadable', markdown('One.'))
    const { id } = created
    const before = await behind(id)
    const files = [
      // A list that is never closed.
      markdown('One.').replace('title: "Reconcile payments"', 'title: [unclosed'),
      // No header at all.
      '# No header\n\nBody.\n',
      // A key written twice.
      markdown('One.').replace(
        'owners: [payments-platform]',
        'owners: [payments-platform]\nowners: [team]',
      ),
    ]
    for (const [index, content] of files.entries()) {
      const replaced = await put(id, { content })
      const creation = await app.request('/v1/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...asAlice() },
        body: JSON.stringify({ path: pathOf(`unreadable-${index}`), content }),
      })
      expect(creation.status, `file ${index}`).toBe(422)
      expect(replaced.status, `file ${index}`).toBe(422)
      const problem = await problemOf(replaced)
      expect(problem.errors, `file ${index}`).toEqual((await problemOf(creation)).errors)
      expect(problem.errors?.[0]?.line, `file ${index}`).toBeTypeOf('number')
    }
    expect(await behind(id)).toEqual(before)
  })

  test('a replacement over the limit of a document is a 413, and nothing is written', async () => {
    const created = await create('too-large', markdown('Short.'))
    const response = await putOn(smallApp, created.id, { content: markdown('x'.repeat(500)) })
    expect(response.status).toBe(413)
    expect((await problemOf(response)).detail).toContain('at most 200 bytes')
    expect((await versionRows(created.id)).length).toBe(1)
  })

  // ---- Changing the header ----

  test('a change of the header rewrites only the lines of the fields that change', async () => {
    const created = await create(
      'patched',
      markdown('The body.\r\nWith two lines.\r\n', { eol: '\r\n', bom: true }),
    )
    const storedBefore = await storedBytes(created.sha256)
    const response = await patch(created.id, {
      header: {
        title: 'Reconcile payments in Europe',
        tags: ['payments', 'europe'],
        runbook: { applications: ['applications/checkout'] },
      },
      change_note: 'Say where',
    })
    expect(response.status).toBe(200)
    const patched = await documentOf(response)
    expect(patched.revision).toBe(2)
    expect(patched.header).toMatchObject({
      title: 'Reconcile payments in Europe',
      tags: ['payments', 'europe'],
      runbook: { applications: ['applications/checkout'], infrastructure: [] },
    })
    const stored = await storedBytes(patched.sha256)
    // What follows the header is the same as before, byte for byte, and the lines the author wrote stay where they were.
    expect(afterHeader(stored)).toEqual(afterHeader(storedBefore))
    expect(stored[0]).toBe(0xef)
    expect(authoredHeaderLines(decode(stored))).toEqual([
      'title: Reconcile payments in Europe',
      'type: runbook',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'runbook:',
      '  applications:',
      '    - applications/checkout',
      'tags:',
      '  - payments',
      '  - europe',
    ])
    expect(decode(stored)).toMatch(
      /\r\nupdated: [^\r]+\r\nrevision: 2\r\ntags:\r\n {2}- payments\r\n {2}- europe\r\n---\r\n/,
    )

    // A field set to null loses its lines; a block keeps its other fields when one of them is merged.
    const second = await documentOf(
      await patch(created.id, {
        header: { tags: null, labels: { team: 'payments', tier: 'critical' } },
      }),
    )
    expect(second.header.tags).toEqual([])
    expect(second.header.labels).toEqual({ team: 'payments', tier: 'critical' })
    const third = await documentOf(
      await patch(created.id, { header: { labels: { team: 'billing' } } }),
    )
    expect(third.header.labels).toEqual({ team: 'billing', tier: 'critical' })
    expect(authoredHeaderLines(decode(await storedBytes(third.sha256)))).toEqual([
      'title: Reconcile payments in Europe',
      'type: runbook',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'runbook:',
      '  applications:',
      '    - applications/checkout',
      'labels:',
      '  team: billing',
      '  tier: critical',
    ])
    expect(afterHeader(await storedBytes(third.sha256))).toEqual(afterHeader(storedBefore))

    const versions = await versionRows(created.id)
    expect(versions.map((version) => [version.revision, version.change_note])).toEqual([
      [1, null],
      [2, 'Say where'],
      [3, null],
      [4, null],
    ])
    const events = await auditRows(created.id)
    expect(events.map((event) => event.action)).toEqual([
      'document.created',
      'document.updated',
      'document.updated',
      'document.updated',
    ])
    expect(events[1]).toMatchObject({
      action: 'document.updated',
      revision: 2,
      request_id: response.headers.get('X-Request-Id'),
      detail: {
        kind: 'header',
        from_revision: 1,
        change_note: 'Say where',
        authors: ['alice'],
        fields: ['runbook', 'tags', 'title'],
        size_bytes: patched.size_bytes,
        sha256: patched.sha256,
      },
    })
    expect(events[2]?.detail).toMatchObject({
      kind: 'header',
      from_revision: 2,
      fields: ['labels', 'tags'],
    })
    expect(events[3]?.detail).toMatchObject({
      kind: 'header',
      from_revision: 3,
      fields: ['labels'],
    })
    expect((await jobRows(created.id)).map((job) => job.payload.revision)).toEqual([1, 2, 3, 4])
  })

  test('a change of the header of a document whose file holds none changes the header and leaves the file', async () => {
    const created = await create('patched-report', 'day,amount\n', asAlice(), {
      path: 'applications/checkout/runbooks/patched-report.csv',
      header: reportHeader,
    })
    const response = await patch(created.id, {
      header: { title: 'A report of the day', status: 'in-review' },
    })
    expect(response.status).toBe(200)
    const patched = await documentOf(response)
    expect(patched.revision).toBe(2)
    expect(patched.sha256).toBe(created.sha256)
    expect(patched.size_bytes).toBe(created.size_bytes)
    expect(patched.header).toMatchObject({ title: 'A report of the day', status: 'in-review' })
    expect((await documentRow(created.id)).title).toBe('A report of the day')
    const versions = await versionRows(created.id)
    expect(versions[1]?.sha256).toBe(created.sha256)
  })

  test('a change of the type brings the block of the new type and takes the old one', async () => {
    const created = await create('retyped', markdown('The body.'))
    const both = await patch(created.id, {
      header: { type: 'guide', guide: { applies_to: ['applications/checkout'] } },
    })
    expect(both.status).toBe(422)
    expect((await problemOf(both)).errors?.[0]).toMatchObject({
      path: 'runbook',
      message:
        'is the block of a document of type runbook, and a header has only the block of its own type',
    })
    expect((await versionRows(created.id)).length).toBe(1)

    const response = await patch(created.id, {
      header: { type: 'guide', runbook: null, guide: { applies_to: ['applications/checkout'] } },
    })
    expect(response.status).toBe(200)
    const retyped = await documentOf(response)
    expect(retyped.header.type).toBe('guide')
    expect(retyped.header.runbook).toBeUndefined()
    expect(authoredHeaderLines(decode(await storedBytes(retyped.sha256)))).toEqual([
      'title: "Reconcile payments"',
      'type: guide',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'guide:',
      '  applies_to:',
      '    - applications/checkout',
    ])
  })

  test('what a change of the header refuses, naming the field', async () => {
    const created = await create('patch-refused', markdown('The body.'))
    const { id } = created
    const before = await behind(id)
    const cases: [body: unknown, path: string, partOfMessage: string][] = [
      [{ header: { status: 'apprved' } }, 'status', 'must be one of:'],
      [{ header: { statu: 'draft' } }, 'statu', 'Did you mean "status"?'],
      [{ header: { revision: 7 } }, 'revision', 'does not match the document: the service holds 1'],
      [
        { header: { aliases: ['applications/checkout/prd/old.md'] } },
        'aliases',
        'does not match the document: the service holds []',
      ],
      [
        { header: { labels: { team: 'not a label value!' } } },
        'labels.team',
        'is not a label value',
      ],
      // The collection is where the path places the document.
      [
        { header: { collection: 'applications/ledger' } },
        'collection',
        'names applications/ledger, but the path of the document places it in applications/checkout',
      ],
    ]
    for (const [body, path, partOfMessage] of cases) {
      const response = await patch(id, body)
      expect(response.status, JSON.stringify(body)).toBe(422)
      const problem = await problemOf(response)
      expect(problem.title, JSON.stringify(body)).toBe('Header validation failed')
      expect(problem.errors?.[0]?.path, JSON.stringify(body)).toBe(path)
      expect(problem.errors?.[0]?.message, JSON.stringify(body)).toContain(partOfMessage)
      // The header was sent as JSON, so its issues have no place in a file.
      expect(problem.errors?.[0]?.line, JSON.stringify(body)).toBeUndefined()
    }
    expect(await behind(id)).toEqual(before)
  })

  test('a change of the header is refused when it would break an anchor of the file', async () => {
    const created = await create(
      'anchored',
      markdown('The body.', {
        header: 'labels: &labels { team: payments }\nx_copy: *labels',
      }),
    )
    const refused = await patch(created.id, { header: { labels: { team: 'billing' } } })
    expect(refused.status).toBe(422)
    expect((await problemOf(refused)).errors?.[0]).toMatchObject({
      path: 'header',
      message: expect.stringContaining(
        'uses a YAML anchor that a field to change defines, and another field stands for it',
      ),
    })
    expect((await versionRows(created.id)).length).toBe(1)
    // A field that does not define the anchor may change.
    const other = await patch(created.id, { header: { title: 'Reconcile payments everywhere' } })
    expect(other.status).toBe(200)
  })

  test('a person approves a document through its header, and the audit trail says so', async () => {
    const created = await create('approved', markdown('The body.'))
    const response = await patch(created.id, { header: { status: 'approved' } })
    expect(response.status).toBe(200)
    const approved = await documentOf(response)
    expect(approved.header).toMatchObject({ status: 'approved', approved_by: 'alice' })
    expect(approved.header.approved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(await documentRow(created.id)).toMatchObject({
      status: 'approved',
      approved_by: 'alice',
    })
    const content = decode(await bytesOf(await get(`/v1/documents/${created.id}/content`)))
    expect(content).toContain(`approved_by: alice\napproved_at: ${approved.header.approved_at}`)
    const events = await auditRows(created.id)
    expect(events.at(-1)?.detail).toMatchObject({
      kind: 'header',
      status: { from: 'draft', to: 'approved' },
      approved_by: 'alice',
      approved_at: approved.header.approved_at,
      fields: ['status'],
    })
    // Approving again changes nothing: the record of the first approval stays.
    const again = await documentOf(await patch(created.id, { header: { status: 'approved' } }))
    expect(again.revision).toBe(approved.revision)
    expect(again.header.approved_at).toBe(approved.header.approved_at)
    // The record stays after the document leaves the status.
    const left = await documentOf(await patch(created.id, { header: { status: 'in-review' } }))
    expect(left.header).toMatchObject({
      status: 'in-review',
      approved_by: 'alice',
      approved_at: approved.header.approved_at,
    })
  })

  test('the summary a header lacks comes from the body, and a change cannot take it away', async () => {
    const created = await create('summary', markdown('The first paragraph.\n\nThe second one.'))
    expect(created.header.summary).toBe('The first paragraph.')
    const takenOut = await patch(created.id, { header: { summary: null } })
    expect(takenOut.status).toBe(200)
    expect((await documentOf(takenOut)).revision).toBe(1)
    const written = await documentOf(
      await patch(created.id, { header: { summary: 'Written by hand.' } }),
    )
    expect(written.revision).toBe(2)
    expect(written.header.summary).toBe('Written by hand.')
    expect(authoredHeaderLines(decode(await storedBytes(written.sha256)))).toContain(
      'summary: Written by hand.',
    )
    // Taken out again, the summary is the one of the body.
    const derivedAgain = await documentOf(await patch(created.id, { header: { summary: null } }))
    expect(derivedAgain.revision).toBe(3)
    expect(derivedAgain.header.summary).toBe('The first paragraph.')
  })

  test('a field a patch takes out leaves the file, and its default is not written', async () => {
    const created = await create(
      'taken-out',
      markdown('The first paragraph.\n\nThe second one.', {
        header: 'status: in-review\nlanguage: fr\nsummary: "Hand."\nclassification: internal',
      }),
    )
    const { id } = created
    const linesOfHeader = async (sha256: string) =>
      authoredHeaderLines(decode(await storedBytes(sha256)))
    const kept = [
      'title: "Reconcile payments"',
      'type: runbook',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'runbook: {}',
    ]
    expect(await linesOfHeader(created.sha256)).toEqual([
      ...kept,
      'status: in-review',
      'language: fr',
      'summary: "Hand."',
      'classification: internal',
    ])
    // Each takes its default, as a header left without the field reads it; the default is the service's, and is never written.
    let last = created
    for (const [field, value] of [
      ['status', 'draft'],
      ['language', 'en'],
      ['summary', 'The first paragraph.'],
      // The default of the collection of these tests.
      ['classification', 'confidential'],
    ] as const) {
      const response = await patch(id, { header: { [field]: null } })
      expect(response.status, field).toBe(200)
      last = await documentOf(response)
      expect(last.header[field], field).toBe(value)
      expect(
        (await linesOfHeader(last.sha256)).filter((line) => line.startsWith(field)),
        field,
      ).toEqual([])
    }
    expect(await linesOfHeader(last.sha256)).toEqual(kept)
    // The summary is the one of the body again: it follows the body when the first paragraph changes.
    const stored = decode(await storedBytes(last.sha256))
    const moved = await documentOf(
      await put(id, {
        content: stored.replace('The first paragraph.', 'Another first paragraph.'),
      }),
    )
    expect(moved.header.summary).toBe('Another first paragraph.')
    expect(moved.revision).toBe(6)
    expect((await auditRows(id)).map((event) => event.detail.status)).toEqual([
      undefined,
      { from: 'in-review', to: 'draft' },
      undefined,
      undefined,
      undefined,
      undefined,
    ])

    // The authors of a header that names none are kept, with the writer added; the file is not given a line for them.
    const authored = await create('authors-taken-out', markdown('Body.'))
    const byBob = await patch(authored.id, { header: { authors: null } }, { by: asBob() })
    expect(byBob.status).toBe(200)
    const both = await documentOf(byBob)
    expect(both.header.authors).toEqual(['alice', 'bob'])
    expect(both.revision).toBe(2)
    expect((await linesOfHeader(both.sha256)).some((line) => line.startsWith('authors'))).toBe(
      false,
    )

    // A field the file writes with the value its default gives is not taken out: nothing would change, so no version is made and the line stays (architecture.md, section 9.2).
    const already = await create(
      'taken-out-already-default',
      markdown('Body.', { header: 'language: en' }),
    )
    const unchanged = await behind(already.id)
    const stayed = await patch(already.id, { header: { language: null } })
    expect(stayed.status).toBe(200)
    expect((await documentOf(stayed)).revision).toBe(1)
    expect(await behind(already.id)).toEqual(unchanged)
    expect(await linesOfHeader(already.sha256)).toContain('language: en')
  })

  // ---- Versions ----

  test('the versions of a document are listed newest first, a page at a time', async () => {
    const created = await create('listed', markdown('One.'))
    const { id } = created
    for (const text of ['Two.', 'Three.', 'Four.', 'Five.']) {
      expect((await put(id, { content: markdown(text), change_note: text })).status).toBe(200)
    }
    const first = await get(`/v1/documents/${id}/versions?limit=2`)
    expect(first.status).toBe(200)
    expect(first.headers.get('ETag')).toBe(`"${id}-r5"`)
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache')
    const page1 = await versionListOf(first)
    expect(page1.current_revision).toBe(5)
    expect(
      page1.versions.map((version) => [version.revision, version.author, version.change_note]),
    ).toEqual([
      [5, 'alice', 'Five.'],
      [4, 'alice', 'Four.'],
    ])
    expect(page1.versions[0]).toMatchObject({
      author_client_id: null,
      sha256: expect.stringMatching(/^[\da-f]{64}$/),
      size_bytes: expect.any(Number),
      created_at: expect.stringMatching(/^\d{4}-/),
    })
    expect(page1.next_cursor).toBe(cursorOf({ revision: 4 }))

    // A paged walk neither repeats nor skips a version.
    const seen: number[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = await versionListOf(
        await get(
          `/v1/documents/${id}/versions?limit=2${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
        ),
      )
      seen.push(...page.versions.map((version) => version.revision))
      cursor = page.next_cursor
      pages += 1
    } while (cursor !== null)
    expect(seen).toEqual([5, 4, 3, 2, 1])
    expect(pages).toBe(3)
    // Without a limit, a page holds every version; a cursor past the first version gives an empty page.
    expect((await versionListOf(await get(`/v1/documents/${id}/versions`))).versions).toHaveLength(
      5,
    )
    const empty = await versionListOf(
      await get(
        `/v1/documents/${id}/versions?cursor=${encodeURIComponent(cursorOf({ revision: 1 }))}`,
      ),
    )
    expect(empty).toEqual({ current_revision: 5, versions: [], next_cursor: null })
    // A page is bounded, and a cursor is the one the service gave.
    for (const query of [
      'limit=0',
      'limit=201',
      'limit=abc',
      'limit=2.5',
      'page=1',
      'cursor=not-a-cursor',
      'cursor=',
    ]) {
      const response = await get(`/v1/documents/${id}/versions?${query}`)
      expect(response.status, query).toBe(400)
      const problem = await problemOf(response)
      // A parameter the route does not read is named at the query itself.
      expect(problem.errors?.[0]?.path, query).toBe(
        query === 'page=1' ? 'query' : `query.${query.split('=')[0]}`,
      )
    }
    expect(
      (
        await get(
          `/v1/documents/${id}/versions?cursor=${encodeURIComponent(Buffer.from('{"revision":"4"}').toString('base64url'))}`,
        )
      ).status,
    ).toBe(400)
  })

  test('a version is read with the header it had, and its content is the file as it was stored', async () => {
    const created = await create('read-version', markdown('One.'))
    const { id } = created
    const second = await documentOf(
      await patch(id, {
        header: { title: 'Reconcile payments in Europe' },
        change_note: 'Say where',
      }),
    )
    const third = await documentOf(await put(id, { content: markdown('Three.') }))

    const firstVersion = await get(`/v1/documents/${id}/versions/1`)
    expect(firstVersion.status).toBe(200)
    expect(firstVersion.headers.get('ETag')).toBe(`"${id}-r1"`)
    const { version } = (await firstVersion.json()) as { version: VersionBody }
    expect(version).toMatchObject({
      revision: 1,
      author: 'alice',
      author_client_id: null,
      change_note: null,
      sha256: created.sha256,
      size_bytes: created.size_bytes,
      header: { title: 'Reconcile payments', revision: 1, status: 'draft' },
    })
    expect(version.header?.revision).toBe(1)
    const secondVersion = (await (await get(`/v1/documents/${id}/versions/2`)).json()) as {
      version: VersionBody
    }
    expect(secondVersion.version).toMatchObject({
      revision: 2,
      change_note: 'Say where',
      sha256: second.sha256,
      header: { title: 'Reconcile payments in Europe' },
    })
    // The current version answers too, as the document does.
    const thirdVersion = (await (await get(`/v1/documents/${id}/versions/3`)).json()) as {
      version: VersionBody
    }
    expect(thirdVersion.version).toMatchObject({ revision: 3, sha256: third.sha256 })

    // The content of each version is what the store holds under its checksum, byte for byte.
    for (const [revision, document] of [
      [1, created],
      [2, second],
      [3, third],
    ] as const) {
      const response = await get(`/v1/documents/${id}/versions/${revision}/content`)
      expect(response.status).toBe(200)
      expect(response.headers.get('ETag')).toBe(`"${id}-r${revision}"`)
      expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
      expect(response.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
      const answered = await bytesOf(response)
      expect(answered).toEqual(await storedBytes(document.sha256))
      expect(response.headers.get('Content-Length')).toBe(String(answered.byteLength))
    }
    // The version that is current is the content of the document.
    expect(decode(await bytesOf(await get(`/v1/documents/${id}/versions/3/content`)))).toBe(
      decode(await bytesOf(await get(`/v1/documents/${id}/content`))),
    )
    // What is not there.
    for (const [suffix, status] of [
      ['9', 404],
      ['0', 400],
      ['-1', 400],
      ['x', 400],
      ['1.5', 400],
    ] as const) {
      for (const route of [`versions/${suffix}`, `versions/${suffix}/content`]) {
        const response = await get(`/v1/documents/${id}/${route}`)
        expect(response.status, route).toBe(status)
      }
    }
    expect(
      (await get(`/v1/documents/0193f3a0-6c1e-7c52-9b2e-3f6a9d0bffff/versions/1`)).status,
    ).toBe(404)
    expect((await problemOf(await get(`/v1/documents/${id}/versions/9`))).detail).toBe(
      'No version exists at this path or identifier.',
    )
  })

  // ---- Reverting ----

  test('a revert writes an older version again as a new one, and history stays', async () => {
    const created = await create('reverted', markdown('One.', { header: 'status: in-review' }))
    const { id } = created
    const second = await documentOf(
      await put(id, { content: markdown('Two.'), change_note: 'The second text' }),
    )
    const third = await documentOf(
      await patch(id, { header: { title: 'Another title', status: 'draft' } }),
    )
    expect([second.revision, third.revision]).toEqual([2, 3])
    const response = await revert(id, { revision: 1, change_note: 'Back to the first' })
    expect(response.status).toBe(200)
    const reverted = await documentOf(response)
    expect(response.headers.get('ETag')).toBe(`"${id}-r4"`)
    expect(reverted.revision).toBe(4)
    // The file is the one of the first version, with the service fields of this write: everything the author wrote is the same.
    const firstStored = await storedBytes(created.sha256)
    const fourthStored = await storedBytes(reverted.sha256)
    expect(authoredHeaderLines(decode(fourthStored))).toEqual(
      authoredHeaderLines(decode(firstStored)),
    )
    expect(afterHeader(fourthStored)).toEqual(afterHeader(firstStored))
    expect(reverted.sha256).not.toBe(created.sha256)
    expect(reverted.header).toMatchObject({
      title: 'Reconcile payments',
      status: 'in-review',
      revision: 4,
    })
    expect(reverted.header.id).toBe(id)
    // The versions the document had are still there, each with its own file.
    const versions = await versionRows(id)
    expect(
      versions.map((version) => [version.revision, version.change_note, version.author]),
    ).toEqual([
      [1, null, 'alice'],
      [2, 'The second text', 'alice'],
      [3, null, 'alice'],
      [4, 'Back to the first', 'alice'],
    ])
    expect(await storedBytes(versions[2]?.sha256 ?? '')).toEqual(await storedBytes(third.sha256))
    const events = await auditRows(id)
    expect(events.at(-1)).toMatchObject({
      action: 'document.reverted',
      revision: 4,
      detail: {
        reverted_to: 1,
        from_revision: 3,
        revision: 4,
        change_note: 'Back to the first',
        status: { from: 'draft', to: 'in-review' },
        // The summary is the first paragraph of the body, which is the first text again.
        fields: ['status', 'summary', 'title'],
      },
    })
    // The document is back at its first header and waits for the indexer again.
    expect(await documentRow(id)).toMatchObject({
      title: 'Reconcile payments',
      status: 'in-review',
      current_revision: 4,
      index_status: 'pending',
    })
    expect((await jobRows(id)).map((job) => job.payload.revision)).toEqual([1, 2, 3, 4])
  })

  test('a revert to a version that says approved approves again, by whoever reverts', async () => {
    const created = await create('reverted-approval', markdown('One.'))
    const { id } = created
    await patch(id, { header: { status: 'approved' } })
    const left = await documentOf(await patch(id, { header: { status: 'withdrawn' } }))
    // Bob reverts to the approved version: the document is approved again, by him.
    const response = await revert(id, { revision: 2 }, { by: asBob() })
    expect(response.status).toBe(200)
    const reverted = await documentOf(response)
    expect(reverted.header).toMatchObject({ status: 'approved', approved_by: 'bob', revision: 4 })
    // A time is written to the second: this approval is the one alice made, or later.
    expect((reverted.header.approved_at ?? '') >= (left.header.approved_at ?? '')).toBe(true)
    const version = await versionRows(id)
    expect(version.at(-1)).toMatchObject({ revision: 4, author: 'bob', author_client_id: null })
    expect((await auditRows(id)).at(-1)?.detail).toMatchObject({
      approved_by: 'bob',
      status: { from: 'withdrawn', to: 'approved' },
    })
  })

  test('a revert writes again the file and the header of a document whose file holds none', async () => {
    const created = await create('reverted-report', 'day,amount\n', asAlice(), {
      path: 'applications/checkout/runbooks/reverted-report.csv',
      header: reportHeader,
    })
    const { id } = created
    await put(id, {
      content: 'day,amount\n2026-11-29,1\n',
      header: { ...reportHeader, title: 'A report of two days' },
    })
    await patch(id, { header: { status: 'in-review', tags: ['report'] } })
    const response = await revert(id, { revision: 1, change_note: 'The first report' })
    expect(response.status).toBe(200)
    const reverted = await documentOf(response)
    expect(reverted.revision).toBe(4)
    // The file is the one of the first version, as it was: nothing is stamped into a file that holds no header.
    expect(await bytesOf(await get(`/v1/documents/${id}/content`))).toEqual(
      new Uint8Array(encode('day,amount\n')),
    )
    expect(reverted.sha256).toBe(created.sha256)
    expect(reverted.size_bytes).toBe(created.size_bytes)
    // The header is the one of the first version, with the fields the service owns set anew.
    expect(reverted.header).toMatchObject({
      title: 'A report',
      status: 'draft',
      tags: [],
      revision: 4,
    })
    expect((await auditRows(id)).at(-1)?.detail).toMatchObject({
      reverted_to: 1,
      from_revision: 3,
      revision: 4,
      status: { from: 'in-review', to: 'draft' },
      fields: ['status', 'tags', 'title'],
    })
  })

  test('a header written as one collection in braces takes one value changed where it stands, and nothing more', async () => {
    const created = await create('braces', markdown('The body.'))
    const { id } = created
    const row = await documentRow(id)
    // No line can be added to a header written this way, so it is accepted only with the fields the service owns already in it: a replacement may send them.
    const braces = `---\n{ title: "Reconcile payments", type: runbook, collection: applications/checkout,\n  owners: [payments-platform], runbook: {},\n  id: ${id}, created: ${row.header.created}, updated: ${row.header.updated}, revision: 1 }\n---\n\n# Reconcile payments\n\nThe body.\n`
    const replaced = await put(id, { content: braces })
    expect(replaced.status, await replaced.clone().text()).toBe(200)
    expect((await documentOf(replaced)).revision).toBe(2)

    // A field cannot be added to it.
    const refused = await patch(id, { header: { status: 'in-review' } })
    expect(refused.status).toBe(422)
    expect((await problemOf(refused)).errors?.[0]).toMatchObject({
      path: 'header',
      message: expect.stringContaining(
        'is written as one collection in braces, { … }, or not as plain `key: value` lines',
      ),
    })
    // A single value changes where it stands.
    const changed = await patch(id, { header: { title: 'Reconcile payments in Europe' } })
    expect(changed.status).toBe(200)
    const stored = decode(await storedBytes((await documentOf(changed)).sha256))
    expect(stored).toContain('{ title: Reconcile payments in Europe, type: runbook,')
    expect(stored).toContain('runbook: {},\n  id: ')
    expect((await versionRows(id)).map((version) => version.revision)).toEqual([1, 2, 3])
  })

  test('a header written as one collection in braces is replaced with a version when a field in it changes', async () => {
    /** The fields the service owns, as a stored file carries them. A file with a header in braces cannot be given a line, so a replacement sends them as the document holds them. */
    const stampsIn = (file: string) => {
      const field = (name: string) => new RegExp(`\\b${name}: ([^,}\\n]+)`).exec(file)?.[1]?.trim()
      const [id, created, updated, revision] = ['id', 'created', 'updated', 'revision'].map(field)
      if (
        id === undefined ||
        created === undefined ||
        updated === undefined ||
        revision === undefined
      )
        throw new Error('The file carries no stamp of the service')
      return `id: ${id}, created: ${created}, updated: ${updated}, revision: ${revision}`
    }
    const created = await create('braces-replaced', markdown('The body.'))
    const { id } = created
    const file = (title: string, stamps: string) =>
      `---\n{ title: "${title}", type: runbook, collection: applications/checkout, owners: [payments-platform], runbook: {}, ${stamps} }\n---\n\n# Reconcile payments\n\nThe body.\n`
    const second = await documentOf(
      await put(id, {
        content: file('Reconcile payments', stampsIn(decode(await storedBytes(created.sha256)))),
      }),
    )
    expect(second.revision).toBe(2)
    const stored = decode(await storedBytes(second.sha256))
    // The same file again changes nothing.
    const again = await put(id, { content: stored })
    expect((await documentOf(again)).revision).toBe(2)
    // Another title: it stands on the line of the fields the service owns, and it is a change.
    const changed = await put(id, {
      content: stored.replace('title: "Reconcile payments"', 'title: "Another title"'),
    })
    expect(changed.status).toBe(200)
    const third = await documentOf(changed)
    expect(third.revision).toBe(3)
    expect(third.header.title).toBe('Another title')
    expect(decode(await storedBytes(third.sha256))).toContain('title: "Another title"')
    expect((await auditRows(id)).map((event) => event.action)).toEqual([
      'document.created',
      'document.updated',
      'document.updated',
    ])

    // The same when the fields the service owns share their line with a tag.
    const two = await create(
      'braces-two-lines',
      markdown('The body.', { header: 'tags: [deploy]' }),
    )
    const twoLines = (tags: string, stamps: string) =>
      `---\n{ title: "Reconcile payments", type: runbook, collection: applications/checkout, owners: [payments-platform], runbook: {},\n  ${tags}, ${stamps} }\n---\n\n# Reconcile payments\n\nThe body.\n`
    const inBraces = await documentOf(
      await put(two.id, {
        content: twoLines('tags: [deploy]', stampsIn(decode(await storedBytes(two.sha256)))),
      }),
    )
    expect(inBraces.revision).toBe(2)
    expect(inBraces.header.tags).toEqual(['deploy'])
    const tagged = await documentOf(
      await put(two.id, {
        content: twoLines(
          'tags: [deploy, payments]',
          stampsIn(decode(await storedBytes(inBraces.sha256))),
        ),
      }),
    )
    expect(tagged.revision).toBe(3)
    expect(tagged.header.tags).toEqual(['deploy', 'payments'])
  })

  test('a version whose header is in braces cannot be written again, and the refusal says so; the current version changes nothing', async () => {
    const created = await create('braces-reverted', markdown('One.'))
    const { id } = created
    const row = await documentRow(id)
    const braces = `---\n{ title: "Reconcile payments", type: runbook, collection: applications/checkout, owners: [payments-platform], runbook: {}, id: ${id}, created: ${row.header.created}, updated: ${row.header.updated}, revision: 1 }\n---\n\n# Reconcile payments\n\nOne.\n`
    const second = await documentOf(await put(id, { content: braces }))
    expect(second.revision).toBe(2)
    // The version the document is at: nothing changes, as for any document.
    const current = await revert(id, { revision: 2 })
    expect(current.status).toBe(200)
    expect((await documentOf(current)).revision).toBe(2)
    // On to a third version written as lines, then back to the second.
    const third = await documentOf(await put(id, { content: markdown('Two.') }))
    expect(third.revision).toBe(3)
    const refused = await revert(id, { revision: 2 })
    expect(refused.status).toBe(422)
    const problem = await problemOf(refused)
    expect(problem.title).toBe('Header validation failed')
    // The header came from a stored file and not from the client, so the issue names the header and has no place.
    expect(problem.errors?.[0]?.path).toBe('header')
    expect(problem.errors?.[0]?.line).toBeUndefined()
    expect(problem.errors?.[0]?.message).toBe(
      `is written as one collection in braces, { … }, so the fields the service stamps cannot be taken out of it and set anew. To make the document as it was at version 2, read that version, and send its file with PUT /v1/documents/${id}/content, with the fields the service owns as the document holds them now`,
    )
    expect((await versionRows(id)).map((version) => version.revision)).toEqual([1, 2, 3])
    expect((await auditRows(id)).map((event) => event.action)).toEqual([
      'document.created',
      'document.updated',
      'document.updated',
    ])
    expect((await jobRows(id)).map((job) => job.payload.revision)).toEqual([1, 2, 3])
  })

  test('a revert names a version that is not there', async () => {
    const created = await create('revert-missing', markdown('One.'))
    const missing = await revert(created.id, { revision: 9 })
    expect(missing.status).toBe(404)
    expect((await problemOf(missing)).detail).toBe('No version exists at this path or identifier.')
    expect((await versionRows(created.id)).length).toBe(1)
  })

  test('a number no version can have is a 400, on a read of a version, on a revert and in a cursor', async () => {
    const created = await create('number-too-large', markdown('One.'))
    const { id } = created
    const before = await behind(id)
    for (const written of ['2147483648', '3000000000', '9007199254740991']) {
      for (const suffix of ['', '/content']) {
        const response = await get(`/v1/documents/${id}/versions/${written}${suffix}`)
        expect(response.status, `${written}${suffix}`).toBe(400)
        expect((await problemOf(response)).errors?.[0]?.path, `${written}${suffix}`).toBe('param.n')
      }
      const reverted = await revert(id, { revision: Number(written) })
      expect(reverted.status, written).toBe(400)
      expect((await problemOf(reverted)).errors?.[0]?.path, written).toBe('body.revision')
      const cursor = encodeURIComponent(cursorOf({ revision: Number(written) }))
      const listed = await get(`/v1/documents/${id}/versions?cursor=${cursor}`)
      expect(listed.status, written).toBe(400)
      expect((await problemOf(listed)).errors?.[0]?.path, written).toBe('query.cursor')
    }
    // The largest a version can have is a number like any other: the document only has no version there.
    expect((await get(`/v1/documents/${id}/versions/2147483647`)).status).toBe(404)
    expect((await get(`/v1/documents/${id}/versions/2147483647/content`)).status).toBe(404)
    expect(await behind(id)).toEqual(before)
  })

  // ---- Writes of one document are one after the other ----

  test('of two writes that expect the same revision, one lands and the other is told the document moved on', async () => {
    const created = await create('racing', markdown('One.'))
    const expected = etagOf(created)
    const [left, right] = await Promise.all([
      put(created.id, { content: markdown('From the left.') }, { ifMatch: expected }),
      put(created.id, { content: markdown('From the right.') }, { ifMatch: expected }),
    ])
    expect([left.status, right.status].sort()).toEqual([200, 412])
    expect((await versionRows(created.id)).length).toBe(2)
    expect((await documentRow(created.id)).current_revision).toBe(2)
  })

  test('a write waits for another write of the same document, and then sees the revision it made', async () => {
    const created = await create('serialised', markdown('One.'))
    const expected = etagOf(created)
    const held = heldService()
    const first = putOn(held.app, created.id, { content: markdown('Two.') }, { ifMatch: expected })
    await held.atTheStore
    const second = put(created.id, { content: markdown('Three.') }, { ifMatch: expected })
    // The first write holds the row of the document until its transaction ends.
    expect(
      await Promise.race([second.then(() => 'answered'), sleep(300).then(() => 'waiting')]),
    ).toBe('waiting')
    held.release()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(412)
    expect((await documentRow(created.id)).current_revision).toBe(2)
    expect(decode(await bytesOf(await get(`/v1/documents/${created.id}/content`)))).toContain(
      'Two.',
    )
  })

  // ---- The routes ----

  test('every new route needs credentials, and the scope of its kind of work', async () => {
    const created = await create('scopes', markdown('One.'))
    const { id } = created
    const json = (method: string, path: string, body?: object) =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const routes: [Response, number][] = []
    for (const [method, suffix, body] of [
      ['PUT', '/content', { content: markdown('Two.') }],
      ['PATCH', '', { header: { title: 'Changed' } }],
      ['GET', '/versions', undefined],
      ['GET', '/versions/1', undefined],
      ['GET', '/versions/1/content', undefined],
      ['POST', '/revert', { revision: 1 }],
    ] as const) {
      routes.push([await json(method, `/v1/documents/${id}${suffix}`, body), 401])
    }
    for (const [response, status] of routes) expect(response.status).toBe(status)
    const reader = await auth.createClient(
      { name: 'reader', scopes: ['docs:read'] },
      alice,
      nextRequest(),
    )
    const writerOnly = await auth.createClient(
      { name: 'writer-only', scopes: ['docs:write'] },
      alice,
      nextRequest(),
    )
    const asReader = { Authorization: `Bearer ${reader.token}` }
    const asWriterOnly = { Authorization: `Bearer ${writerOnly.token}` }
    for (const [method, suffix, body, needed] of [
      ['PUT', '/content', { content: markdown('Two.') }, 'docs:write'],
      ['PATCH', '', { header: { title: 'Changed' } }, 'docs:write'],
      ['POST', '/revert', { revision: 1 }, 'docs:write'],
    ] as const) {
      const response = await app.request(`/v1/documents/${id}${suffix}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...asReader },
        body: JSON.stringify(body),
      })
      expect(response.status, suffix).toBe(403)
      expect((await problemOf(response)).detail).toContain(`"${needed}"`)
    }
    for (const suffix of ['/versions', '/versions/1', '/versions/1/content']) {
      const response = await app.request(`/v1/documents/${id}${suffix}`, { headers: asWriterOnly })
      expect(response.status, suffix).toBe(403)
      expect((await problemOf(response)).detail).toContain('"docs:read"')
    }
    expect((await versionRows(id)).length).toBe(1)
  })

  test('a replacement that is not sent the way the document needs is a 400, and a document that is not there a 404 first', async () => {
    const created = await create('sent-wrong', markdown('One.'))
    const { id } = created
    const cases: [response: () => Promise<Response>, path: string][] = [
      // A Markdown document carries its header in its file.
      [() => put(id, { content: markdown('Two.'), header: reportHeader }), 'body.header'],
      [
        () =>
          sendMultipart(id, {
            file: encode(markdown('Two.')),
            header: JSON.stringify(reportHeader),
          }),
        'body.header',
      ],
      // Why the document was changed is text of 1 to 500 characters.
      [() => put(id, { content: markdown('Two.'), change_note: '' }), 'body.change_note'],
      [
        () => put(id, { content: markdown('Two.'), change_note: 'x'.repeat(501) }),
        'body.change_note',
      ],
      // A key the body does not read is named at the body itself.
      [() => put(id, { content: markdown('Two.'), extra: true }), 'body'],
      [
        () => sendMultipart(id, { file: encode(markdown('Two.')), path: created.path }),
        'body.path',
      ],
      [
        () => sendMultipart(id, { file: encode(markdown('Two.')), change_note: '' }),
        'body.change_note',
      ],
    ]
    for (const [send, path] of cases) {
      const response = await send()
      expect(response.status, path).toBe(400)
      expect((await problemOf(response)).errors?.[0]?.path, path).toBe(path)
    }
    // A file that is not text cannot travel as JSON.
    const pdf = await sendMultipart(undefined, {
      path: 'applications/checkout/slides/sent-wrong.pdf',
      file: pdfFile(),
      header: JSON.stringify({
        title: 'A deck',
        type: 'guide',
        collection: 'applications/checkout',
        owners: ['payments-platform'],
        guide: {},
      }),
    })
    expect(pdf.status).toBe(201)
    const deck = await documentOf(pdf)
    const inJson = await put(deck.id, { content: 'not a pdf' })
    expect(inJson.status).toBe(400)
    expect((await problemOf(inJson)).errors).toEqual([
      {
        path: 'body.header',
        message:
          'is required: a file of type .pdf holds no header, so the document is given its header as JSON',
      },
      {
        path: 'body.path',
        message:
          'ends in .pdf, a file that is not text, so it cannot travel in a JSON body. Send the document as multipart/form-data',
      },
    ])
    // A document whose file holds no header is given one.
    const report = await create('sent-wrong-report', 'day\n', asAlice(), {
      path: 'applications/checkout/runbooks/sent-wrong-report.csv',
      header: reportHeader,
    })
    const without = await put(report.id, { content: 'day\n' })
    expect(without.status).toBe(400)
    expect((await problemOf(without)).errors?.[0]?.path).toBe('body.header')
    // A header that is not a block of fields is refused by the header module.
    const notABlock = await put(report.id, { content: 'day\n', header: 'a report' })
    expect(notABlock.status).toBe(422)
    expect((await problemOf(notABlock)).errors?.[0]).toMatchObject({
      path: 'header',
      message: 'is not a block of `key: value` lines',
    })
    // A body in a media type the route does not read.
    const text = await app.request(`/v1/documents/${id}/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: 'Two.',
    })
    expect(text.status).toBe(415)
    // A document that is not there is a 404 before its body is read, whatever the body holds.
    const missing = await put('0193f3a0-6c1e-7c52-9b2e-3f6a9d0bffff', { nothing: true })
    expect(missing.status).toBe(404)
    expect((await versionRows(id)).length).toBe(1)
    expect((await versionRows(report.id)).length).toBe(1)
  })

  test('a change of the header that is not sent as it must be is a 400', async () => {
    const created = await create('patch-sent-wrong', markdown('One.'))
    const { id } = created
    const deep = JSON.parse(`{"x_a":${'{ "a": '.repeat(70)}1${'}'.repeat(70)}}`) as object
    const cases: [body: unknown, path: string, partOfMessage?: string][] = [
      [{}, 'body'],
      [{ header: null }, 'body.header'],
      [{ header: [] }, 'body.header'],
      [{ header: 'title' }, 'body.header'],
      [{ title: 'Changed' }, 'body'],
      [{ header: {}, change_note: '' }, 'body.change_note'],
      // A key the service cannot keep, wherever it stands. Written as JSON, since an object literal cannot hold it as a key.
      [
        JSON.parse('{"header": {"labels": {"__proto__": "x"}}}') as object,
        'body.header.labels.__proto__',
        '"__proto__" is reserved',
      ],
      [JSON.parse('{"header": {"__proto__": {"title": "x"}}}') as object, 'body.header.__proto__'],
      [{ header: deep }, `body.header.x_a${'.a'.repeat(64)}`, 'is nested deeper than 64 levels'],
    ]
    for (const [body, path, partOfMessage] of cases) {
      const response = await patch(id, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      const problem = await problemOf(response)
      expect(problem.errors?.[0]?.path, JSON.stringify(body)).toBe(path)
      if (partOfMessage !== undefined) expect(problem.errors?.[0]?.message).toContain(partOfMessage)
    }
    const plain = await app.request(`/v1/documents/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: '{"header":{}}',
    })
    expect(plain.status).toBe(415)
    const missing = await patch('0193f3a0-6c1e-7c52-9b2e-3f6a9d0bffff', { header: { title: 'x' } })
    expect(missing.status).toBe(404)
    expect((await versionRows(id)).length).toBe(1)
  })

  test('a revert that is not sent as it must be is a 400', async () => {
    const created = await create('revert-sent-wrong', markdown('One.'))
    const cases: [body: unknown, path: string][] = [
      [{}, 'body.revision'],
      [{ revision: 0 }, 'body.revision'],
      [{ revision: 1.5 }, 'body.revision'],
      [{ revision: '1' }, 'body.revision'],
      [{ revision: 1, extra: true }, 'body'],
      [{ revision: 1, change_note: 'x'.repeat(501) }, 'body.change_note'],
    ]
    for (const [body, path] of cases) {
      const response = await revert(created.id, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect((await problemOf(response)).errors?.[0]?.path, JSON.stringify(body)).toBe(path)
    }
    expect((await versionRows(created.id)).length).toBe(1)
  })
})
