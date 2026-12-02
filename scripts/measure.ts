import { parseArgs } from 'node:util'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app'
import { type BenchmarkRow, formatMarkdownTable, summarizeLatencies } from '../src/bench/stats'
import { loadConfig } from '../src/config'
import { createPasswordVerifier } from '../src/domain/auth/accounts'
import { parseStoredPassword } from '../src/domain/auth/passwords'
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
import { S3BlobStore } from '../src/storage/blob/s3'
import { createS3Client } from '../src/storage/blob/s3-client'
import { createDatabase } from '../src/storage/db'
import { queueLagSeconds } from '../src/storage/db/jobs'
import { createReadiness } from '../src/storage/readiness'

// `bun run measure`: measures NFR-2 (metadata read, content read, listing, folders,
// keyword search, audit log) and NFR-3 (indexing lag for <= 50 KB documents) against
// the seeded corpus over a real HTTP socket, PostgreSQL, S3, and indexing worker.

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    samples: { type: 'string', default: '30' },
    warmup: { type: 'string', default: '3' },
    'lag-samples': { type: 'string', default: '10' },
  },
})

const samples = Number.parseInt(values.samples, 10)
const warmup = Number.parseInt(values.warmup, 10)
const lagSamples = Number.parseInt(values['lag-samples'], 10)
const MiB = 1024 * 1024

const config = loadConfig()
const logger = createLogger({ ...config, logLevel: 'error' })
const database = createDatabase(config.databaseUrl, logger)

const verifyPassword = createPasswordVerifier(
  config.auth.basicUsers.map((user) => ({
    name: user.name,
    password: parseStoredPassword(user.passwordHash),
  })),
)
const auth = createAuthService({ database, logger })
const collections = createCollectionService({ database })
const blobs = new S3BlobStore({
  client: createS3Client(config.s3),
  bucket: config.s3.bucket,
  region: config.s3.region,
  logger,
})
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
const derive = createDeriveThread()
const worker = createWorker({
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

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: app.fetch,
})
const baseUrl = `http://127.0.0.1:${server.port}`
const workerLoop = worker.run()

// Create an ephemeral admin client for authenticated benchmark requests.
const clientName = `bench-measure-${Date.now()}`
const createdClient = await auth.createClient(
  { name: clientName, scopes: ['docs:read', 'docs:write', 'search', 'admin'] },
  { kind: 'human', name: 'bench-measure' },
  'bench-measure',
)
const authHeaders = {
  Authorization: `Bearer ${createdClient.token}`,
}

async function getJson<T = unknown>(
  path: string,
): Promise<{ status: number; ms: number; body: T }> {
  const t0 = performance.now()
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeaders })
  const body = (await res.json()) as T
  const ms = performance.now() - t0
  if (res.status !== 200) {
    throw new Error(`GET ${path} returned ${res.status}: ${JSON.stringify(body)}`)
  }
  return { status: res.status, ms, body }
}

async function getText(path: string): Promise<{ status: number; ms: number; text: string }> {
  const t0 = performance.now()
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeaders })
  const text = await res.text()
  const ms = performance.now() - t0
  if (res.status !== 200) {
    throw new Error(`GET ${path} returned ${res.status}: ${text.slice(0, 200)}`)
  }
  return { status: res.status, ms, text }
}

async function measureGet(
  name: string,
  pathFn: (i: number) => string,
  opts: { targetMs?: number; text?: boolean; note?: string } = {},
): Promise<BenchmarkRow> {
  for (let i = 0; i < warmup; i++) {
    if (opts.text) {
      await getText(pathFn(i))
    } else {
      await getJson(pathFn(i))
    }
  }
  const times: number[] = []
  for (let i = 0; i < samples; i++) {
    const r = opts.text ? await getText(pathFn(i)) : await getJson(pathFn(i))
    times.push(r.ms)
  }
  return {
    name,
    summary: summarizeLatencies(times),
    targetMs: opts.targetMs,
    note: opts.note,
  }
}

function build50KbDocument(index: number, uniqueToken: string): string {
  const header = [
    '---',
    'schema_version: 1',
    `title: "Lag Measurement Document ${index} (${uniqueToken})"`,
    'type: guide',
    'status: draft',
    'collection: applications/bench-01',
    'owners: [platform-eng]',
    'authors: [bench-measure]',
    'tags: [benchmark, indexing, lag]',
    'classification: internal',
    `summary: "50 KB document for NFR-3 indexing lag measurement with token ${uniqueToken}."`,
    'guide:',
    '  applies_to: [applications/bench-01]',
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
  // Print corpus counts.
  const counts = await database.pool.query<{
    docs: string
    chunks: string
    audits: string
    collections: string
  }>(`
    SELECT
      (SELECT count(*) FROM documents WHERE deleted_at IS NULL)::text AS docs,
      (SELECT count(*) FROM document_chunks)::text AS chunks,
      (SELECT count(*) FROM audit_events)::text AS audits,
      (SELECT count(*) FROM collections)::text AS collections
  `)
  const c = counts.rows[0]
  console.log(
    `Corpus: ${Number(c?.docs).toLocaleString()} documents, ${Number(c?.chunks).toLocaleString()} chunks, ${Number(c?.audits).toLocaleString()} audit_events, ${Number(c?.collections).toLocaleString()} collections\n`,
  )

  const docId = (i: number) => `10000000-0000-4000-8000-${String(1 + (i % 100)).padStart(12, '0')}`

  const rows: BenchmarkRow[] = []

  // 1. Metadata & content reads (NFR-2)
  rows.push(
    await measureGet('Metadata read (GET /v1/documents/{id})', (i) => `/v1/documents/${docId(i)}`, {
      targetMs: 100,
    }),
  )
  rows.push(
    await measureGet(
      'Content read (links=original)',
      (i) => `/v1/documents/${docId(i)}/content?links=original`,
      { targetMs: 150, text: true },
    ),
  )
  rows.push(
    await measureGet(
      'Content read (links=resolved)',
      (i) => `/v1/documents/${docId(i)}/content?links=resolved`,
      { targetMs: 150, text: true },
    ),
  )

  // 2. Listing & folders (NFR-2: < 200 ms)
  rows.push(
    await measureGet('List documents (default updated DESC)', () => '/v1/documents?limit=25', {
      targetMs: 200,
    }),
  )
  rows.push(
    await measureGet(
      'List documents (collection + status + type)',
      () => '/v1/documents?collection=applications/bench-01&status=approved&type=guide&limit=25',
      { targetMs: 200 },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (tag=kubernetes)',
      () => '/v1/documents?tag=kubernetes&limit=25',
      { targetMs: 200 },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (owner=platform-eng)',
      () => '/v1/documents?owner=platform-eng&limit=25',
      { targetMs: 200 },
    ),
  )
  for (const sort of ['title', 'created', 'milestone', 'type', 'status', 'stage'] as const) {
    rows.push(
      await measureGet(
        `List documents (sort=${sort}, unindexed)`,
        () => `/v1/documents?sort=${sort}&limit=25`,
        { targetMs: 200 },
      ),
    )
  }
  rows.push(
    await measureGet(
      'List documents (text match q=replication)',
      () => '/v1/documents?q=replication&limit=25',
      { targetMs: 200 },
    ),
  )
  rows.push(
    await measureGet(
      'List documents (count=true)',
      () => '/v1/documents?collection=applications/bench-01&count=true&limit=25',
      { targetMs: 200 },
    ),
  )
  rows.push(
    await measureGet(
      'Folders (applications/bench-01, 50% of table)',
      () => '/v1/documents/folders?collection=applications/bench-01',
      { targetMs: 200 },
    ),
  )
  rows.push(
    await measureGet(
      'Folders (applications/bench-02, ~2.6% of table)',
      () => '/v1/documents/folders?collection=applications/bench-02',
      { targetMs: 200 },
    ),
  )

  // 3. Keyword search (NFR-2: < 300 ms)
  rows.push(
    await measureGet(
      'Search english (selective: quorum_election_v2)',
      () => '/v1/search?q=quorum_election_v2&limit=20',
      { targetMs: 300 },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (multi-word: postgresql replication failover)',
      () => '/v1/search?q=postgresql+replication+failover&limit=20',
      { targetMs: 300 },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (phrase: "streaming replication")',
      () => '/v1/search?q=%22streaming+replication%22&limit=20',
      { targetMs: 300 },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (exclusion: postgresql -rollback)',
      () => '/v1/search?q=postgresql+-rollback&limit=20',
      { targetMs: 300 },
    ),
  )
  rows.push(
    await measureGet(
      'Search english (filtered by collection)',
      () => '/v1/search?q=quorum_election_v2&collection=applications/bench-01&limit=20',
      { targetMs: 300 },
    ),
  )
  rows.push(
    await measureGet(
      'Search simple/identifier (pg_stat_statements)',
      () => '/v1/search?q=pg_stat_statements&limit=20',
      { targetMs: 300 },
    ),
  )

  // 4. Audit log (R1.13 at scale)
  rows.push(
    await measureGet('Audit log (by document)', (i) => `/v1/audit?document=${docId(i)}&limit=25`),
  )
  rows.push(
    await measureGet('Audit log (by actor)', () => '/v1/audit?actor=bench-seeder-1&limit=25'),
  )
  rows.push(
    await measureGet('Audit log (by action)', () => '/v1/audit?action=document.updated&limit=25'),
  )
  rows.push(
    await measureGet(
      'Audit log (by time range)',
      () => '/v1/audit?from=2026-01-01T00:00:00Z&to=2026-06-01T00:00:00Z&limit=25',
    ),
  )

  // 5. Indexing lag (NFR-3: p95 < 10 s for <= 50 KB document)
  const lagTimes: number[] = []
  const createdIds: string[] = []
  const runTag = Date.now().toString(36)
  for (let i = 0; i < lagSamples; i++) {
    const token = `lagprobe_${runTag}_${i}`
    const md = build50KbDocument(i, token)
    const path = `applications/bench-01/lag-probe/doc-${runTag}-${i}.md`
    const t0 = performance.now()
    const createRes = await fetch(`${baseUrl}/v1/documents`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path, content: md }),
    })
    if (createRes.status !== 201) {
      throw new Error(`POST /v1/documents returned ${createRes.status}: ${await createRes.text()}`)
    }
    const created = (await createRes.json()) as { document: { id: string } }
    const createdId = created.document.id
    createdIds.push(createdId)

    // Poll until indexed and searchable.
    let indexed = false
    while (performance.now() - t0 < 30_000) {
      const docRes = await getJson<{ document: { index_status: string } }>(
        `/v1/documents/${createdId}`,
      )
      if (docRes.body.document.index_status === 'indexed') {
        indexed = true
        break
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

  console.log(formatMarkdownTable(rows))
  console.log('')

  // 6. EXPLAIN (ANALYZE) checks on key queries.
  const explainSearch = await database.db.execute(sql`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT document_id, ord
    FROM document_chunks
    WHERE search_vector @@ to_tsquery('english', 'quorum_election_v2')
    LIMIT 20
  `)
  console.log('### EXPLAIN: document_chunks GIN lookup (quorum_election_v2)')
  for (const r of explainSearch.rows as Array<{ 'QUERY PLAN': string }>) {
    console.log(r['QUERY PLAN'])
  }

  const explainFolders = await database.db.execute(sql`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT DISTINCT split_part(substring(path FROM length('applications/bench-01/') + 1), '/', 1) AS folder
    FROM documents
    WHERE deleted_at IS NULL
      AND path COLLATE "C" >= 'applications/bench-01/'
      AND path COLLATE "C" < 'applications/bench-010'
  `)
  console.log('\n### EXPLAIN: folders range scan (applications/bench-01, 50% of table)')
  for (const r of explainFolders.rows as Array<{ 'QUERY PLAN': string }>) {
    console.log(r['QUERY PLAN'])
  }

  // Check if any NFR target failed.
  const failed = rows.filter((r) => r.targetMs !== undefined && r.summary.p95Ms >= r.targetMs)
  if (failed.length > 0) {
    console.error(
      `\nFAILED ${failed.length} NFR target(s): ${failed.map((f) => f.name).join(', ')}`,
    )
    process.exitCode = 1
  }
} finally {
  await auth
    .revokeClient(
      createdClient.client.id,
      { kind: 'human', name: 'bench-measure' },
      'bench-measure',
    )
    .catch(() => {})
  worker.stop()
  await workerLoop.catch(() => {})
  derive.end()
  server.stop(true)
  await database.pool.end()
}
