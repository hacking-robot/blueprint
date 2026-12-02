import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app'
import {
  type BenchmarkRow,
  formatMarkdownTable,
  parseIntFlag,
  summarizeLatencies,
} from '../src/bench/stats'
import { loadConfig } from '../src/config'
import { auditEventSchema } from '../src/domain/audit'
import { createPasswordVerifier } from '../src/domain/auth/accounts'
import { parseStoredPassword } from '../src/domain/auth/passwords'
import { documentSchema, resolvedDocumentSchema } from '../src/domain/documents'
import { documentLinksSchema, normalizePublicBaseUrl } from '../src/domain/links'
import { activeStatuses, searchResponseSchema } from '../src/domain/search'
import { createDeriveThread } from '../src/indexing/derive-thread'
import { createWorker } from '../src/indexing/worker'
import { createLogger } from '../src/obs/logger'
import { createAssetService } from '../src/services/asset/service'
import { createAuditService } from '../src/services/audit/service'
import { createAuthService } from '../src/services/auth/service'
import { createCollectionService } from '../src/services/collection/service'
import { createDocumentService } from '../src/services/document/service'
import { createJobService } from '../src/services/job/service'
import { createSearchService } from '../src/services/search/service'
import { blobKey } from '../src/storage/blob/keys'
import { S3BlobStore } from '../src/storage/blob/s3'
import { createS3Client } from '../src/storage/blob/s3-client'
import { createDatabase } from '../src/storage/db'
import { queueLagSeconds } from '../src/storage/db/jobs'
import { collectionIdsIn, foldersStatement } from '../src/storage/db/listing'
import { readQueryTerms, searchDocumentsStatement } from '../src/storage/db/search'
import { createReadiness } from '../src/storage/readiness'

// `bun run measure`: measures NFR-2 (metadata read, content read with original and
// rewritten links, listing, folders, keyword search, audit log) and NFR-3 (indexing
// lag for <= 50 KB documents) against the seeded corpus over a real HTTP socket,
// PostgreSQL, S3, and indexing worker. Validates non-empty results and API schemas,
// prints EXPLAIN (ANALYZE, BUFFERS) plans of the real service statements, and cleans
// up its own ephemeral client and lag-probe documents on exit.

let samples: number
let warmup: number
let lagSamples: number
try {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      samples: { type: 'string', default: '30' },
      warmup: { type: 'string', default: '3' },
      'lag-samples': { type: 'string', default: '10' },
    },
  })
  samples = parseIntFlag('samples', values.samples, { min: 1 })
  warmup = parseIntFlag('warmup', values.warmup, { min: 0 })
  lagSamples = parseIntFlag('lag-samples', values['lag-samples'], { min: 0 })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const MiB = 1024 * 1024
const config = loadConfig()
const logger = createLogger({ ...config, logLevel: 'error' })
const database = createDatabase(config.databaseUrl, logger)
const blobs = new S3BlobStore({
  client: createS3Client(config.s3),
  bucket: config.s3.bucket,
  region: config.s3.region,
  logger,
})

let derive: ReturnType<typeof createDeriveThread> | undefined
let worker: ReturnType<typeof createWorker> | undefined
let workerLoop: ReturnType<ReturnType<typeof createWorker>['run']> | undefined
let server: ReturnType<typeof Bun.serve> | undefined
const inFlightRequests = new Set<Promise<Response>>()
let createdClientId: string | undefined
let createdClientRequestId: string | undefined
const createdIds: string[] = []
const createdSha256s: string[] = []

class InterruptedError extends Error {
  readonly signal: NodeJS.Signals
  constructor(signal: NodeJS.Signals) {
    super(`Interrupted by ${signal}`)
    this.signal = signal
  }
}

const abortController = new AbortController()
let interruptedSignal: NodeJS.Signals | undefined
const onSignal = (signal: NodeJS.Signals) => {
  if (interruptedSignal === undefined) {
    interruptedSignal = signal
    abortController.abort(new InterruptedError(signal))
  }
}
const onSigint = () => onSignal('SIGINT')
const onSigterm = () => onSignal('SIGTERM')
process.on('SIGINT', onSigint)
process.on('SIGTERM', onSigterm)

function throwIfInterrupted(): void {
  if (interruptedSignal !== undefined) {
    throw new InterruptedError(interruptedSignal)
  }
}

function formatShare(count: number, total: number): string {
  const pct = (count / total) * 100
  return `${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}% of table`
}

function build50KbDocument(index: number, uniqueToken: string, collectionAddress: string): string {
  const header = [
    '---',
    'schema_version: 1',
    `title: "Lag Measurement Document ${index} (${uniqueToken})"`,
    'type: guide',
    'status: draft',
    `collection: ${collectionAddress}`,
    'owners: [platform-eng]',
    'authors: [bench-measure]',
    'tags: [benchmark, indexing, lag]',
    'classification: internal',
    `summary: "50 KB document for NFR-3 indexing lag measurement with token ${uniqueToken}."`,
    'guide:',
    `  applies_to: [${collectionAddress}]`,
    '---',
    '',
    `# Lag Measurement Document ${index}`,
    '',
    `Unique search marker: \`${uniqueToken}\`.`,
    '',
  ].join('\n')

  const paragraph =
    'PostgreSQL streaming replication, Kubernetes pod disruption budgets, circuit_breaker protection, ' +
    'and bounded backpressure queues keep read and write latency predictable under sustained load. ' +
    'Every request carries an X-Request-Id header and every write commits its indexing job atomically.\n\n'

  let body = header
  let section = 1
  while (Buffer.byteLength(body, 'utf8') < 48_000) {
    body += `## Section ${section} — Operational Notes\n\n`
    for (let p = 0; p < 5; p++) {
      body += paragraph
    }
    section += 1
  }
  return body
}

try {
  throwIfInterrupted()
  // Check corpus counts before starting the server/worker.
  const counts = await database.pool.query<{
    docs: string
    chunks: string
    audits: string
    collections: string
    links: string
  }>(`
    SELECT
      (SELECT count(*) FROM documents WHERE deleted_at IS NULL)::text AS docs,
      (SELECT count(*) FROM document_chunks)::text AS chunks,
      (SELECT count(*) FROM audit_events)::text AS audits,
      (SELECT count(*) FROM collections)::text AS collections,
      (SELECT count(*) FROM document_links)::text AS links
  `)
  throwIfInterrupted()
  const c = counts.rows[0]
  const totalDocs = Number(c?.docs ?? 0)
  const totalLinks = Number(c?.links ?? 0)
  if (totalDocs === 0) {
    throw new Error('Corpus is empty; run `bun run seed` against this database first.')
  }
  console.log(
    `Corpus: ${totalDocs.toLocaleString()} documents, ${Number(c?.chunks).toLocaleString()} chunks, ${Number(c?.audits).toLocaleString()} audit_events, ${Number(c?.collections).toLocaleString()} collections, ${totalLinks.toLocaleString()} links\n`,
  )

  const blobDocRows = await database.pool.query<{ id: string; path: string }>(`
    SELECT id, path
    FROM documents
    WHERE deleted_at IS NULL
      AND labels @> '{"bench-blob":"true"}'::jsonb
    ORDER BY id ASC
    LIMIT 100
  `)
  throwIfInterrupted()
  const blobDocs = blobDocRows.rows
  const blobDocIds = blobDocs.map((r) => r.id)
  if (blobDocIds.length === 0) {
    throw new Error(
      'No seeded documents with S3 blobs found (expected label bench-blob=true); re-run `bun run seed`.',
    )
  }

  const colRows = await database.pool.query<{ address: string; doc_count: string }>(`
    SELECT
      CASE c.kind
        WHEN 'application' THEN 'applications/' || c.slug
        WHEN 'initiative' THEN 'initiatives/' || c.slug
        ELSE 'infrastructure/' || c.slug
      END AS address,
      count(d.id)::text AS doc_count
    FROM collections c
    INNER JOIN documents d ON d.collection_id = c.id AND d.deleted_at IS NULL
    GROUP BY c.id, c.kind, c.slug
    ORDER BY count(d.id) DESC, c.slug ASC
    LIMIT 2
  `)
  throwIfInterrupted()
  const primaryColRow = colRows.rows[0]
  const secondaryColRow = colRows.rows[1]
  const primaryCollection = primaryColRow?.address
  const primaryCollectionCount = Number(primaryColRow?.doc_count ?? 0)
  const secondaryCollection = secondaryColRow?.address
  const secondaryCollectionCount = Number(secondaryColRow?.doc_count ?? 0)
  if (primaryCollection === undefined) {
    throw new Error('No collections with live documents found in corpus; run `bun run seed` first.')
  }

  const seededClientRow = await database.pool.query<{ id: string }>(`
    SELECT c.id
    FROM clients c
    WHERE c.name = 'bench-seeder-client'
      AND c.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM audit_events a WHERE a.client_id = c.id)
    LIMIT 1
  `)
  throwIfInterrupted()
  const seededClientId = seededClientRow.rows[0]?.id

  const verifyPassword = createPasswordVerifier(
    config.auth.basicUsers.map((user) => ({
      name: user.name,
      password: parseStoredPassword(user.passwordHash),
    })),
  )
  const auth = createAuthService({ database, logger })
  const collections = createCollectionService({ database })
  const documents = createDocumentService({
    database,
    blobs,
    documentBytes: config.limits.documentBytes,
    retentionDeletedDays: config.retentionDeletedDays,
    publicBaseUrl: config.publicBaseUrl,
    logger,
  })
  const assets = createAssetService({
    database,
    blobs,
    assetBytes: config.limits.assetBytes,
    retentionDeletedDays: config.retentionDeletedDays,
    logger,
  })
  derive = createDeriveThread()
  worker = createWorker({
    database,
    blobs,
    derive,
    logger,
    limits: {
      timeoutMs: config.job.timeoutSeconds * 1000,
      memoryLimitBytes: config.job.memoryLimitMb * MiB,
    },
  })
  const readiness = createReadiness({
    database,
    objectStore: blobs,
    queue: {
      waitingSeconds: async () => queueLagSeconds(database.db, new Date()),
      maxLagSeconds: config.queueMaxLagSeconds,
    },
    requireVersioning: config.s3.requireVersioning,
    logger,
  })
  const app = createApp({
    role: 'all',
    logger,
    readiness,
    auth,
    collections,
    documents,
    assets,
    jobs: createJobService({ database }),
    search: createSearchService({ database }),
    audit: createAuditService({ database }),
    verifyPassword,
    documentBytes: config.limits.documentBytes,
    assetBytes: config.limits.assetBytes,
    publicBaseUrl: config.publicBaseUrl,
  })

  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      const pending = Promise.resolve(app.fetch(req, srv))
      inFlightRequests.add(pending)
      void pending.finally(() => inFlightRequests.delete(pending))
      return pending
    },
  })
  const baseUrl = `http://127.0.0.1:${server.port}`
  workerLoop = worker.run()

  // Create an ephemeral admin client for authenticated benchmark requests.
  throwIfInterrupted()
  const runClientKey = `bench-measure-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  createdClientRequestId = runClientKey
  const createdClient = await auth.createClient(
    { name: runClientKey, scopes: ['docs:read', 'docs:write', 'search', 'admin'] },
    { kind: 'human', name: 'bench-measure' },
    runClientKey,
  )
  createdClientId = createdClient.client.id
  throwIfInterrupted()
  const authHeaders = {
    Authorization: `Bearer ${createdClient.token}`,
  }

  async function getJson<T = unknown>(
    path: string,
  ): Promise<{ status: number; ms: number; body: T }> {
    throwIfInterrupted()
    const t0 = performance.now()
    const res = await fetch(`${baseUrl}${path}`, {
      headers: authHeaders,
      signal: abortController.signal,
    })
    const body = (await res.json()) as T
    const ms = performance.now() - t0
    if (res.status !== 200) {
      throw new Error(`GET ${path} returned ${res.status}: ${JSON.stringify(body)}`)
    }
    return { status: res.status, ms, body }
  }

  async function getText(path: string): Promise<{ status: number; ms: number; text: string }> {
    throwIfInterrupted()
    const t0 = performance.now()
    const res = await fetch(`${baseUrl}${path}`, {
      headers: authHeaders,
      signal: abortController.signal,
    })
    const text = await res.text()
    const ms = performance.now() - t0
    if (res.status !== 200) {
      throw new Error(`GET ${path} returned ${res.status}: ${text.slice(0, 200)}`)
    }
    return { status: res.status, ms, text }
  }

  async function measureGet<T = unknown>(
    name: string,
    pathFn: (i: number) => string,
    opts: {
      targetMs?: number
      text?: boolean
      note?: string
      assertFirst?: (body: T) => void
      assertEach?: (body: T) => void
    } = {},
  ): Promise<BenchmarkRow> {
    let checkedFirst = false
    const check = (value: T) => {
      if (!checkedFirst) {
        checkedFirst = true
        opts.assertFirst?.(value)
      }
      opts.assertEach?.(value)
    }

    for (let i = 0; i < warmup; i++) {
      if (opts.text) {
        const r = await getText(pathFn(i))
        check(r.text as T)
      } else {
        const r = await getJson<T>(pathFn(i))
        check(r.body)
      }
    }
    const times: number[] = []
    for (let i = 0; i < samples; i++) {
      if (opts.text) {
        const r = await getText(pathFn(i))
        times.push(r.ms)
        check(r.text as T)
      } else {
        const r = await getJson<T>(pathFn(i))
        times.push(r.ms)
        check(r.body)
      }
    }
    return {
      name,
      summary: summarizeLatencies(times),
      targetMs: opts.targetMs,
      note: opts.note,
    }
  }

  const assertNonEmptyList = (name: string) => ({
    assertFirst: (body: { documents: unknown[] }) => {
      if (body.documents.length === 0) throw new Error(`${name}: returned 0 documents`)
      documentSchema.parse(body.documents[0])
    },
    assertEach: (body: { documents: unknown[] }) => {
      if (body.documents.length === 0) throw new Error(`${name}: returned 0 documents`)
    },
  })

  const assertNonEmptySearch = (name: string) => ({
    assertFirst: (body: { results: unknown[] }) => {
      const parsed = searchResponseSchema.parse(body)
      if (parsed.results.length === 0) throw new Error(`${name}: returned 0 results`)
    },
    assertEach: (body: { results: unknown[] }) => {
      if (body.results.length === 0) throw new Error(`${name}: returned 0 results`)
    },
  })

  const assertNonEmptyAudit = (name: string) => ({
    assertFirst: (body: { events: unknown[] }) => {
      if (body.events.length === 0) throw new Error(`${name}: returned 0 audit events`)
      auditEventSchema.parse(body.events[0])
    },
    assertEach: (body: { events: unknown[] }) => {
      if (body.events.length === 0) throw new Error(`${name}: returned 0 audit events`)
    },
  })

  const docId = (i: number) => blobDocIds[i % blobDocIds.length] as string
  const docPath = (i: number) => blobDocs[i % blobDocs.length]?.path as string
  const resolvedUrlPrefix = `${normalizePublicBaseUrl(config.publicBaseUrl)}/v1/documents/`
  const rows: BenchmarkRow[] = []

  // 1. Metadata, resolve, links & content reads (NFR-2)
  rows.push(
    await measureGet<{ document: unknown }>(
      'Metadata read (GET /v1/documents/{id})',
      (i) => `/v1/documents/${docId(i)}`,
      {
        targetMs: 100,
        assertFirst: (body) => {
          documentSchema.parse(body.document)
        },
      },
    ),
  )
  rows.push(
    await measureGet(
      'Resolve by path (GET /v1/resolve)',
      (i) => `/v1/resolve?reference=${encodeURIComponent(docPath(i))}`,
      {
        targetMs: 100,
        assertFirst: (body) => {
          resolvedDocumentSchema.parse(body)
        },
      },
    ),
  )
  rows.push(
    await measureGet<{ links: unknown[] }>(
      'Document links (GET /v1/documents/{id}/links)',
      (i) => `/v1/documents/${docId(i)}/links`,
      {
        targetMs: 100,
        assertFirst: (body) => {
          const parsed = documentLinksSchema.parse(body)
          if (totalDocs >= 2 && totalLinks > 0 && parsed.links.length === 0) {
            throw new Error('Document links returned 0 links for blob-backed document')
          }
        },
      },
    ),
  )
  rows.push(
    await measureGet<string>(
      'Content read (links=original)',
      (i) => `/v1/documents/${docId(i)}/content?links=original`,
      {
        targetMs: 150,
        text: true,
        assertEach: (text) => {
          if (!text.startsWith('---\n')) {
            throw new Error('Content read (links=original) did not return Markdown frontmatter')
          }
        },
      },
    ),
  )
  rows.push(
    await measureGet<string>(
      'Content read (links=resolved)',
      (i) => `/v1/documents/${docId(i)}/content?links=resolved`,
      {
        targetMs: 150,
        text: true,
        assertEach: (text) => {
          if (totalDocs >= 2 && totalLinks > 0 && !text.includes(resolvedUrlPrefix)) {
            throw new Error(
              `Content read (links=resolved) did not rewrite any link to ${resolvedUrlPrefix}`,
            )
          }
        },
      },
    ),
  )

  // 2. Listing & folders (NFR-2: < 200 ms)
  rows.push(
    await measureGet('List documents (default updated DESC)', () => '/v1/documents?limit=25', {
      targetMs: 200,
      ...assertNonEmptyList('List default'),
    }),
  )
  rows.push(
    await measureGet(
      'List documents (collection + status + type)',
      () =>
        `/v1/documents?collection=${encodeURIComponent(primaryCollection)}&status=approved&type=guide&limit=25`,
      { targetMs: 200, ...assertNonEmptyList('List collection+status+type') },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (tag=kubernetes)',
      () => '/v1/documents?tag=kubernetes&limit=25',
      { targetMs: 200, ...assertNonEmptyList('List tag') },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (owner=platform-eng)',
      () => '/v1/documents?owner=platform-eng&limit=25',
      { targetMs: 200, ...assertNonEmptyList('List owner') },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (label=env=prod)',
      () => '/v1/documents?label=env%3Dprod&limit=25',
      { targetMs: 200, ...assertNonEmptyList('List label') },
    ),
  )
  rows.push(
    await measureGet(
      `List documents (path=${primaryCollection}/guides)`,
      () => `/v1/documents?path=${encodeURIComponent(`${primaryCollection}/guides`)}&limit=25`,
      { targetMs: 200, ...assertNonEmptyList('List path prefix') },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (sort=path, indexed)',
      () => '/v1/documents?sort=path&limit=25',
      { targetMs: 200, ...assertNonEmptyList('List sort=path') },
    ),
  )
  for (const sort of ['title', 'created', 'milestone', 'type', 'status', 'stage'] as const) {
    rows.push(
      await measureGet(
        `List documents (sort=${sort}, unindexed)`,
        () => `/v1/documents?sort=${sort}&limit=25`,
        { targetMs: 200, ...assertNonEmptyList(`List sort=${sort}`) },
      ),
    )
  }
  rows.push(
    await measureGet(
      'List documents (text match q=replication)',
      () => '/v1/documents?q=replication&limit=25',
      { targetMs: 200, ...assertNonEmptyList('List text match') },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (text match selective: q=#1)',
      () => '/v1/documents?q=%231&limit=25',
      { targetMs: 200, ...assertNonEmptyList('List selective text match') },
    ),
  )
  rows.push(
    await measureGet<{ documents: unknown[]; count: number | null }>(
      'List documents (count=true)',
      () => `/v1/documents?collection=${encodeURIComponent(primaryCollection)}&count=true&limit=25`,
      {
        targetMs: 200,
        ...assertNonEmptyList('List count=true'),
        assertEach: (body) => {
          if (body.documents.length === 0 || body.count === null || body.count <= 0) {
            throw new Error(`List count=true returned invalid count=${body.count}`)
          }
        },
      },
    ),
  )
  const primaryShare = formatShare(primaryCollectionCount, totalDocs)
  rows.push(
    await measureGet<{ folders: unknown[] }>(
      `Folders (collection=${primaryCollection}, ${primaryShare})`,
      () => `/v1/documents/folders?collection=${encodeURIComponent(primaryCollection)}`,
      {
        targetMs: 200,
        assertEach: (body) => {
          if (body.folders.length === 0) throw new Error('Folders primary returned 0 folders')
        },
      },
    ),
  )
  rows.push(
    await measureGet<{ folders: unknown[] }>(
      `Folders (path=${primaryCollection}, no collection filter)`,
      () => `/v1/documents/folders?path=${encodeURIComponent(primaryCollection)}`,
      {
        targetMs: 200,
        assertEach: (body) => {
          if (body.folders.length === 0) throw new Error('Folders by path returned 0 folders')
        },
      },
    ),
  )
  if (secondaryCollection !== undefined) {
    const secondaryShare = formatShare(secondaryCollectionCount, totalDocs)
    rows.push(
      await measureGet<{ folders: unknown[] }>(
        `Folders (collection=${secondaryCollection}, ${secondaryShare})`,
        () => `/v1/documents/folders?collection=${encodeURIComponent(secondaryCollection)}`,
        {
          targetMs: 200,
          assertEach: (body) => {
            if (body.folders.length === 0) throw new Error('Folders secondary returned 0 folders')
          },
        },
      ),
    )
  }

  // 3. Keyword search (NFR-2: < 300 ms)
  rows.push(
    await measureGet(
      'Search english (selective: quorum_election_v2)',
      () => '/v1/search?q=quorum_election_v2&limit=20',
      { targetMs: 300, ...assertNonEmptySearch('Search selective') },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (multi-word: postgresql replication failover)',
      () => '/v1/search?q=postgresql+replication+failover&limit=20',
      { targetMs: 300, ...assertNonEmptySearch('Search multi-word') },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (phrase: "streaming replication")',
      () => '/v1/search?q=%22streaming+replication%22&limit=20',
      { targetMs: 300, ...assertNonEmptySearch('Search phrase') },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (exclusion: postgresql -rollback)',
      () => '/v1/search?q=postgresql+-rollback&limit=20',
      { targetMs: 300, ...assertNonEmptySearch('Search exclusion') },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (filtered by collection)',
      () =>
        `/v1/search?q=quorum_election_v2&collection=${encodeURIComponent(primaryCollection)}&limit=20`,
      { targetMs: 300, ...assertNonEmptySearch('Search filtered') },
    ),
  )
  rows.push(
    await measureGet<{ results: unknown[]; count: number | null }>(
      'Search english (count=true: quorum_election_v2)',
      () => '/v1/search?q=quorum_election_v2&count=true&limit=20',
      {
        targetMs: 300,
        ...assertNonEmptySearch('Search count=true'),
        assertEach: (body) => {
          if (body.results.length === 0 || body.count === null || body.count <= 0) {
            throw new Error(`Search count=true returned invalid count=${body.count}`)
          }
        },
      },
    ),
  )
  const phrasePage1 = await getJson<{ results: unknown[]; next_cursor: string | null }>(
    '/v1/search?q=%22streaming+replication%22&limit=20',
  )
  if (phrasePage1.body.next_cursor !== null) {
    const phraseCursor = phrasePage1.body.next_cursor
    rows.push(
      await measureGet(
        'Search english (page 2 cursor: "streaming replication")',
        () =>
          `/v1/search?q=%22streaming+replication%22&limit=20&cursor=${encodeURIComponent(phraseCursor)}`,
        { targetMs: 300, ...assertNonEmptySearch('Search cursor page 2') },
      ),
    )
  }
  rows.push(
    await measureGet(
      'Search simple/identifier (pg_stat_statements)',
      () => '/v1/search?q=pg_stat_statements&limit=20',
      { targetMs: 300, ...assertNonEmptySearch('Search simple') },
    ),
  )

  // 4. Audit log (R1.13 at scale: all five filters)
  rows.push(
    await measureGet(
      'Audit log (by document)',
      (i) => `/v1/audit?document=${docId(i)}&limit=25`,
      assertNonEmptyAudit('Audit by document'),
    ),
  )
  if (seededClientId !== undefined) {
    rows.push(
      await measureGet(
        'Audit log (by client)',
        () => `/v1/audit?client=${seededClientId}&limit=25`,
        assertNonEmptyAudit('Audit by client'),
      ),
    )
  }
  rows.push(
    await measureGet(
      'Audit log (by actor)',
      () => '/v1/audit?actor=bench-seeder-1&limit=25',
      assertNonEmptyAudit('Audit by actor'),
    ),
  )
  rows.push(
    await measureGet(
      'Audit log (by action)',
      () => '/v1/audit?action=document.updated&limit=25',
      assertNonEmptyAudit('Audit by action'),
    ),
  )
  rows.push(
    await measureGet(
      'Audit log (by time range)',
      () => '/v1/audit?from=2025-06-01T00:00:00Z&to=2026-06-01T00:00:00Z&limit=25',
      assertNonEmptyAudit('Audit by time range'),
    ),
  )

  // 5. EXPLAIN (ANALYZE, BUFFERS) checks on the EXACT statements the service executes,
  //    captured before lag-probe writes so row counts reflect the exact seeded corpus.
  const explainSections: string[] = []
  const activeWhere = {
    filter: { deleted: 'exclude' as const, statuses: [...activeStatuses] },
    collectionIds: undefined,
  }
  for (const label of [
    {
      title: 'searchDocumentsStatement (english selective: quorum_election_v2)',
      q: 'quorum_election_v2',
    },
    {
      title: 'searchDocumentsStatement (simple identifier: pg_stat_statements)',
      q: 'pg_stat_statements',
    },
    {
      title: 'searchDocumentsStatement (english phrase: "streaming replication")',
      q: '"streaming replication"',
    },
    {
      title: 'searchDocumentsStatement (english exclusion: postgresql -rollback)',
      q: 'postgresql -rollback',
    },
  ]) {
    throwIfInterrupted()
    const terms = await readQueryTerms(database.db, label.q)
    const stmt = searchDocumentsStatement({
      terms,
      where: activeWhere,
      position: undefined,
      limit: 21,
    })
    const explained = await database.db.execute(sql`EXPLAIN (ANALYZE, BUFFERS) ${stmt}`)
    throwIfInterrupted()
    const planLines = (explained.rows as Array<{ 'QUERY PLAN': string }>).map(
      (r) => r['QUERY PLAN'],
    )
    explainSections.push([`### EXPLAIN: ${label.title}`, ...planLines].join('\n'))
  }

  throwIfInterrupted()
  const primaryColIds = await collectionIdsIn(database.db, [primaryCollection])
  const foldersSql = foldersStatement(database.db, primaryCollection, {
    filter: { deleted: 'exclude', collections: [primaryCollection] },
    collectionIds: primaryColIds,
  }).toSQL()
  const explainFolders = await database.pool.query<{ 'QUERY PLAN': string }>(
    `EXPLAIN (ANALYZE, BUFFERS) ${foldersSql.sql}`,
    foldersSql.params,
  )
  throwIfInterrupted()
  explainSections.push(
    [
      `### EXPLAIN: foldersStatement (collection=${primaryCollection}, ${primaryShare})`,
      ...explainFolders.rows.map((r) => r['QUERY PLAN']),
    ].join('\n'),
  )

  const foldersPathSql = foldersStatement(database.db, primaryCollection, {
    filter: { deleted: 'exclude' },
    collectionIds: undefined,
  }).toSQL()
  const explainFoldersPath = await database.pool.query<{ 'QUERY PLAN': string }>(
    `EXPLAIN (ANALYZE, BUFFERS) ${foldersPathSql.sql}`,
    foldersPathSql.params,
  )
  throwIfInterrupted()
  explainSections.push(
    [
      `### EXPLAIN: foldersStatement (path=${primaryCollection}, no collection filter)`,
      ...explainFoldersPath.rows.map((r) => r['QUERY PLAN']),
    ].join('\n'),
  )

  // 6. Indexing lag (NFR-3: p95 < 10 s for <= 50 KB document)
  if (lagSamples > 0) {
    const lagTimes: number[] = []
    const runTag = Date.now().toString(36)
    for (let i = 0; i < lagSamples; i++) {
      throwIfInterrupted()
      const token = `lagprobe_${runTag}_${i}`
      const md = build50KbDocument(i, token, primaryCollection)
      const path = `${primaryCollection}/lag-probe/doc-${runTag}-${i}.md`
      const t0 = performance.now()
      const createRes = await fetch(`${baseUrl}/v1/documents`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path, content: md }),
        signal: abortController.signal,
      })
      if (createRes.status !== 201) {
        throw new Error(
          `POST /v1/documents returned ${createRes.status}: ${await createRes.text()}`,
        )
      }
      const created = (await createRes.json()) as {
        document: { id: string; sha256: string }
      }
      const createdId = created.document.id
      createdIds.push(createdId)
      createdSha256s.push(created.document.sha256)

      // Poll until indexed and searchable.
      let indexed = false
      while (performance.now() - t0 < 30_000) {
        throwIfInterrupted()
        const docRes = await getJson<{ document: { index_status: string } }>(
          `/v1/documents/${createdId}`,
        )
        if (docRes.body.document.index_status === 'indexed') {
          indexed = true
          break
        }
        if (docRes.body.document.index_status === 'failed') {
          throw new Error(`Document ${createdId} failed indexing`)
        }
        await Bun.sleep(50)
      }
      if (!indexed) {
        throw new Error(`Document ${createdId} was not indexed within 30 s`)
      }
      const searchRes = await getJson<{ results: Array<{ document: { id: string } }> }>(
        `/v1/search?q=${token}`,
      )
      if (!searchRes.body.results.some((item) => item.document.id === createdId)) {
        throw new Error(`Document ${createdId} not found by search for ${token} after indexing`)
      }
      lagTimes.push(performance.now() - t0)
    }
    rows.push({
      name: 'Indexing lag (~48 KB doc -> indexed & searchable)',
      summary: summarizeLatencies(lagTimes),
      targetMs: 10_000,
    })
  }

  throwIfInterrupted()
  console.log(formatMarkdownTable(rows))
  console.log('')
  console.log(explainSections.join('\n\n'))

  // Check if any NFR target failed.
  const failed = rows.filter((r) => r.targetMs !== undefined && r.summary.p95Ms >= r.targetMs)
  if (failed.length > 0) {
    console.error(
      `\nFAILED ${failed.length} NFR target(s): ${failed.map((f) => f.name).join(', ')}`,
    )
    process.exitCode = 1
  }
} catch (error) {
  if (error instanceof InterruptedError || interruptedSignal !== undefined) {
    const signal = error instanceof InterruptedError ? error.signal : interruptedSignal
    console.error(`\nInterrupted by ${signal}; cleaning up benchmark probe rows...`)
    process.exitCode = signal === 'SIGINT' ? 130 : 143
  } else {
    throw error
  }
} finally {
  process.off('SIGINT', onSigint)
  process.off('SIGTERM', onSigterm)
  // Stop accepting new HTTP requests first, then wait for any already-dispatched
  // handler (such as an in-flight POST /v1/documents) to finish its S3 upload and
  // DB commit before stopping the worker and deleting probe rows/blobs.
  server?.stop(true)
  if (inFlightRequests.size > 0) {
    await Promise.allSettled([...inFlightRequests])
  }
  if (worker !== undefined) {
    await worker.stop().catch(() => {})
  }
  if (workerLoop !== undefined) {
    await workerLoop.catch(() => {})
  }
  derive?.end()

  // Clean up lag-probe documents, blobs, and the ephemeral benchmark client so the
  // seeded corpus keeps its exact counts across repeated runs, even if interrupted
  // while a POST /v1/documents response is still in flight.
  if (createdIds.length > 0 || createdClientId !== undefined) {
    const idsToDelete = new Set(createdIds)
    const shasToDelete = new Set(createdSha256s)
    try {
      if (createdClientId !== undefined) {
        const committedByClient = await database.pool.query<{
          id: string
          current_sha256: string
        }>(
          `SELECT DISTINCT d.id, d.current_sha256
           FROM documents d
           INNER JOIN document_versions v ON v.document_id = d.id
           WHERE v.author_client_id = $1::uuid`,
          [createdClientId],
        )
        for (const row of committedByClient.rows) {
          idsToDelete.add(row.id)
          shasToDelete.add(row.current_sha256)
        }
      }
      const deleteIds = [...idsToDelete]
      if (deleteIds.length > 0) {
        await database.pool.query(
          `DELETE FROM jobs WHERE (payload->>'document_id') = ANY($1::text[])`,
          [deleteIds],
        )
        await database.pool.query('DELETE FROM audit_events WHERE document_id = ANY($1::uuid[])', [
          deleteIds,
        ])
        await database.pool.query(
          'DELETE FROM document_versions WHERE document_id = ANY($1::uuid[])',
          [deleteIds],
        )
        await database.pool.query(
          'DELETE FROM document_aliases WHERE document_id = ANY($1::uuid[])',
          [deleteIds],
        )
        await database.pool.query('DELETE FROM documents WHERE id = ANY($1::uuid[])', [deleteIds])
      }
      if (createdClientId !== undefined) {
        await database.pool.query(
          'DELETE FROM audit_events WHERE client_id = $1::uuid OR request_id = $2',
          [createdClientId, createdClientRequestId ?? ''],
        )
        await database.pool.query('DELETE FROM clients WHERE id = $1::uuid', [createdClientId])
      }
    } catch (cleanupError) {
      console.error('Warning: failed to clean up benchmark probe rows:', cleanupError)
    }
    for (const sha of shasToDelete) {
      await blobs.delete(blobKey(sha)).catch((cleanupError) => {
        console.error(`Warning: failed to delete probe blob ${sha}:`, cleanupError)
      })
    }
  }
  await database.pool.end()
}
