import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import { etagOf, type NewDocument } from '../../src/domain/documents'
import { Problem } from '../../src/domain/problems'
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
import { blobKey, sha256Hex } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { liveDocumentExists } from '../../src/storage/db/documents'
import { runMigrations } from '../../src/storage/db/migrate'
import { ASSET_BYTES, PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { hostileFiles, officeFile, pdfFile, plainZipFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

const LIMIT = 2 * 1024 * 1024
/** An id a test chooses for a document, as a header may on creation. */
const NEW_ID = '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222'
/** An id no document has in this run. */
const MISSING_ID = '0193f3a0-6c1e-7c52-9b2e-3f6a9d0bffff'
const alice: Principal = { kind: 'human', name: 'alice' }
const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })

const encode = (text: string) => new TextEncoder().encode(text)
/** The same bytes in a buffer of their own, as the store hands them back, so that the two compare. */
const copy = (bytes: Uint8Array) => new Uint8Array(bytes)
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

/** The lines of a file's header that the service does not own: the author's. */
function authoredHeaderLines(file: string): string[] {
  const header = /^---\r?\n([\s\S]*?\r?\n)---/.exec(file.replace(/^\uFEFF/, ''))
  if (header === null || header[1] === undefined) throw new Error('The file has no header')
  return header[1]
    .split(/\r?\n/)
    .filter((line) => !/^(id|created|updated|revision|approved_by|approved_at):/.test(line))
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

interface ProblemBody {
  type: string
  title: string
  status: number
  detail?: string
  request_id: string
  errors?: { path: string; message: string; line?: number; column?: number }[]
}

async function problemOf(response: Response): Promise<ProblemBody> {
  return (await response.json()) as ProblemBody
}

const headerOnly = {
  title: 'A report',
  type: 'runbook',
  collection: 'applications/checkout',
  owners: ['payments-platform'],
  runbook: {},
}

describe('documents against PostgreSQL and the object store', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let auth: AuthService
  let collections: CollectionService
  let documents: DocumentService
  let app: ReturnType<typeof createApp>
  /** The same service with a limit of 200 bytes, and an application around it. */
  let small: DocumentService
  let smallApp: ReturnType<typeof createApp>
  /** A service client that may write documents, and its credentials. */
  let writer: Principal
  let writerCredentials: Record<string, string>
  const logger = pino({ level: 'silent' })
  let request = 0
  const nextRequest = () => `req_${++request}`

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
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes,
      assetBytes: ASSET_BYTES,
      publicBaseUrl: PUBLIC_BASE_URL,
    })

  const post = async (
    application: typeof app,
    body: unknown,
    credentials: Record<string, string> = asAlice(),
  ) =>
    application.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...credentials },
      body: JSON.stringify(body),
    })

  /** A document sent as multipart: the file as it is, and its header as JSON text when the file holds none. */
  const sendMultipart = async (
    application: typeof app,
    parts: { path: string; file: Uint8Array; name: string; type: string; header?: object },
    credentials: Record<string, string> = asAlice(),
  ) => {
    const form = new FormData()
    form.set('path', parts.path)
    if (parts.header !== undefined) form.set('header', JSON.stringify(parts.header))
    form.set('file', new File([parts.file], parts.name, { type: parts.type }))
    return application.request('/v1/documents', {
      method: 'POST',
      headers: credentials,
      body: form,
    })
  }

  const documentRow = (id: string) =>
    database.pool.query('select * from documents where id = $1', [id]).then((r) => r.rows[0])
  const versionRows = (id: string) =>
    database.pool
      .query('select * from document_versions where document_id = $1 order by revision', [id])
      .then((r) => r.rows)
  const jobRows = (id: string) =>
    database.pool
      .query("select * from jobs where payload->>'document_id' = $1 order by id", [id])
      .then((r) => r.rows)
  const auditRows = (id: string) =>
    database.pool
      .query('select * from audit_events where document_id = $1 order by ts, id', [id])
      .then((r) => r.rows)
  const documentEvents = () =>
    database.pool
      .query("select count(*)::int as n from audit_events where action like 'document.%'")
      .then((r) => r.rows[0].n as number)
  /** The bytes the object store holds under a checksum. */
  const storedBytes = async (sha256: string) => {
    const blob = await blobs.get(blobKey(sha256))
    if (blob === undefined) throw new Error(`Nothing is stored under ${sha256}`)
    return new Uint8Array(await new Response(blob.body).arrayBuffer())
  }
  const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())
  /** What a write leaves behind under an id: a document, its versions, its jobs and its audit events. */
  const writtenFor = async (id: string) => ({
    documents: (await documentRow(id)) === undefined ? 0 : 1,
    versions: (await versionRows(id)).length,
    jobs: (await jobRows(id)).length,
    events: (await auditRows(id)).length,
  })

  /**
   * A service of documents whose write to the object store waits. A test
   * holds a creation where it wants it: after the lock on the collection is
   * taken, and before anything is committed.
   */
  const serviceHeldAtTheStore = () => {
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
    small = createDocumentService({
      database,
      blobs,
      documentBytes: 200,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      publicBaseUrl: PUBLIC_BASE_URL,
      logger,
    })
    app = buildApp(documents, LIMIT)
    smallApp = buildApp(small, 200)
    const client = await auth.createClient(
      { name: 'pipeline', scopes: ['docs:read', 'docs:write'] },
      alice,
      'req_0',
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

  test('the content route returns the stored bytes unchanged', async () => {
    // A file with everything a store could get wrong: a byte order mark, Windows line endings, a character outside the Basic Multilingual Plane.
    const file = markdown('Run the job. 💶\r\nRead the report.\r\n', { eol: '\r\n', bom: true })
    const created = await post(app, { path: pathOf('stored'), content: file })
    expect(created.status).toBe(201)
    const { document } = (await created.json()) as {
      document: { id: string; sha256: string; size_bytes: number }
    }

    // What the object store holds under the checksum of the answer is what the route answers, byte for byte.
    const content = await app.request(`/v1/documents/${document.id}/content`, {
      headers: asAlice(),
    })
    expect(content.status).toBe(200)
    const answered = await bytesOf(content)
    expect(answered).toEqual(await storedBytes(document.sha256))
    expect(sha256Hex(answered)).toBe(document.sha256)
    expect(answered.byteLength).toBe(document.size_bytes)
    expect(content.headers.get('Content-Length')).toBe(String(answered.byteLength))
    // It is the file as it was sent, with the four fields the service owns added to its header and nothing else changed.
    expect(afterHeader(answered)).toEqual(afterHeader(encode(file)))
    expect(answered[0]).toBe(0xef) // the byte order mark stays
    expect(authoredHeaderLines(decode(answered))).toEqual(authoredHeaderLines(file))
    const stored = decode(answered)
    expect(stored).toContain(`id: ${document.id}\r\n`)
    expect(stored).toMatch(
      /created: \d{4}-\d{2}-\d{2}\r\nupdated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\r\nrevision: 1\r\n---\r\n/,
    )
  })

  test('a document sent as multipart keeps the bytes of its body that are not UTF-8', async () => {
    const file = new Uint8Array([
      ...encode(markdown('A report.', {})),
      ...Uint8Array.from([0xff, 0xfe, 0x80, 0x00]),
    ])
    const created = await sendMultipart(app, {
      path: pathOf('binary-body'),
      file,
      name: 'a.md',
      type: 'text/markdown',
    })
    expect(created.status).toBe(201)
    const { document } = (await created.json()) as { document: { id: string; sha256: string } }
    const answered = await bytesOf(
      await app.request(`/v1/documents/${document.id}/content`, { headers: asAlice() }),
    )
    expect(answered).toEqual(await storedBytes(document.sha256))
    expect(afterHeader(answered)).toEqual(afterHeader(file))
  })

  test('a path already taken answers 409, and writes nothing more', async () => {
    const first = await post(app, { path: pathOf('taken'), content: markdown('The first.') })
    expect(first.status).toBe(201)
    const { document } = (await first.json()) as { document: { id: string } }
    const events = await documentEvents()
    const again = await post(app, { path: pathOf('taken'), content: markdown('The second.') })
    expect(again.status).toBe(409)
    const problem = await problemOf(again)
    expect(problem.type).toBe('https://blueprint.example/problems/conflict')
    expect(problem.detail).toContain(pathOf('taken'))
    expect(await writtenFor(document.id)).toEqual({ documents: 1, versions: 1, jobs: 1, events: 1 })
    expect(await documentEvents()).toBe(events)
  })

  test('a document created in an archived collection is refused over HTTP, as the header module refuses it', async () => {
    // What R1.3 left for this slice (architecture.md, section 9.1).
    await collections.create(
      { kind: 'application', slug: 'closed', name: 'Closed', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    const file = markdown('A runbook.').replaceAll('applications/checkout', 'applications/closed')
    const live = await post(app, {
      path: pathOf('before-archive', 'applications/closed'),
      content: file,
    })
    expect(live.status).toBe(201)
    expect(await collections.archive('application', 'closed', alice, nextRequest())).toBe(
      'archived',
    )
    const refused = await post(app, {
      path: pathOf('after-archive', 'applications/closed'),
      content: file,
    })
    expect(refused.status).toBe(422)
    expect((await problemOf(refused)).errors).toEqual([
      {
        path: 'collection',
        message:
          'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
        line: 4,
        column: 1,
      },
    ])
    // Nothing reached the store for the refused document.
    const rows = await database.pool.query('select id from documents where path = $1', [
      pathOf('after-archive', 'applications/closed'),
    ])
    expect(rows.rows).toEqual([])
  })

  // ---- What a write stores ----

  test('a creation writes the document, its first version, its indexing job and its audit event, with the file in the object store', async () => {
    const requestId = nextRequest()
    const file = markdown('Read the report.')
    const created = await documents.create(
      { path: pathOf('rows'), content: encode(file) },
      alice,
      requestId,
    )
    const { document } = created
    const row = await documentRow(document.id)
    expect(row).toMatchObject({
      id: document.id,
      path: pathOf('rows'),
      title: 'Reconcile payments',
      type: 'runbook',
      status: 'draft',
      stage: null,
      summary: 'Read the report.',
      owners: ['payments-platform'],
      tags: [],
      labels: {},
      classification: 'confidential',
      language: 'en',
      approved_by: null,
      approved_at: null,
      media_type: 'text/markdown',
      current_revision: 1,
      current_sha256: document.sha256,
      // A bigint comes back as text from a query written by hand.
      current_size_bytes: String(document.size_bytes),
      index_status: 'pending',
      indexed_revision: null,
      deleted_at: null,
    })
    // The collection is the one the path names, and the header is the effective header the answer carries.
    const checkout = await collections.get('application', 'checkout')
    expect(row.collection_id).toBe(checkout?.id)
    expect(row.header).toEqual(document.header)
    expect(row.created_at.getTime()).toBe(row.updated_at.getTime())

    const [version] = await versionRows(document.id)
    expect(version).toMatchObject({
      revision: 1,
      sha256: document.sha256,
      size_bytes: String(document.size_bytes),
      header: document.header,
      change_note: null,
      author: 'alice',
      author_client_id: null,
    })
    const jobs = await jobRows(document.id)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'index',
      payload: { document_id: document.id, revision: 1 },
      status: 'pending',
      attempts: 0,
      locked_at: null,
      last_error: null,
    })

    const events = await auditRows(document.id)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actor: 'alice',
      client_id: null,
      action: 'document.created',
      revision: 1,
      request_id: requestId,
      detail: {
        document: {
          id: document.id,
          path: pathOf('rows'),
          collection: 'applications/checkout',
          type: 'runbook',
          title: 'Reconcile payments',
          status: 'draft',
        },
        authors: ['alice'],
        media_type: 'text/markdown',
        size_bytes: document.size_bytes,
        sha256: document.sha256,
      },
    })
    // The file is in the object store under its checksum: what was sent, with the service fields written in.
    const sent = encode(file)
    const stored = await storedBytes(document.sha256)
    expect(afterHeader(stored)).toEqual(afterHeader(sent))
    expect(stored.byteLength).toBe(document.size_bytes)
    expect(created.warnings).toEqual([])
  })

  test('takes its defaults from the write and from the collection, and keeps what the header names', async () => {
    const created = await documents.create(
      {
        path: 'applications/checkout/prd/defaults.md',
        content: encode(
          [
            '---',
            'title: "  Reconcile payments  "',
            'type: prd',
            'status: in-review',
            'stage: in-progress',
            'collection: applications/checkout',
            'tags: [payments]',
            'labels:',
            '  team: payments',
            'classification: public',
            'language: en-US',
            'milestone: "2027-Q1"',
            'authors: [david]',
            'owners: [payments-platform, david]',
            'prd:',
            '  priority: P0',
            '---',
            '',
            'The checkout waits for the ledger.',
            '',
            'The second paragraph is not the summary.',
          ].join('\n'),
        ),
      },
      alice,
      nextRequest(),
    )
    expect(created.document.header).toMatchObject({
      schema_version: 1,
      title: 'Reconcile payments',
      type: 'prd',
      collection: 'applications/checkout',
      status: 'in-review',
      stage: 'in-progress',
      // The first paragraph of the body, since the header names no summary.
      summary: 'The checkout waits for the ledger.',
      // The classification the header names, not the default of the collection.
      classification: 'public',
      language: 'en-US',
      milestone: '2027-Q1',
      authors: ['david'],
      tags: ['payments'],
      labels: { team: 'payments' },
      prd: { priority: 'P0', applications: [], infrastructure: [], stakeholders: [] },
      revision: 1,
      aliases: [],
    })
    expect(created.document.header.approved_by).toBeUndefined()
    expect((await documentRow(created.document.id)).summary).toBe(
      'The checkout waits for the ledger.',
    )
  })

  test('is attributed to a service client, which is its author when the header names none', async () => {
    const created = await documents.create(
      { path: pathOf('by-client'), content: encode(markdown('A runbook.')) },
      writer,
      'req_pipeline',
    )
    expect(created.document.header.authors).toEqual(['pipeline'])
    const [version] = await versionRows(created.document.id)
    expect(version).toMatchObject({
      author: 'pipeline',
      author_client_id: writer.kind === 'service' ? writer.clientId : null,
    })
    const [event] = await auditRows(created.document.id)
    expect(event).toMatchObject({
      actor: 'pipeline',
      action: 'document.created',
      request_id: 'req_pipeline',
    })
  })

  test('a header whose list of authors is empty is created over HTTP as one that names none', async () => {
    // Found while the page on the header of the guide was written (R1.D3): the
    // header module refused its own write, since the file reads `authors: []`
    // and the header it meant holds the authors of the document, and the answer was a 500.
    // The write after it is held with the other writes (document-writes.test.ts).
    const created = await post(
      app,
      { path: pathOf('no-authors'), content: markdown('A runbook.', { header: 'authors: []' }) },
      asAlice(),
    )
    const text = await created.text()
    expect(created.status, text).toBe(201)
    const { document } = JSON.parse(text) as {
      document: { id: string; header: { authors: string[] } }
    }
    expect(document.header.authors).toEqual(['alice'])
    const content = await app.request(`/v1/documents/${document.id}/content`, {
      headers: asAlice(),
    })
    // The line stays as its author wrote it.
    expect(await content.text()).toContain('authors: []')
  })

  test('a header that holds the marker that ends a document of YAML is refused over HTTP, not a 500', async () => {
    // Found in the second review of R1.D3. The reader of YAML reports nothing when nothing but
    // comments and blank lines follow `...` before the closing line: the fields the service
    // stamps were written after it, and the file did not read back. The replacement and the
    // upload are held with the other writes (document-writes.test.ts).
    const content = markdown('A runbook.', { header: '...' })
    const created = await post(app, { path: pathOf('document-end'), content }, asAlice())
    const text = await created.text()
    expect(created.status, text).toBe(422)
    const { errors } = JSON.parse(text) as {
      errors: { path: string; message: string; line: number; column: number }[]
    }
    expect(errors).toEqual([
      {
        path: 'header',
        message:
          'holds `...` on a line of its own, and `...` ends a YAML document. A header is one document, closed by ---: take the line out',
        line: content.split('\n').indexOf('...') + 1,
        column: 1,
      },
    ])
  })

  test('warns about a document the header refers to that does not exist, and stops warning once it does', async () => {
    const referring = `related:\n  - /applications/checkout/prd/late.md`
    const first = await documents.create(
      {
        path: pathOf('referring'),
        content: encode(markdown('See the other one.', { header: referring })),
      },
      alice,
      nextRequest(),
    )
    expect(first.warnings).toEqual([
      {
        path: 'related.0',
        message: 'names a document that does not exist: /applications/checkout/prd/late.md',
        line: 8,
        column: 5,
      },
    ])
    // A reference that is only a fragment names the document itself.
    const itself = await documents.create(
      {
        path: pathOf('self'),
        content: encode(markdown('A runbook.', { header: 'related: ["#goals"]' })),
      },
      alice,
      nextRequest(),
    )
    expect(itself.warnings).toEqual([])
    await documents.create(
      { path: pathOf('late'), content: encode(markdown('The other one.')) },
      alice,
      nextRequest(),
    )
    const then = await documents.create(
      {
        path: pathOf('referring-2'),
        content: encode(markdown('See the other one.', { header: referring })),
      },
      alice,
      nextRequest(),
    )
    expect(then.warnings).toEqual([])
  })

  // ---- What is refused ----

  test('a header naming a collection that does not exist is refused at the field, and nothing is written', async () => {
    const events = await documentEvents()
    let thrown: unknown
    try {
      await documents.create(
        {
          path: 'applications/ghost/prd/x.md',
          content: encode(
            markdown('A runbook.').replaceAll('applications/checkout', 'applications/ghost'),
          ),
        },
        alice,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Problem)
    expect(thrown).toMatchObject({ status: 422 })
    expect((thrown as Problem).issues).toEqual([
      {
        path: 'collection',
        message: 'names a collection that does not exist: applications/ghost',
        line: 4,
        column: 1,
      },
    ])
    expect(await documentEvents()).toBe(events)
    const rows = await database.pool.query(
      "select id from documents where path like 'applications/ghost/%'",
    )
    expect(rows.rows).toEqual([])
  })

  test('a header that names a collection in its block which does not exist is refused there', async () => {
    const file = [
      '---',
      'title: "Reconcile payments"',
      'type: prd',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'prd:',
      '  priority: P1',
      '  applications: [applications/ghost]',
      '---',
      '',
      'A PRD.',
    ].join('\n')
    let thrown: unknown
    try {
      await documents.create(
        { path: pathOf('ghost-block'), content: encode(file) },
        alice,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ status: 422 })
    expect((thrown as Problem).issues).toEqual([
      {
        path: 'prd.applications.0',
        message: 'names a collection that does not exist: applications/ghost',
        line: 8,
        column: 18,
      },
    ])
  })

  test('a header may still name an archived collection in its block', async () => {
    // applications/closed was archived above, and it exists. Only a new document cannot be placed in it.
    const file = [
      '---',
      'title: "Reconcile payments"',
      'type: prd',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'prd:',
      '  priority: P1',
      '  applications: [applications/closed]',
      '---',
      '',
      'A PRD.',
    ].join('\n')
    const created = await documents.create(
      { path: pathOf('names-archived'), content: encode(file) },
      alice,
      nextRequest(),
    )
    expect(created.warnings).toEqual([])
    expect(created.document.header).toMatchObject({
      prd: { applications: ['applications/closed'] },
    })
  })

  test('an id that a document has is a conflict, and one that is free is taken', async () => {
    const taken = await documents.create(
      {
        path: pathOf('with-id'),
        content: encode(markdown('A runbook.', { header: `id: ${NEW_ID}` })),
      },
      alice,
      nextRequest(),
    )
    expect(taken.document.id).toBe(NEW_ID)
    let thrown: unknown
    try {
      await documents.create(
        {
          path: pathOf('same-id'),
          content: encode(markdown('A runbook.', { header: `id: ${NEW_ID}` })),
        },
        alice,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ status: 409 })
    expect((thrown as Problem).detail).toContain(NEW_ID)
    const rows = await database.pool.query('select id from documents where id = $1', [NEW_ID])
    expect(rows.rows).toHaveLength(1)
  })

  test('a document over the limit is refused before anything is stored, measured on what would be stored', async () => {
    const events = await documentEvents()
    // 201 bytes as sent.
    const file = markdown('x'.repeat(201 - markdown('').length))
    expect(encode(file).byteLength).toBe(201)
    let thrown: unknown
    try {
      await small.create({ path: pathOf('too-large'), content: encode(file) }, alice, nextRequest())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Problem)
    expect(thrown).toMatchObject({
      status: 413,
      type: 'payload-too-large',
      title: 'Payload too large',
      detail: 'The document is 201 bytes, and a document may be at most 200 bytes',
    })
    // 200 bytes as sent is still over once the four service fields are written in.
    const edge = markdown('x'.repeat(200 - markdown('').length))
    let edgeThrown: unknown
    try {
      await small.create({ path: pathOf('too-large'), content: encode(edge) }, alice, nextRequest())
    } catch (error) {
      edgeThrown = error
    }
    expect(edgeThrown).toMatchObject({ status: 413 })
    expect(await documentEvents()).toBe(events)
    const rows = await database.pool.query('select id from documents where path = $1', [
      pathOf('too-large'),
    ])
    expect(rows.rows).toEqual([])
    // Over HTTP, the same answer.
    const response = await post(smallApp, { path: pathOf('too-large'), content: file })
    expect(response.status).toBe(413)
    expect((await problemOf(response)).detail).toContain('at most 200 bytes')
  })

  test('only a person makes a document approved, and the approval is recorded', async () => {
    const approved = markdown('A runbook.', { header: 'status: approved' })
    let thrown: unknown
    try {
      await documents.create(
        { path: pathOf('approved-by-client'), content: encode(approved) },
        writer,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    // Since R1.5 the refusal is a 403, and the attempt is in the audit trail (the file of the versions page of the guide shows it in full).
    expect(thrown).toMatchObject({ status: 403, type: 'forbidden' })
    expect((thrown as Problem).issues?.[0]).toMatchObject({
      path: 'status',
      line: 7,
      column: 1,
    })
    const refusals = await database.pool.query(
      "select * from audit_events where action = 'document.approval_refused' and detail->>'path' = $1",
      [pathOf('approved-by-client')],
    )
    expect(refusals.rows).toHaveLength(1)
    expect(refusals.rows[0]).toMatchObject({
      actor: 'pipeline',
      client_id: writer.kind === 'service' ? writer.clientId : null,
    })

    const created = await documents.create(
      { path: pathOf('approved'), content: encode(approved) },
      alice,
      nextRequest(),
    )
    expect(created.document.header).toMatchObject({ status: 'approved', approved_by: 'alice' })
    expect(created.document.header.approved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    const row = await documentRow(created.document.id)
    expect(row).toMatchObject({ status: 'approved', approved_by: 'alice' })
    expect(row.approved_at).toBeInstanceOf(Date)
    const stored = await storedBytes(created.document.sha256)
    expect(decode(stored)).toContain('approved_by: alice\n')
    const [event] = await auditRows(created.document.id)
    expect(event.detail).toMatchObject({ approved_by: 'alice' })
  })

  test('text the store cannot keep is refused with a 422 or a 400, and nothing reaches the store', async () => {
    // Found in the review of R1.4. The header module accepted a null character and half of a surrogate pair. PostgreSQL refuses the first in a column and in JSON, so each of these writes was a 500.
    const HALF = 'is not text the service can keep as it was sent: a character is half of a pair'
    const NULL = 'has a null character, which cannot be stored'
    const before = await documentEvents()
    const refused = async (input: NewDocument) => {
      let thrown: unknown
      try {
        await documents.create(input, alice, nextRequest())
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Problem)
      expect(thrown).toMatchObject({ status: 422 })
      return (thrown as Problem).issues
    }
    // In a file: a null character in a field, written as an escape of YAML.
    const inTitle = markdown('A runbook.').replace(
      'title: "Reconcile payments"',
      'title: "Reconcile \\0 payments"',
    )
    expect(await refused({ path: pathOf('null-title'), content: encode(inTitle) })).toEqual([
      { path: 'title', message: NULL, line: 2, column: 1 },
    ])
    // In a reference of a file: the question the module asks of the store was what failed.
    expect(
      await refused({
        path: pathOf('null-reference'),
        content: encode(markdown('A runbook.', { header: 'related: ["a\\0b.md"]' })),
      }),
    ).toEqual([{ path: 'related.0', message: NULL, line: 7, column: 11 }])
    // In a header sent as JSON: half of a pair in a field, and a null character under x_.
    const csv = 'a,amount\n1,2\n'
    expect(
      await refused({
        path: 'applications/checkout/runbooks/lone-title.csv',
        content: encode(csv),
        header: { ...headerOnly, title: 'a\ud800b' },
      }),
    ).toEqual([{ path: 'title', message: HALF }])
    expect(
      await refused({
        path: 'applications/checkout/runbooks/lone-reference.csv',
        content: encode(csv),
        header: { ...headerOnly, related: ['a\ud800b.md'] },
      }),
    ).toEqual([{ path: 'related.0', message: HALF }])
    expect(
      await refused({
        path: 'applications/checkout/runbooks/null-note.csv',
        content: encode(csv),
        header: { ...headerOnly, x_note: { k: 'a\u0000b' } },
      }),
    ).toEqual([{ path: 'x_note.k', message: NULL }])
    expect(await documentEvents()).toBe(before)
    const written = await database.pool.query(
      "select count(*)::int as n from documents where path ~ '(null-|lone-)'",
    )
    expect(written.rows[0].n).toBe(0)

    // A null character in the body of a file is a byte like any other, and a whole pair is a character like any other.
    const text = await documents.create(
      {
        path: 'applications/checkout/runbooks/null-body.txt',
        content: encode('a\u0000💶b\n'),
        header: headerOnly,
      },
      alice,
      nextRequest(),
    )
    expect(await storedBytes(text.document.sha256)).toEqual(copy(encode('a\u0000💶b\n')))
    const inMarkdown = await documents.create(
      { path: pathOf('null-body'), content: encode(markdown('Before \u0000 after. 💶')) },
      alice,
      nextRequest(),
    )
    expect(afterHeader(await storedBytes(inMarkdown.document.sha256))).toEqual(
      afterHeader(encode(markdown('Before \u0000 after. 💶'))),
    )

    // Over HTTP. A file sent as JSON with half of a pair in it would be stored changed, and was.
    const body = await post(app, {
      path: pathOf('lone-body'),
      content: markdown('Run \ud800the job.'),
    })
    expect(body.status).toBe(400)
    expect((await problemOf(body)).errors).toEqual([{ path: 'body.content', message: HALF }])
    // A reference with a null character made the comparison in the store fail.
    const reference = await app.request(
      '/v1/resolve?reference=applications%2Fcheckout%2Fprd%2F%00.md',
      { headers: asAlice() },
    )
    expect(reference.status).toBe(400)
    // The API names a fault of a request field in its own words, which are those of the collections since R1.3.
    expect((await problemOf(reference)).errors).toEqual([
      { path: 'query.reference', message: 'contains a null character, which cannot be stored' },
    ])
    expect(await documentEvents()).toBe(before + 2)
  })

  // ---- Files that are not Markdown ----

  test('a text file takes the header sent as JSON and stores its bytes as they came', async () => {
    const content = encode('day,amount\n2026-11-28,12\n')
    const created = await documents.create(
      {
        path: 'applications/checkout/runbooks/report.csv',
        content,
        header: { ...headerOnly, runbook: { applications: ['applications/checkout'] } },
      },
      alice,
      nextRequest(),
    )
    expect(created.document.media_type).toBe('text/csv')
    expect(created.document.size_bytes).toBe(content.byteLength)
    expect(created.document.header).toMatchObject({
      title: 'A report',
      type: 'runbook',
      authors: ['alice'],
      runbook: { applications: ['applications/checkout'] },
    })
    expect(await storedBytes(created.document.sha256)).toEqual(copy(content))
    expect(created.warnings).toEqual([])
  })

  test('the bytes of a file that is not text must be those of the type its path names', async () => {
    const pdf = { path: 'applications/checkout/slides/deck.pdf', header: headerOnly }
    const good = await documents.create({ ...pdf, content: pdfFile() }, alice, nextRequest())
    expect(good.document.media_type).toBe('application/pdf')
    expect(await storedBytes(good.document.sha256)).toEqual(copy(pdfFile()))
    for (const kind of ['docx', 'pptx', 'xlsx'] as const) {
      const office = await documents.create(
        {
          path: `applications/checkout/office/sheet.${kind}`,
          content: officeFile(kind),
          header: headerOnly,
        },
        alice,
        nextRequest(),
      )
      expect(office.document.media_type).toContain(
        kind === 'docx' ? 'wordprocessingml' : kind === 'pptx' ? 'presentationml' : 'spreadsheetml',
      )
    }
    const cases: [string, Uint8Array, string][] = [
      ['deck.pdf', hostileFiles.png(), 'is not a .pdf file: its bytes are those of a .png file'],
      ['deck.pdf', hostileFiles.elf(), 'is not a .pdf file: its bytes are those of a .elf file'],
      ['deck.pdf', hostileFiles.exe(), 'is not a .pdf file: its bytes are those of a .exe file'],
      [
        'deck.pdf',
        new Uint8Array(0),
        'is not a .pdf file: its bytes are of no type the service recognises',
      ],
      [
        'deck.pdf',
        encode('a text that says nothing'),
        'is not a .pdf file: its bytes are of no type the service recognises',
      ],
      ['deck.pdf', officeFile('docx'), 'is not a .pdf file: its bytes are those of a .docx file'],
      ['sheet.docx', plainZipFile(), 'is not a .docx file: its bytes are those of a .zip file'],
      ['deck.pptx', officeFile('docx'), 'is not a .pptx file: its bytes are those of a .docx file'],
    ]
    const events = await documentEvents()
    for (const [name, bytes, message] of cases) {
      let thrown: unknown
      try {
        await documents.create(
          { path: `applications/checkout/office/${name}`, content: bytes, header: headerOnly },
          alice,
          nextRequest(),
        )
      } catch (error) {
        thrown = error
      }
      expect(thrown, name).toBeInstanceOf(Problem)
      expect(thrown, name).toMatchObject({ status: 422 })
      expect((thrown as Problem).issues, name).toEqual([{ path: 'body.file', message }])
    }
    expect(await documentEvents()).toBe(events)
  })

  // ---- Reading ----

  test('reads a document by its id, and answers nothing for one that does not exist', async () => {
    const created = await documents.create(
      { path: pathOf('read'), content: encode(markdown('A runbook.')) },
      alice,
      nextRequest(),
    )
    expect(await documents.get(created.document.id)).toEqual(created.document)
    expect(await documents.get(MISSING_ID)).toBeUndefined()
    const content = await documents.content(created.document.id)
    if (content === undefined) throw new Error('The document was not found')
    expect(content.view).toEqual(created.document)
    expect(new Uint8Array(await new Response(content.body).arrayBuffer())).toEqual(
      await storedBytes(created.document.sha256),
    )
  })

  test('resolves a document by its id, by its path, and by a former path', async () => {
    const created = await documents.create(
      { path: pathOf('moved'), content: encode(markdown('A runbook.')) },
      alice,
      nextRequest(),
    )
    const id = created.document.id
    expect(await documents.resolve(id)).toEqual({ document: created.document, resolved_by: 'id' })
    expect(await documents.resolve(id.toUpperCase())).toMatchObject({ resolved_by: 'id' })
    expect(await documents.resolve(pathOf('moved'))).toMatchObject({ resolved_by: 'path' })
    expect(await documents.resolve(`/${pathOf('moved')}`)).toMatchObject({ resolved_by: 'path' })
    // A fragment names a part of the document and is left out. Found in the review of R1.4: it was looked up as part of the path, and the document was not found.
    expect(await documents.resolve(`${id}#goals`)).toMatchObject({ resolved_by: 'id' })
    expect(await documents.resolve(`/${pathOf('moved')}#goals`)).toMatchObject({
      resolved_by: 'path',
    })
    expect(await documents.resolve('#goals')).toBeUndefined()
    // A former path is a row of the table, written by a move (R1.6); here it is written by hand, as a move writes it. The answer names it among the former paths and in the header alike, both read from the table. Until the review of R1.6 the header of the answer kept the copy in the row, which said there was none, and this test expected that.
    await database.pool.query(
      'insert into document_aliases (alias, document_id, created_at) values ($1, $2, now())',
      [pathOf('former'), id],
    )
    expect(await documents.resolve(pathOf('former'))).toEqual({
      document: {
        ...created.document,
        aliases: [pathOf('former')],
        header: { ...created.document.header, aliases: [pathOf('former')] },
      },
      resolved_by: 'alias',
    })
    expect((await documents.get(id))?.aliases).toEqual([pathOf('former')])
    expect((await documents.get(id))?.header.aliases).toEqual([pathOf('former')])
    expect(await documents.resolve(pathOf('ghost'))).toBeUndefined()
    expect(await documents.resolve('/')).toBeUndefined()
    // A reference that is a path names the document that has it before the one that had it.
    const taker = await documents.create(
      { path: pathOf('former'), content: encode(markdown('The taker.')) },
      alice,
      nextRequest(),
    )
    expect(await documents.resolve(pathOf('former'))).toMatchObject({
      document: { id: taker.document.id },
      resolved_by: 'path',
    })
  })

  test('a reference names a document that is not deleted by its id, its path or a former path, and never one that is deleted', async () => {
    // The question the header module asks of the index (FR-H8), through the store. A reference that names nothing is only a warning, so this must never throw.
    const created = await documents.create(
      { path: pathOf('referred'), content: encode(markdown('A runbook.')) },
      alice,
      nextRequest(),
    )
    const id = created.document.id
    await database.pool.query(
      'insert into document_aliases (alias, document_id, created_at) values ($1, $2, now())',
      [pathOf('renamed-away'), id],
    )
    expect(await liveDocumentExists(database.db, { id })).toBe(true)
    expect(await liveDocumentExists(database.db, { path: pathOf('referred') })).toBe(true)
    expect(await liveDocumentExists(database.db, { path: pathOf('renamed-away') })).toBe(true)
    expect(await liveDocumentExists(database.db, { id: MISSING_ID })).toBe(false)
    expect(await liveDocumentExists(database.db, { path: pathOf('never-written') })).toBe(false)
    // A deleted document is not one a reference names, by its id, its path or a former path.
    await database.pool.query('update documents set deleted_at = now() where id = $1', [id])
    expect(await liveDocumentExists(database.db, { id })).toBe(false)
    expect(await liveDocumentExists(database.db, { path: pathOf('referred') })).toBe(false)
    expect(await liveDocumentExists(database.db, { path: pathOf('renamed-away') })).toBe(false)
    expect(await documents.resolve(id)).toBeUndefined()
  })

  test('a file that is not in the object store is a fault of the stores, and is logged as one', async () => {
    const created = await documents.create(
      { path: pathOf('lost'), content: encode(markdown('A runbook.')) },
      alice,
      nextRequest(),
    )
    await blobs.delete(blobKey(created.document.sha256))
    let thrown: unknown
    try {
      await documents.content(created.document.id)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).not.toBeInstanceOf(Problem)
    expect((thrown as Error).message).toContain('is not in the object store')
    const response = await app.request(`/v1/documents/${created.document.id}/content`, {
      headers: asAlice(),
    })
    expect(response.status).toBe(500)
    const problem = await problemOf(response)
    expect(problem.type).toBe('https://blueprint.example/problems/internal')
    expect(problem.detail).toBeUndefined()
    // The document itself is still there.
    expect((await documents.get(created.document.id))?.path).toBe(pathOf('lost'))
  })

  // ---- Concurrency ----

  test('of several writers of one path at once, exactly one creates the document', async () => {
    const attempts = Array.from({ length: 8 }, (_, index) =>
      post(app, { path: pathOf('race'), content: markdown(`Writer ${index}.`) }).then((response) =>
        response.status === 201
          ? 'created'
          : response.status === 409
            ? 'conflict'
            : `other ${response.status}`,
      ),
    )
    const outcomes = await Promise.all(attempts)
    expect(outcomes.filter((outcome) => outcome === 'created')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome === 'conflict')).toHaveLength(7)
    const rows = await database.pool.query('select id from documents where path = $1', [
      pathOf('race'),
    ])
    expect(rows.rows).toHaveLength(1)
    const id = rows.rows[0].id as string
    expect(await writtenFor(id)).toEqual({ documents: 1, versions: 1, jobs: 1, events: 1 })
  })

  test('waits for an archive of the collection that is under way, and then sees it', async () => {
    // The share lock of R1.4 (architecture.md, section 9.2): a document is not created in a collection at the moment it is archived.
    await collections.create(
      { kind: 'application', slug: 'racing', name: 'Racing', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    const racing = await collections.get('application', 'racing')
    const other = await database.pool.connect()
    try {
      await other.query('begin')
      // An archive under way: the row is changed and not yet committed, as a patch holds it from its reading to its commit.
      await other.query('update collections set archived_at = now() where id = $1', [racing?.id])
      let done = false
      const creating = post(app, {
        path: pathOf('racing', 'applications/racing'),
        content: markdown('A runbook.').replaceAll('applications/checkout', 'applications/racing'),
      }).then((response) => {
        done = true
        return response
      })
      await Bun.sleep(400)
      // The create has not been answered: it waits for the row.
      expect(done).toBe(false)
      await other.query('commit')
      const response = await creating
      expect(response.status).toBe(422)
      expect((await problemOf(response)).errors?.[0]?.message).toContain('is archived')
    } finally {
      other.release()
    }
    const rows = await database.pool.query(
      "select id from documents where path like 'applications/racing/%'",
    )
    expect(rows.rows).toEqual([])
  })

  test('holds a share lock on the collection from its reading to its commit, so that an archive waits for it', async () => {
    await collections.create(
      { kind: 'application', slug: 'held', name: 'Held', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    const { service: held, atTheStore: reached, release } = serviceHeldAtTheStore()
    let written = false
    const creating = held
      .create(
        {
          path: pathOf('held', 'applications/held'),
          content: encode(
            markdown('A runbook.').replaceAll('applications/checkout', 'applications/held'),
          ),
        },
        alice,
        nextRequest(),
      )
      .then((result) => {
        written = true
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
    // The archive has not been answered: it waits for the lock the create holds.
    expect(archived).toBe(false)
    expect(written).toBe(false)
    release()
    expect((await creating).document.path).toBe(pathOf('held', 'applications/held'))
    expect(await archiving).toBe('archived')
    // Both landed, in one order: the document was created in the collection, and the collection was then archived.
    expect(await collections.stateOf('applications/held')).toBe('archived')
    expect(await documents.resolve(pathOf('held', 'applications/held'))).toMatchObject({
      resolved_by: 'path',
    })
  })

  test('a writer that read the path as free before another took it is refused by the index', async () => {
    // The first reading passes for both writers, so only the unique index can refuse the one that arrives second.
    await collections.create(
      { kind: 'application', slug: 'indexed', name: 'Indexed', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    const file = markdown('A runbook.').replaceAll('applications/checkout', 'applications/indexed')
    const { service: held, atTheStore, release } = serviceHeldAtTheStore()
    const first = held.create(
      { path: pathOf('second-to-arrive', 'applications/indexed'), content: encode(file) },
      alice,
      nextRequest(),
    )
    await atTheStore
    // The first writer has not committed, so the second finds the path free and takes it.
    const second = await documents.create(
      { path: pathOf('second-to-arrive', 'applications/indexed'), content: encode(file) },
      alice,
      nextRequest(),
    )
    release()
    let thrown: unknown
    try {
      await first
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Problem)
    expect(thrown).toMatchObject({ status: 409 })
    expect((thrown as Problem).detail).toContain('Another document took the path')
    expect(await writtenFor(second.document.id)).toEqual({
      documents: 1,
      versions: 1,
      jobs: 1,
      events: 1,
    })
    // The first writer had put its file in the store already. Nothing references it: garbage collection (R2.10) removes such a blob.
  })

  // ---- Over HTTP, with the real service ----

  test('a person reads what a service client wrote, and a client without the scope writes nothing', async () => {
    const created = await post(
      app,
      { path: pathOf('http'), content: markdown('Over HTTP.') },
      writerCredentials,
    )
    expect(created.status).toBe(201)
    expect(created.headers.get('Location')).toMatch(/^\/v1\/documents\/[\da-f-]{36}$/)
    const { document } = (await created.json()) as {
      document: { id: string; revision: number; sha256: string }
    }
    expect(created.headers.get('ETag')).toBe(etagOf(document))
    const [event] = await auditRows(document.id)
    expect(event).toMatchObject({ actor: 'pipeline' })

    const read = await app.request(`/v1/documents/${document.id}`, { headers: asAlice() })
    expect(read.status).toBe(200)
    expect(read.headers.get('ETag')).toBe(`"${document.id}-r1"`)
    expect(((await read.json()) as { document: { path: string } }).document.path).toBe(
      pathOf('http'),
    )
    expect(
      (await app.request(`/v1/documents/${document.id}`, { headers: writerCredentials })).status,
    ).toBe(200)

    const content = await app.request(`/v1/documents/${document.id}/content`, {
      headers: asAlice(),
    })
    expect(content.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
    expect(content.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(content.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(await bytesOf(content)).toEqual(await storedBytes(document.sha256))

    const resolved = await app.request(
      `/v1/resolve?reference=${encodeURIComponent(`/${pathOf('http')}`)}`,
      { headers: asAlice() },
    )
    expect(resolved.status).toBe(200)
    expect(((await resolved.json()) as { resolved_by: string }).resolved_by).toBe('path')
    expect(resolved.headers.get('Location')).toBe(`/v1/documents/${document.id}`)
    // The same document by a reference with a fragment, as a header writes one.
    const withFragment = await app.request(
      `/v1/resolve?reference=${encodeURIComponent(`${document.id}#goals`)}`,
      { headers: asAlice() },
    )
    expect(withFragment.status).toBe(200)
    expect(((await withFragment.json()) as { resolved_by: string }).resolved_by).toBe('id')

    const missing = await app.request(`/v1/documents/${MISSING_ID}`, { headers: asAlice() })
    expect(missing.status).toBe(404)
  })

  test('a document is read whatever the case of the media type it is sent in', async () => {
    // Found in the review of R1.4. RFC 9110, section 8.3.1: the names of media types are case-insensitive, and `Multipart/Form-Data` and `Application/JSON` were answered with a 415.
    const file = markdown('A runbook.')
    const boundary = '73532303241608'
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="path"',
      '',
      pathOf('upper-multipart'),
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"',
      'Content-Type: text/markdown',
      '',
      file,
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const multipart = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...asAlice(), 'Content-Type': `Multipart/Form-Data; boundary=${boundary}` },
      body,
    })
    expect(multipart.status).toBe(201)
    const { document } = (await multipart.json()) as { document: { sha256: string } }
    expect(afterHeader(await storedBytes(document.sha256))).toEqual(afterHeader(encode(file)))

    const json = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...asAlice(), 'Content-Type': 'Application/JSON' },
      body: JSON.stringify({ path: pathOf('upper-json'), content: file }),
    })
    expect(json.status).toBe(201)
  })

  test('a service client without docs:write is refused before the service is asked', async () => {
    const reader = await auth.createClient(
      { name: 'reader-only', scopes: ['docs:read'] },
      alice,
      nextRequest(),
    )
    const response = await post(
      app,
      { path: pathOf('no-scope'), content: markdown('A runbook.') },
      { Authorization: `Bearer ${reader.token}` },
    )
    expect(response.status).toBe(403)
    expect((await problemOf(response)).detail).toContain('"docs:write"')
    const rows = await database.pool.query('select id from documents where path = $1', [
      pathOf('no-scope'),
    ])
    expect(rows.rows).toEqual([])
  })

  test('a PDF travels as multipart, is stored as it came, and is a download', async () => {
    const created = await sendMultipart(app, {
      path: 'applications/checkout/slides/http.pdf',
      file: pdfFile(),
      name: 'http.pdf',
      type: 'application/pdf',
      header: headerOnly,
    })
    expect(created.status).toBe(201)
    const { document } = (await created.json()) as { document: { id: string; sha256: string } }
    expect(await storedBytes(document.sha256)).toEqual(copy(pdfFile()))
    const content = await app.request(`/v1/documents/${document.id}/content`, {
      headers: asAlice(),
    })
    expect(content.headers.get('Content-Type')).toBe('application/pdf')
    expect(content.headers.get('Content-Disposition')).toBe('attachment; filename="http.pdf"')
    expect(content.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(await bytesOf(content)).toEqual(copy(pdfFile()))
  })

  test('a file whose bytes are not those of its type is refused over HTTP, with a 422 about the file', async () => {
    const response = await sendMultipart(app, {
      path: 'applications/checkout/slides/false.pdf',
      file: hostileFiles.png(),
      name: 'false.pdf',
      type: 'application/pdf',
      header: headerOnly,
    })
    expect(response.status).toBe(422)
    expect((await problemOf(response)).errors).toEqual([
      { path: 'body.file', message: 'is not a .pdf file: its bytes are those of a .png file' },
    ])
  })

  test('every creation has its audit event, attributed to who wrote', async () => {
    const rows = await database.pool.query(
      "select actor, client_id, action, document_id, revision from audit_events where action like 'document.%' order by ts, id",
    )
    const creations = rows.rows.filter((row) => row.action === 'document.created')
    const count = await database.pool.query('select count(*)::int as n from documents')
    // One event per document, each naming its document and its first revision.
    expect(creations).toHaveLength(count.rows[0].n as number)
    for (const row of creations) {
      expect(row.revision).toBe(1)
      expect(row.document_id).toMatch(/^[\da-f-]{36}$/)
    }
    expect(creations.filter((row) => row.actor === 'pipeline')).toHaveLength(2)
    expect(creations.filter((row) => row.client_id === null && row.actor === 'alice')).toHaveLength(
      creations.length - 2,
    )
    // Every document has exactly one version and one job.
    const versions = await database.pool.query(
      'select document_id, count(*)::int as n from document_versions group by document_id having count(*) <> 1',
    )
    expect(versions.rows).toEqual([])
    const jobs = await database.pool.query(
      "select payload->>'document_id' as id, count(*)::int as n from jobs group by 1 having count(*) <> 1",
    )
    expect(jobs.rows).toEqual([])
  })
})
