import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { loadConfig } from '../src/config'
import { createLogger } from '../src/obs/logger'
import { blobKey } from '../src/storage/blob/keys'
import { defaultLifecycleRules } from '../src/storage/blob/lifecycle'
import { S3BlobStore } from '../src/storage/blob/s3'
import { createS3Client } from '../src/storage/blob/s3-client'
import { createDatabase } from '../src/storage/db'
import { runMigrations } from '../src/storage/db/migrate'

// `bun run seed`: seeds a realistic corpus (default 100,000 documents and 1,000,000
// chunks, per NFR-1) directly in PostgreSQL using batched `generate_series` inserts,
// and uploads real Markdown blobs to S3 for a sample of documents so content reads
// can be measured end-to-end. Safe to run against a dedicated benchmark database.

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    documents: { type: 'string', default: '100000' },
    'chunks-per-doc': { type: 'string', default: '10' },
    collections: { type: 'string', default: '20' },
    blobs: { type: 'string', default: '100' },
    'batch-size': { type: 'string', default: '5000' },
    reset: { type: 'boolean', default: false },
  },
})

const totalDocs = Number.parseInt(values.documents, 10)
const chunksPerDoc = Number.parseInt(values['chunks-per-doc'], 10)
const totalCollections = Number.parseInt(values.collections, 10)
const blobCount = Math.min(totalDocs, Number.parseInt(values.blobs, 10))
const batchSize = Number.parseInt(values['batch-size'], 10)

if (
  !Number.isInteger(totalDocs) ||
  totalDocs < 1 ||
  !Number.isInteger(chunksPerDoc) ||
  chunksPerDoc < 1 ||
  !Number.isInteger(totalCollections) ||
  totalCollections < 1 ||
  !Number.isInteger(blobCount) ||
  blobCount < 0 ||
  !Number.isInteger(batchSize) ||
  batchSize < 1
) {
  console.error('Invalid numeric argument to scripts/seed.ts')
  process.exit(1)
}

const config = loadConfig()
const logger = createLogger({ ...config, logLevel: 'warn' })
const { pool } = createDatabase(config.databaseUrl, logger)

function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function buildSampleMarkdown(index: number, collectionSlug: string): string {
  return [
    '---',
    'schema_version: 1',
    `title: "Benchmark Document ${index} — Kubernetes Failover and PostgreSQL Replication"`,
    'type: guide',
    'status: approved',
    `collection: ${collectionSlug}`,
    'owners: [platform-eng]',
    'authors: [bench-seeder]',
    'created: 2026-06-01',
    'updated: 2026-11-15T00:00:00Z',
    'revision: 1',
    'tags: [kubernetes, postgresql, failover, benchmark]',
    'classification: internal',
    `summary: "Operational guide ${index} covering PostgreSQL replication, Kubernetes failover, and OAuth token rotation."`,
    'guide:',
    `  applies_to: [${collectionSlug}]`,
    '---',
    '',
    `# Benchmark Document ${index}`,
    '',
    'This document is part of the R1.14 scale corpus. It describes PostgreSQL streaming replication, Kubernetes pod disruption budgets, and OAuth2 token rotation.',
    '',
    '## Architecture overview',
    '',
    'Services communicate over mTLS with circuit_breaker protection and bounded backpressure queues. Every request carries an X-Request-Id header.',
    '',
    '## Failover runbook',
    '',
    'When primary latency exceeds the p95 threshold, promote the synchronous standby and verify replication lag returns to zero.',
    '',
  ].join('\n')
}

const tStart = performance.now()
console.log(
  `Seeding ${totalDocs.toLocaleString()} documents, ${(totalDocs * chunksPerDoc).toLocaleString()} chunks, ${totalCollections} collections, ${blobCount} S3 blobs (batch=${batchSize})...`,
)

await runMigrations(pool)

if (values.reset) {
  const tReset = performance.now()
  await pool.query(`
    TRUNCATE TABLE
      document_chunks,
      document_links,
      document_sections,
      document_aliases,
      document_versions,
      asset_versions,
      assets,
      audit_events,
      jobs,
      documents,
      collections
    CASCADE
  `)
  console.log(`Truncated existing tables in ${((performance.now() - tReset) / 1000).toFixed(2)} s`)
}

// 1. Seed collections: collection 1 ("applications/bench-01") will hold ~50% of documents
// to exercise the "collection holding most of the table" folders query.
const tCol = performance.now()
const collectionIds: string[] = []
const collectionSlugs: string[] = []

for (let i = 1; i <= totalCollections; i++) {
  const kind = i <= 10 ? 'application' : i <= 15 ? 'initiative' : 'infrastructure'
  const segment = i <= 10 ? 'applications' : i <= 15 ? 'initiatives' : 'infrastructure'
  const slug = `bench-${String(i).padStart(2, '0')}`
  const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
  collectionIds.push(id)
  collectionSlugs.push(`${segment}/${slug}`)
  await pool.query(
    `
    INSERT INTO collections (id, kind, slug, name, description, owners, labels)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (kind, slug) DO NOTHING
    `,
    [
      id,
      kind,
      slug,
      `Benchmark ${kind} ${i}`,
      `Seeded collection ${i} for R1.14 scale benchmarks`,
      ['platform-eng'],
      JSON.stringify({ tier: i === 1 ? 'primary' : 'standard' }),
    ],
  )
}
console.log(`Seeded ${totalCollections} collections in ${(performance.now() - tCol).toFixed(0)} ms`)

// 2. Upload real S3 blobs for the first `blobCount` documents so content reads work.
const sampleShas: string[] = []
const sampleSizes: number[] = []
if (blobCount > 0) {
  const tBlob = performance.now()
  const store = new S3BlobStore({
    client: createS3Client(config.s3),
    bucket: config.s3.bucket,
    region: config.s3.region,
    logger,
  })
  await store.ensureBucket()
  await store.enableVersioning()
  await store.setLifecycle(defaultLifecycleRules())

  for (let i = 1; i <= blobCount; i++) {
    const colSlug = collectionSlugs[0] as string
    const md = buildSampleMarkdown(i, colSlug)
    const sha = sha256Hex(md)
    const bytes = Buffer.from(md, 'utf8')
    await store.putIfAbsent(blobKey(sha), bytes, { sha256: sha })
    sampleShas.push(sha)
    sampleSizes.push(bytes.byteLength)
  }
  console.log(
    `Uploaded ${blobCount} S3 blobs in ${((performance.now() - tBlob) / 1000).toFixed(2)} s`,
  )
}

// 3. Seed documents + document_versions + audit_events in batches using generate_series.
const tDocs = performance.now()
let docsInserted = 0

for (let start = 1; start <= totalDocs; start += batchSize) {
  const end = Math.min(totalDocs, start + batchSize - 1)
  await pool.query(
    `
    WITH seq AS (
      SELECT
        i,
        ('10000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid AS doc_id,
        CASE
          WHEN i % 2 = 0 THEN 1
          ELSE 2 + ((i / 2) % ($3::int - 1))
        END AS col_idx,
        (ARRAY['guide','runbook','spec','adr','reference','postmortem','rfc','note'])[1 + (i % 8)] AS doc_type,
        (ARRAY['approved','approved','approved','in_review','draft','deprecated'])[1 + (i % 6)] AS doc_status,
        (ARRAY['active','active','proposal','sunset',NULL])[1 + (i % 5)] AS doc_stage,
        (ARRAY['2026-Q1','2026-Q2','2026-Q3','2026-Q4',NULL])[1 + (i % 5)] AS doc_milestone,
        (ARRAY['internal','internal','public','confidential'])[1 + (i % 4)] AS doc_class,
        CASE WHEN i % 20 < 17 THEN 'en' ELSE (ARRAY['fr','de','es'])[1 + (i % 3)] END AS doc_lang,
        (ARRAY['guides/auth','guides/storage','runbooks/db','runbooks/k8s','specs/api/v1','specs/api/v2','adr/2026','postmortems/2026','reference/cli','reference/sdk'])[1 + (i % 10)] AS folder,
        (ARRAY['platform-eng','data-eng','security','sre','core-api'])[1 + (i % 5)] AS owner_slug,
        (ARRAY['kubernetes','postgresql','oauth','failover','replication','latency','migration','backpressure','caching','observability'])[1 + (i % 10)] AS primary_tag,
        (ARRAY['storage','networking','identity','indexing','search'])[1 + ((i / 3) % 5)] AS secondary_tag,
        timestamptz '2025-01-01T00:00:00Z' + ((i::bigint * 540) * interval '1 second') AS created_ts,
        timestamptz '2025-06-01T00:00:00Z' + ((i::bigint * 420) * interval '1 second') AS updated_ts,
        md5('bench-doc-' || i::text) || md5('bench-doc-ext-' || i::text) AS doc_sha
      FROM generate_series($1::int, $2::int) AS g(i)
    ),
    prepared AS (
      SELECT
        s.*,
        ('00000000-0000-4000-8000-' || lpad(s.col_idx::text, 12, '0'))::uuid AS collection_id,
        CASE
          WHEN s.col_idx <= 10 THEN 'applications/bench-' || lpad(s.col_idx::text, 2, '0')
          WHEN s.col_idx <= 15 THEN 'initiatives/bench-' || lpad(s.col_idx::text, 2, '0')
          ELSE 'infrastructure/bench-' || lpad(s.col_idx::text, 2, '0')
        END AS col_path,
        'Benchmark ' || s.primary_tag || ' ' || s.doc_type || ' #' || s.i AS doc_title,
        'Operational ' || s.doc_type || ' covering ' || s.primary_tag || ' and ' || s.secondary_tag || ' for document ' || s.i AS doc_summary
      FROM seq s
    ),
    ins_docs AS (
      INSERT INTO documents (
        id, collection_id, path, title, type, status, stage, milestone, summary,
        owners, tags, labels, classification, language, approved_by, approved_at,
        header, media_type, current_revision, current_sha256, current_size_bytes,
        index_status, indexed_revision, deleted_at, created_at, updated_at
      )
      SELECT
        p.doc_id,
        p.collection_id,
        p.col_path || '/' || p.folder || '/doc-' || lpad(p.i::text, 6, '0') || '.md',
        p.doc_title,
        p.doc_type,
        p.doc_status,
        p.doc_stage,
        p.doc_milestone,
        p.doc_summary,
        ARRAY[p.owner_slug],
        ARRAY[p.primary_tag, p.secondary_tag],
        jsonb_build_object('env', CASE WHEN p.i % 2 = 0 THEN 'prod' ELSE 'staging' END),
        p.doc_class,
        p.doc_lang,
        CASE WHEN p.doc_status = 'approved' THEN 'bench-approver' ELSE NULL END,
        CASE WHEN p.doc_status = 'approved' THEN p.updated_ts ELSE NULL END,
        jsonb_build_object(
          'schema_version', 1,
          'title', p.doc_title,
          'type', p.doc_type,
          'status', p.doc_status,
          'collection', p.col_path,
          'owners', jsonb_build_array(p.owner_slug),
          'tags', jsonb_build_array(p.primary_tag, p.secondary_tag),
          'classification', p.doc_class,
          'language', p.doc_lang,
          'revision', 1
        ),
        'text/markdown',
        1,
        p.doc_sha,
        2048 + (p.i % 4096),
        'indexed',
        1,
        NULL,
        p.created_ts,
        p.updated_ts
      FROM prepared p
      ON CONFLICT (id) DO NOTHING
      RETURNING id, current_sha256, current_size_bytes, header, created_at, updated_at
    ),
    ins_vers AS (
      INSERT INTO document_versions (
        document_id, revision, sha256, size_bytes, header, change_note, author, author_client_id, created_at
      )
      SELECT
        d.id, 1, d.current_sha256, d.current_size_bytes, d.header, 'seeded', 'bench-seeder', NULL, d.created_at
      FROM ins_docs d
      ON CONFLICT (document_id, revision) DO NOTHING
    )
    INSERT INTO audit_events (id, ts, actor, client_id, action, document_id, request_id, detail)
    SELECT
      ('20000000-0000-4000-8000-' || lpad(p.i::text, 12, '0'))::uuid,
      p.updated_ts,
      'bench-seeder-' || (p.i % 10),
      NULL,
      (ARRAY['document.created','document.updated','document.moved'])[1 + (p.i % 3)],
      p.doc_id,
      'bench-seed-' || p.i::text,
      jsonb_build_object('revision', 1)
    FROM prepared p
    ON CONFLICT (id) DO NOTHING
    `,
    [start, end, totalCollections],
  )
  docsInserted += end - start + 1
  if (docsInserted % 20000 === 0 || docsInserted === totalDocs) {
    console.log(
      `  documents/versions/audit: ${docsInserted.toLocaleString()} / ${totalDocs.toLocaleString()} (${((performance.now() - tDocs) / 1000).toFixed(1)} s)`,
    )
  }
}

// Point the first `blobCount` documents at their real S3 blobs.
if (blobCount > 0) {
  for (let i = 1; i <= blobCount; i++) {
    const docId = `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    const sha = sampleShas[i - 1] as string
    const size = sampleSizes[i - 1] as number
    await pool.query(
      `UPDATE documents SET current_sha256 = $2, current_size_bytes = $3 WHERE id = $1`,
      [docId, sha, size],
    )
    await pool.query(
      `UPDATE document_versions SET sha256 = $2, size_bytes = $3 WHERE document_id = $1 AND revision = 1`,
      [docId, sha, size],
    )
  }
}

// 4. Seed document_chunks (totalDocs * chunksPerDoc) with real weighted tsvectors.
const tChunks = performance.now()
const chunkBatchDocs = Math.max(100, Math.floor(batchSize / 2))
let chunkDocsDone = 0

for (let start = 1; start <= totalDocs; start += chunkBatchDocs) {
  const end = Math.min(totalDocs, start + chunkBatchDocs - 1)
  await pool.query(
    `
    WITH batch_docs AS (
      SELECT id, title, summary, language, tags
      FROM documents
      WHERE id >= ('10000000-0000-4000-8000-' || lpad($1::text, 12, '0'))::uuid
        AND id <= ('10000000-0000-4000-8000-' || lpad($2::text, 12, '0'))::uuid
    ),
    expanded AS (
      SELECT
        d.id AS document_id,
        d.title,
        d.summary,
        CASE WHEN d.language LIKE 'en%' THEN 'english' ELSE 'simple' END AS ts_cfg,
        c.ord,
        'Section ' || c.ord || ' > ' || d.tags[1] AS heading_path,
        'Chunk ' || c.ord || ' of ' || d.title || '. '
          || 'Covers ' || d.tags[1] || ' and ' || d.tags[2] || '. '
          || (ARRAY[
               'Describes PostgreSQL streaming replication and synchronous standby promotion.',
               'Covers Kubernetes pod disruption budgets and horizontal autoscaling.',
               'Details OAuth token rotation, JWKS caching, and short-lived bearer scopes.',
               'Explains circuit_breaker thresholds, retries with jitter, and load shedding.',
               'Documents backpressure queues, dead-letter inspection, and worker heartbeats.',
               'Outlines object storage versioning, conditional puts, and lifecycle expiry.',
               'Reviews TLS termination, mTLS certificate rotation, and header sanitization.',
               'Walks through schema migrations, lock timeouts, and zero-downtime rollouts.',
               'Analyzes p95 latency budgets, connection pool sizing, and slow-query plans.',
               'Specifies incident response, alert routing, and postmortem action tracking.'
             ])[1 + (abs(hashtext(d.id::text)) % 10)]
          || ' '
          || CASE
               WHEN c.ord = 0 AND right(d.id::text, 3) = '042' THEN 'Includes quorum_election_v2 and hyperloglog_sketch diagnostics.'
               WHEN c.ord = 1 AND right(d.id::text, 2) = '17' THEN 'Uses pg_stat_statements and x_request_id tracing.'
               ELSE 'Standard operational procedure and rollback checklist.'
             END AS chunk_text
      FROM batch_docs d
      CROSS JOIN generate_series(0, $3::int - 1) AS c(ord)
    )
    INSERT INTO document_chunks (
      id, document_id, revision, ord, section_ord, heading_path, text, token_count, source, search_vector
    )
    SELECT
      e.document_id::text || ':1:' || e.ord::text,
      e.document_id,
      1,
      e.ord,
      e.ord,
      e.heading_path,
      e.chunk_text,
      48,
      'body',
      setweight(to_tsvector(e.ts_cfg::regconfig, e.title), 'A')
        || setweight(to_tsvector(e.ts_cfg::regconfig, e.heading_path || E'\n' || coalesce(e.summary, '')), 'B')
        || setweight(to_tsvector(e.ts_cfg::regconfig, e.chunk_text), 'C')
    FROM expanded e
    ON CONFLICT (document_id, ord) DO NOTHING
    `,
    [start, end, chunksPerDoc],
  )
  chunkDocsDone += end - start + 1
  if (chunkDocsDone % 10000 === 0 || chunkDocsDone === totalDocs) {
    console.log(
      `  document_chunks: ${(chunkDocsDone * chunksPerDoc).toLocaleString()} / ${(totalDocs * chunksPerDoc).toLocaleString()} (${((performance.now() - tChunks) / 1000).toFixed(1)} s)`,
    )
  }
}

// 5. ANALYZE all seeded tables so PostgreSQL planner statistics are accurate.
const tAnalyze = performance.now()
await pool.query('ANALYZE collections, documents, document_versions, document_chunks, audit_events')
console.log(`ANALYZE completed in ${((performance.now() - tAnalyze) / 1000).toFixed(2)} s`)
console.log(`Total seed time: ${((performance.now() - tStart) / 1000).toFixed(2)} s`)

await pool.end()
