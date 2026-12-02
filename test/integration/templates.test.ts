import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import { documentTypes } from '../../src/markdown/header/schema'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { createAuthService } from '../../src/services/auth/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/**
 * The templates against PostgreSQL and the object store (R1.13; prd.md,
 * FR-H11). The check that ends the task is the first: each of the six
 * templates, read over the route and sent back as it is, creates a document.
 */

const LIMIT = 2 * 1024 * 1024
const alice: Principal = { kind: 'human', name: 'alice' }
/** A day far from today, for an application that dates its templates with another clock. */
const OTHER_DAY = new Date('2031-01-05T23:30:00Z')

let container: StartedPostgreSqlContainer | undefined
let store: LocalObjectStore | undefined
let database: Database
let app: ReturnType<typeof createApp>
/** The same service, dating its templates with another day. */
let otherDay: ReturnType<typeof createApp>
let writer: string

const asAlice = () => ({ Authorization: basicCredentials('alice', 'alice-password') })
const asWriter = () => ({ Authorization: `Bearer ${writer}` })

async function template(type: string, headers: Record<string, string>, from = app) {
  const response = await from.request(`/v1/templates/${type}`, { headers })
  expect(response.status, type).toBe(200)
  expect(response.headers.get('Content-Type'), type).toBe('text/markdown; charset=utf-8')
  expect(response.headers.get('X-Content-Type-Options'), type).toBe('nosniff')
  const text = await response.text()
  expect(response.headers.get('Content-Length'), type).toBe(
    String(new TextEncoder().encode(text).byteLength),
  )
  return text
}

async function create(path: string, content: string, headers: Record<string, string>) {
  const response = await app.request('/v1/documents', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content }),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

beforeAll(async () => {
  ;[container, store] = await Promise.all([
    new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
    startRustFS(),
  ])
  const logger = pino({ level: 'silent' })
  database = createDatabase(container.getConnectionUri(), logger)
  await runMigrations(database.pool)
  const blobs = new S3BlobStore({
    client: createS3Client({
      endpoint: store.endpoint,
      region: LOCAL_S3_REGION,
      accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
      secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
      forcePathStyle: true,
      checksumMode: 'WHEN_SUPPORTED',
    }),
    bucket: 'blueprint-templates',
    region: LOCAL_S3_REGION,
    logger,
  })
  await blobs.ensureBucket()
  const auth = createAuthService({ database, logger })
  const collections = createCollectionService({ database })
  const documents: DocumentService = createDocumentService({
    database,
    blobs,
    documentBytes: LIMIT,
    retentionDeletedDays: RETENTION_DELETED_DAYS,
    publicBaseUrl: PUBLIC_BASE_URL,
    logger,
  })
  const services = {
    role: 'all' as const,
    logger,
    readiness: { check: async () => READY },
    auth,
    collections,
    documents,
    assets: createAssetService({
      database,
      blobs,
      assetBytes: 25 * 1024 * 1024,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      logger,
    }),
    jobs: createJobService({ database }),
    search: createSearchService({ database }),
    audit: createAuditService({ database }),
    verifyPassword: (name: string, password: string) =>
      name === 'alice' && password === 'alice-password',
    documentBytes: LIMIT,
    assetBytes: 25 * 1024 * 1024,
    publicBaseUrl: PUBLIC_BASE_URL,
  }
  app = createApp(services)
  otherDay = createApp({ ...services, today: () => OTHER_DAY })
  const client = await auth.createClient(
    { name: 'docs-bot', scopes: ['docs:read', 'docs:write'] },
    alice,
    `req_${crypto.randomUUID()}`,
  )
  writer = client.token
  await collections.create(
    { kind: 'application', slug: 'checkout', name: 'Checkout', owners: ['payments-platform'] },
    alice,
    `req_${crypto.randomUUID()}`,
  )
}, 180_000)

afterAll(async () => {
  await database?.close()
  await store?.stop()
  await container?.stop()
}, 60_000)

describe('the templates over the route', () => {
  test('each of the six, read and sent back as it is, creates a document of its type', async () => {
    for (const type of documentTypes) {
      const text = await template(type, asWriter())
      expect(text, type).toContain(`owners: [docs-bot]\n`)
      const created = await create(`applications/checkout/${type}/untitled.md`, text, asWriter())
      expect(created.status, type).toBe(201)
      const document = created.body.document as Record<string, unknown>
      expect(document.warnings, type).toBeUndefined()
      expect(created.body.warnings, type).toEqual([])
      expect(document.revision, type).toBe(1)
      const header = document.header as Record<string, unknown>
      expect(header.type, type).toBe(type)
      expect(header.owners, type).toEqual(['docs-bot'])
      // The service made the client the author, since the header names none.
      expect(header.authors, type).toEqual(['docs-bot'])
      expect(header.status, type).toBe('draft')
      // The collection came from the path, and the four fields of every write were stamped.
      expect(header.collection, type).toBe('applications/checkout')
      for (const field of ['id', 'created', 'updated', 'revision']) {
        expect(header[field], `${type}: ${field}`).toBeDefined()
      }
      expect(header.aliases, type).toEqual([])
    }
  })

  test('are as valid for a person, who then owns the document, and is its decision maker for an ADR', async () => {
    for (const type of documentTypes) {
      const text = await template(type, asAlice())
      expect(text, type).toContain('owners: [alice]\n')
      const created = await create(`applications/checkout/${type}/by-a-person.md`, text, asAlice())
      expect(created.status, type).toBe(201)
      const header = (created.body.document as Record<string, unknown>).header as Record<
        string,
        unknown
      >
      expect(header.owners, type).toEqual(['alice'])
      expect(header.authors, type).toEqual(['alice'])
      expect(header.approved_by, type).toBeUndefined()
      if (type === 'adr') {
        expect(header.adr, type).toMatchObject({ decision_makers: ['alice'] })
      }
    }
  })

  test('are stored as they were read, with the fields of the service stamped into the header and the body untouched', async () => {
    const text = await template('prd', asAlice())
    const created = await create('applications/checkout/prd/as-read.md', text, asAlice())
    const document = created.body.document as { id: string; revision: number }
    const content = await app.request(`/v1/documents/${document.id}/content`, {
      headers: asAlice(),
    })
    expect(content.status).toBe(200)
    expect(content.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
    const stored = await content.text()
    // The header gained the lines of the service, where the service writes them: before the closing fence, in its order.
    const [head, body] = stored.split('\n---\n\n# Untitled PRD\n')
    expect(head).toMatch(
      new RegExp(
        `\\nid: ${document.id}\\ncreated: \\d{4}-\\d{2}-\\d{2}\\nupdated: \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z\\nrevision: 1$`,
      ),
    )
    // The lines the author read are all still there, and the body is byte for byte what the template held.
    const [readHead = ''] = text.split('\n---\n\n# Untitled PRD\n')
    for (const line of readHead.split('\n')) expect(head, line).toContain(line)
    expect(stored.endsWith(`\n---\n\n# Untitled PRD\n${body}`)).toBe(true)
    expect(stored.slice(stored.indexOf('\n---\n\n# Untitled PRD\n'))).toBe(
      text.slice(text.indexOf('\n---\n\n# Untitled PRD\n')),
    )
  })

  test('date an ADR and an RFC with the day of the clock, in UTC, and write nothing where the path says it', async () => {
    // The day may change while the test runs: it is one of these two.
    const days = [
      new Date().toISOString().slice(0, 10),
      new Date(Date.now() + 60_000).toISOString().slice(0, 10),
    ]
    for (const type of ['adr', 'rfc'] as const) {
      const text = await template(type, asAlice())
      const dated = /\n {2}(?:date|start_date): (\d{4}-\d{2}-\d{2})/.exec(text)?.[1]
      expect(dated, type).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(days, type).toContain(dated ?? '')
    }
    // Another clock, as another day of the year: the same service, asked for its templates again.
    const adr = await template('adr', asAlice(), otherDay)
    expect(adr).toContain('\n  date: 2031-01-05  #')
    // The collection is read from the path: a template made for one collection creates a document in another.
    await app.request('/v1/collections', {
      method: 'POST',
      headers: { ...asAlice(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'application',
        slug: 'ledger',
        name: 'Ledger',
        owners: ['payments-platform'],
      }),
    })
    const prd = await template('prd', asAlice())
    const elsewhere = await create('applications/ledger/prd/elsewhere.md', prd, asAlice())
    expect(elsewhere.status).toBe(201)
    expect((elsewhere.body.document as Record<string, unknown>).collection).toBe(
      'applications/ledger',
    )
  })

  test('creates a document from the template of a client whose name YAML reads as a boolean, null or number', async () => {
    const auth = createAuthService({ database, logger: pino({ level: 'silent' }) })
    for (const name of ['true', 'null', '007']) {
      const { token } = await auth.createClient(
        { name, scopes: ['docs:read', 'docs:write'] },
        alice,
        `req_${crypto.randomUUID()}`,
      )
      const headers = { Authorization: `Bearer ${token}` }
      for (const type of ['prd', 'adr'] as const) {
        const text = await template(type, headers)
        const created = await create(
          `applications/checkout/${type}/actor-${name}.md`,
          text,
          headers,
        )
        expect(created.status, `${type}:${name}`).toBe(201)
        const header = (created.body.document as Record<string, unknown>).header as Record<
          string,
          unknown
        >
        expect(header.owners, `${type}:${name}`).toEqual([name])
        expect(header.authors, `${type}:${name}`).toEqual([name])
        if (type === 'adr') {
          expect(header.adr, `${type}:${name}`).toMatchObject({ decision_makers: [name] })
        }
      }
    }
  })

  test('need credentials and the scope to read, and refuse a type that is not one of the six', async () => {
    expect((await app.request('/v1/templates/prd')).status).toBe(401)
    // The client of the test may read and write; one that may only write is refused.
    const auth = createAuthService({ database, logger: pino({ level: 'silent' }) })
    const { token } = await auth.createClient(
      { name: 'writer-only', scopes: ['docs:write'] },
      alice,
      `req_${crypto.randomUUID()}`,
    )
    const refused = await app.request('/v1/templates/prd', {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(refused.status).toBe(403)
    expect(((await refused.json()) as { detail: string }).detail).toContain('"docs:read"')
    const unknown = await app.request('/v1/templates/spec', { headers: asAlice() })
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { errors: { path: string }[] }).errors[0]?.path).toBe(
      'param.type',
    )
  })
})
