import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { stringify as stringifyYaml } from 'yaml'
import { parseIntFlag } from '../src/bench/stats'
import { loadConfig } from '../src/config'
import { pathTargetIn } from '../src/domain/documents'
import { deriveFile } from '../src/indexing/pipeline'
import { createLogger } from '../src/obs/logger'
import { blobKey } from '../src/storage/blob/keys'
import { defaultLifecycleRules } from '../src/storage/blob/lifecycle'
import { S3BlobStore } from '../src/storage/blob/s3'
import { createS3Client } from '../src/storage/blob/s3-client'
import { createDatabase } from '../src/storage/db'
import { runMigrations } from '../src/storage/db/migrate'

// `bun run seed`: seeds a realistic, schema-valid corpus (default 100,000 documents
// and 1,000,000 chunks, per NFR-1) directly in PostgreSQL using batched `generate_series`
// inserts, and uploads real Markdown blobs (with derived sections and resolved links)
// to S3 for a sample of documents so content reads and link rewriting can be measured
// end-to-end. Safe to run against a dedicated benchmark database.

const BENCH_CLIENT_ID = '00000000-0000-7000-8000-00000000c001'
const BENCH_CLIENT_NAME = 'bench-seeder-client'
const PG_INT_MAX = 2_147_483_647

let totalDocs: number
let chunksPerDoc: number
let totalCollections: number
let requestedBlobs: number
let batchSize: number
let reset: boolean
try {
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
  totalDocs = parseIntFlag('documents', values.documents, { min: 1, max: PG_INT_MAX })
  chunksPerDoc = parseIntFlag('chunks-per-doc', values['chunks-per-doc'], {
    min: 1,
    max: PG_INT_MAX,
  })
  totalCollections = parseIntFlag('collections', values.collections, {
    min: 1,
    max: PG_INT_MAX,
  })
  requestedBlobs = parseIntFlag('blobs', values.blobs, { min: 0, max: PG_INT_MAX })
  batchSize = parseIntFlag('batch-size', values['batch-size'], { min: 1, max: PG_INT_MAX })
  reset = values.reset
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
const blobCount = Math.min(totalDocs, requestedBlobs)

const config = loadConfig()
const logger = createLogger({ ...config, logLevel: 'warn' })
const { pool } = createDatabase(config.databaseUrl, logger)

function sha256Hex(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

interface SampleDocRow {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly header: Record<string, unknown>
}

function buildSampleMarkdown(
  doc: SampleDocRow,
  targets: { readonly byPath?: SampleDocRow; readonly byId?: SampleDocRow },
): string {
  const frontmatter = stringifyYaml(doc.header).trimEnd()
  const lines = [
    '---',
    frontmatter,
    '---',
    '',
    `# ${doc.title}`,
    '',
    'This document is part of the R1.14 scale corpus. It describes PostgreSQL streaming replication, Kubernetes pod disruption budgets, and OAuth2 token rotation.',
    '',
    '## Architecture overview',
    '',
    'Services communicate over mTLS with circuit_breaker protection and bounded backpressure queues. Every request carries an X-Request-Id header.',
    '',
  ]
  if (targets.byPath !== undefined || targets.byId !== undefined) {
    lines.push('## Related documents', '')
    if (targets.byPath !== undefined) {
      lines.push(
        `- See [${targets.byPath.title}](/${targets.byPath.path}) for companion procedures.`,
      )
    }
    if (targets.byId !== undefined) {
      lines.push(
        `- Reference [${targets.byId.title}](${targets.byId.id}#architecture-overview) for cross-service design.`,
      )
    }
    lines.push('')
  }
  lines.push(
    '## Failover runbook',
    '',
    'When primary latency exceeds the p95 threshold, promote the synchronous standby and verify replication lag returns to zero.',
    '',
  )
  return lines.join('\n')
}

try {
  const tStart = performance.now()
  console.log(
    `Seeding ${totalDocs.toLocaleString()} documents, ${(totalDocs * chunksPerDoc).toLocaleString()} chunks, ${totalCollections} collections, ${blobCount} S3 blobs (batch=${batchSize})...`,
  )

  await runMigrations(pool)

  if (reset) {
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
        collections,
        clients
      CASCADE
    `)
    console.log(
      `Truncated existing tables in ${((performance.now() - tReset) / 1000).toFixed(2)} s`,
    )
  }

  // 1. Seed collections (collection 1 "applications/bench-01" holds ~50% of documents
  //    to exercise the "collection holding most of the table" folders query) and one
  //    benchmark service client for client-filtered audit queries.
  const tCol = performance.now()
  for (let i = 1; i <= totalCollections; i++) {
    const kind = i <= 10 ? 'application' : i <= 15 ? 'initiative' : 'infrastructure'
    const slug = `bench-${String(i).padStart(2, '0')}`
    const id = `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`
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
  await pool.query(
    `
    INSERT INTO clients (id, name, scopes, token_hash)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING
    `,
    [
      BENCH_CLIENT_ID,
      BENCH_CLIENT_NAME,
      ['docs:read', 'docs:write', 'search'],
      createHash('sha256').update('bench-seeder-inactive-token').digest('hex'),
    ],
  )
  console.log(
    `Seeded ${totalCollections} collections in ${(performance.now() - tCol).toFixed(0)} ms`,
  )

  // 2. Seed documents + document_versions + audit_events in batches using generate_series.
  //    Every enum, UUIDv7, label, and EffectiveHeader type block matches Blueprint's schemas.
  const tDocs = performance.now()
  let docsInserted = 0

  for (let start = 1; start <= totalDocs; start += batchSize) {
    const end = Math.min(totalDocs, start + batchSize - 1)
    await pool.query(
      `
      WITH seq AS (
        SELECT
          i,
          ('10000000-0000-7000-8000-' || lpad(i::text, 12, '0'))::uuid AS doc_id,
          CASE
            WHEN $3::int = 1 THEN 1
            WHEN i % 2 = 0 THEN 1
            ELSE 2 + ((i / 2) % ($3::int - 1))
          END AS col_idx,
          (ARRAY['guide','runbook','prd','architecture','adr','rfc'])[1 + ((i / 2) % 6)] AS doc_type,
          (ARRAY['approved','approved','approved','in-review','draft','deprecated'])[1 + ((i / 12) % 6)] AS doc_status,
          (ARRAY['implemented','in-progress','not-started','deferred',NULL])[1 + (abs(hashtext(i::text || ':stage')::bigint) % 5)] AS doc_stage,
          (ARRAY['2026-Q1','2026-Q2','2026-Q3','2026-Q4',NULL])[1 + (abs(hashtext(i::text || ':milestone')::bigint) % 5)] AS doc_milestone,
          (ARRAY['internal','internal','public','confidential'])[1 + (abs(hashtext(i::text || ':class')::bigint) % 4)] AS doc_class,
          CASE WHEN i % 20 < 17 THEN 'en' ELSE (ARRAY['fr','de','es'])[1 + (i % 3)] END AS doc_lang,
          (ARRAY['guides/auth','guides/storage','runbooks/db','runbooks/k8s','specs/api/v1','specs/api/v2','adr/2026','postmortems/2026','reference/cli','reference/sdk'])[1 + (abs(hashtext(i::text || ':folder')::bigint) % 10)] AS folder,
          (ARRAY['platform-eng','data-eng','security','sre','core-api'])[1 + (abs(hashtext(i::text || ':owner')::bigint) % 5)] AS owner_slug,
          (ARRAY['kubernetes','postgresql','oauth','failover','replication','latency','migration','backpressure','caching','observability'])[1 + (abs(hashtext(i::text || ':ptag')::bigint) % 10)] AS primary_tag,
          (ARRAY['storage','networking','identity','indexing','search'])[1 + (abs(hashtext(i::text || ':stag')::bigint) % 5)] AS secondary_tag,
          CASE WHEN abs(hashtext(i::text || ':env')::bigint) % 2 = 0 THEN 'prod' ELSE 'staging' END AS env_label,
          timestamptz '2025-01-01T00:00:00Z' + ((i::bigint * 420) * interval '1 second') AS created_ts,
          timestamptz '2025-06-01T00:00:00Z' + ((i::bigint * 420) * interval '1 second') AS updated_ts,
          md5('bench-doc-' || i::text) || md5('bench-doc-ext-' || i::text) AS doc_sha
        FROM generate_series($1::int, $2::int) AS g(i)
      ),
      prepared AS (
        SELECT
          s.*,
          ('00000000-0000-7000-8000-' || lpad(s.col_idx::text, 12, '0'))::uuid AS collection_id,
          CASE
            WHEN s.col_idx <= 10 THEN 'applications/bench-' || CASE WHEN s.col_idx < 10 THEN '0' || s.col_idx::text ELSE s.col_idx::text END
            WHEN s.col_idx <= 15 THEN 'initiatives/bench-' || CASE WHEN s.col_idx < 10 THEN '0' || s.col_idx::text ELSE s.col_idx::text END
            ELSE 'infrastructure/bench-' || CASE WHEN s.col_idx < 10 THEN '0' || s.col_idx::text ELSE s.col_idx::text END
          END AS col_path,
          'Benchmark ' || s.primary_tag || ' ' || s.doc_type || ' #' || s.i AS doc_title,
          'Operational ' || s.doc_type || ' covering ' || s.primary_tag || ' and ' || s.secondary_tag || ' for document ' || s.i AS doc_summary,
          jsonb_build_object('env', s.env_label) AS doc_labels,
          to_char(s.created_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_iso,
          to_char(s.updated_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_iso
        FROM seq s
      ),
      with_headers AS (
        SELECT
          p.*,
          jsonb_build_object(
            'schema_version', 1,
            'id', p.doc_id::text,
            'title', p.doc_title,
            'type', p.doc_type,
            'collection', p.col_path,
            'summary', p.doc_summary,
            'status', p.doc_status,
            'owners', jsonb_build_array(p.owner_slug),
            'authors', jsonb_build_array('bench-seeder'),
            'reviewers', '[]'::jsonb,
            'tags', jsonb_build_array(p.primary_tag, p.secondary_tag),
            'labels', p.doc_labels,
            'classification', p.doc_class,
            'language', p.doc_lang,
            'links', '[]'::jsonb,
            'related', '[]'::jsonb,
            'supersedes', '[]'::jsonb,
            'created', p.created_iso,
            'updated', p.updated_iso,
            'revision', 1,
            'aliases', '[]'::jsonb
          )
          || CASE WHEN p.doc_stage IS NOT NULL THEN jsonb_build_object('stage', p.doc_stage) ELSE '{}'::jsonb END
          || CASE WHEN p.doc_milestone IS NOT NULL THEN jsonb_build_object('milestone', p.doc_milestone) ELSE '{}'::jsonb END
          || CASE WHEN p.doc_status = 'approved' THEN jsonb_build_object('approved_by', 'bench-approver', 'approved_at', p.updated_iso) ELSE '{}'::jsonb END
          || CASE p.doc_type
               WHEN 'prd' THEN jsonb_build_object('prd', jsonb_build_object(
                 'priority', 'P1',
                 'applications', '[]'::jsonb,
                 'infrastructure', '[]'::jsonb,
                 'stakeholders', '[]'::jsonb
               ))
               WHEN 'architecture' THEN jsonb_build_object('architecture', jsonb_build_object(
                 'level', 'container',
                 'views', '[]'::jsonb,
                 'applications', '[]'::jsonb,
                 'infrastructure', '[]'::jsonb,
                 'initiatives', '[]'::jsonb,
                 'decisions', '[]'::jsonb,
                 'quality_attributes', '[]'::jsonb
               ))
               WHEN 'adr' THEN jsonb_build_object('adr', jsonb_build_object(
                 'date', p.created_iso,
                 'decision_makers', jsonb_build_array(p.owner_slug),
                 'consulted', '[]'::jsonb,
                 'informed', '[]'::jsonb
               ))
               WHEN 'rfc' THEN jsonb_build_object('rfc', jsonb_build_object(
                 'start_date', p.created_iso,
                 'discussion', 'https://example.com/rfc/' || p.i::text
               ))
               WHEN 'runbook' THEN jsonb_build_object('runbook', jsonb_build_object(
                 'applications', '[]'::jsonb,
                 'infrastructure', '[]'::jsonb
               ))
               ELSE jsonb_build_object('guide', jsonb_build_object(
                 'applies_to', jsonb_build_array(p.col_path)
               ))
             END AS doc_header
        FROM prepared p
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
          p.col_path || '/' || p.folder || '/doc-' || CASE WHEN p.i < 100000 THEN lpad(p.i::text, 6, '0') ELSE p.i::text END || '.md',
          p.doc_title,
          p.doc_type,
          p.doc_status,
          p.doc_stage,
          p.doc_milestone,
          p.doc_summary,
          ARRAY[p.owner_slug],
          ARRAY[p.primary_tag, p.secondary_tag],
          p.doc_labels,
          p.doc_class,
          p.doc_lang,
          CASE WHEN p.doc_status = 'approved' THEN 'bench-approver' ELSE NULL END,
          CASE WHEN p.doc_status = 'approved' THEN p.updated_ts ELSE NULL END,
          p.doc_header,
          'text/markdown',
          1,
          p.doc_sha,
          2048 + (p.i % 4096),
          'indexed',
          1,
          NULL,
          p.created_ts,
          p.updated_ts
        FROM with_headers p
        ON CONFLICT (id) DO NOTHING
        RETURNING id, current_sha256, current_size_bytes, header, created_at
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
      INSERT INTO audit_events (id, ts, actor, client_id, action, document_id, revision, request_id, detail)
      SELECT
        ('20000000-0000-7000-8000-' || lpad(p.i::text, 12, '0'))::uuid,
        p.updated_ts,
        CASE WHEN p.i % 5 = 0 THEN $5::text ELSE 'bench-seeder-' || (p.i % 10) END,
        CASE WHEN p.i % 5 = 0 THEN $4::uuid ELSE NULL END,
        (ARRAY['document.created','document.updated','document.moved'])[1 + (p.i % 3)],
        p.doc_id,
        1,
        'bench-seed-' || p.i::text,
        jsonb_build_object('revision', 1)
      FROM with_headers p
      ON CONFLICT (id) DO NOTHING
      `,
      [start, end, totalCollections, BENCH_CLIENT_ID, BENCH_CLIENT_NAME],
    )
    docsInserted += end - start + 1
    if (docsInserted % 20000 === 0 || docsInserted === totalDocs) {
      console.log(
        `  documents/versions/audit: ${docsInserted.toLocaleString()} / ${totalDocs.toLocaleString()} (${((performance.now() - tDocs) / 1000).toFixed(1)} s)`,
      )
    }
  }

  // 3. Upload real S3 blobs for the first `blobCount` documents, keeping their YAML
  //    frontmatter identical to their stored `header` and deriving real `document_sections`
  //    and resolved `document_links` so `links=original` and `links=resolved` are exercised
  //    end-to-end.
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

    const fetchLimit = Math.min(totalDocs, blobCount + 2)
    const sampleRowsResult = await pool.query<SampleDocRow>(
      `
      SELECT id, path, title, header
      FROM documents
      WHERE id >= '10000000-0000-7000-8000-000000000001'::uuid
        AND id <= ('10000000-0000-7000-8000-' || lpad($1::text, 12, '0'))::uuid
      ORDER BY id ASC
      `,
      [fetchLimit],
    )
    const sampleRows = sampleRowsResult.rows
    const byIdMap = new Map(sampleRows.map((row) => [row.id, row]))
    const byPathMap = new Map(sampleRows.map((row) => [row.path, row]))

    for (let idx = 0; idx < Math.min(blobCount, sampleRows.length); idx++) {
      const doc = sampleRows[idx] as SampleDocRow
      const nextDoc = sampleRows.length > 1 ? sampleRows[(idx + 1) % sampleRows.length] : undefined
      const otherDoc = sampleRows.length > 2 ? sampleRows[(idx + 2) % sampleRows.length] : nextDoc

      const updatedLabels = {
        ...((doc.header.labels as Record<string, string> | undefined) ?? {}),
        'bench-blob': 'true',
      }
      const updatedHeader = { ...doc.header, labels: updatedLabels }
      const md = buildSampleMarkdown(
        { ...doc, header: updatedHeader },
        { byPath: nextDoc, byId: otherDoc },
      )
      const bytes = Buffer.from(md, 'utf8')
      const sha = sha256Hex(bytes)

      await store.putIfAbsent(blobKey(sha), bytes, { sha256: sha })

      await pool.query(
        `UPDATE documents
         SET current_sha256 = $2,
             current_size_bytes = $3,
             labels = $4::jsonb,
             header = $5::jsonb
         WHERE id = $1`,
        [
          doc.id,
          sha,
          bytes.byteLength,
          JSON.stringify(updatedLabels),
          JSON.stringify(updatedHeader),
        ],
      )
      await pool.query(
        `UPDATE document_versions
         SET sha256 = $2,
             size_bytes = $3,
             header = $4::jsonb
         WHERE document_id = $1 AND revision = 1`,
        [doc.id, sha, bytes.byteLength, JSON.stringify(updatedHeader)],
      )

      const derived = await deriveFile({
        bytes,
        file: { kind: 'markdown', extension: 'md', mediaType: 'text/markdown' },
      })

      await pool.query('DELETE FROM document_sections WHERE document_id = $1', [doc.id])
      for (const section of derived.sections) {
        await pool.query(
          `INSERT INTO document_sections (
            document_id, revision, ord, depth, heading_text, slug, start_offset, end_offset
          ) VALUES ($1, 1, $2, $3, $4, $5, $6, $7)`,
          [
            doc.id,
            section.ord,
            section.depth,
            section.headingText,
            section.slug,
            section.startOffset,
            section.endOffset,
          ],
        )
      }

      await pool.query('DELETE FROM document_links WHERE document_id = $1', [doc.id])
      for (let linkIdx = 0; linkIdx < derived.links.length; linkIdx++) {
        const link = derived.links[linkIdx]
        if (link === undefined) continue
        const targetHead = link.target.split('#', 1)[0] ?? ''
        const resolvedDocumentId =
          link.targetKind === 'id'
            ? (byIdMap.get(targetHead.toLowerCase())?.id ?? null)
            : link.targetKind === 'path'
              ? (byPathMap.get(pathTargetIn(link.target, doc.path))?.id ?? null)
              : null
        await pool.query(
          `INSERT INTO document_links (
            document_id, revision, ord, kind, raw_target, target, target_kind, fragment,
            resolved_document_id, resolved_asset_id, start_offset, end_offset, line, "column"
          ) VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, $10, $11, $12)`,
          [
            doc.id,
            linkIdx + 1,
            link.kind,
            link.rawTarget,
            link.target,
            link.targetKind,
            link.fragment,
            resolvedDocumentId,
            link.startOffset,
            link.endOffset,
            link.line,
            link.column,
          ],
        )
      }
    }
    console.log(
      `Uploaded ${blobCount} S3 blobs with derived sections and links in ${((performance.now() - tBlob) / 1000).toFixed(2)} s`,
    )
  }

  // 4. Seed document_chunks (totalDocs * chunksPerDoc) with 1-based ordinals,
  //    source='document', and weighted tsvectors matching Blueprint's indexer.
  //    Chunk 1 carries the document's primary topic sentence (~10% of documents per
  //    topic), while chunks 2..N carry varied section text; `rollback` appears on
  //    50% of documents (by document hash) so document-level exclusion queries
  //    (`postgresql -rollback`) exercise real anti-joins and return live matches.
  const tChunks = performance.now()
  const chunkBatchDocs = Math.max(100, Math.floor(batchSize / 2))
  let chunkDocsDone = 0

  for (let start = 1; start <= totalDocs; start += chunkBatchDocs) {
    const end = Math.min(totalDocs, start + chunkBatchDocs - 1)
    await pool.query(
      `
      WITH batch_docs AS (
        SELECT
          id,
          title,
          summary,
          language,
          tags,
          right(id::text, 12)::bigint AS doc_num,
          abs(hashtext(id::text)::bigint) AS doc_hash
        FROM documents
        WHERE id >= ('10000000-0000-7000-8000-' || lpad($1::text, 12, '0'))::uuid
          AND id <= ('10000000-0000-7000-8000-' || lpad($2::text, 12, '0'))::uuid
      ),
      expanded AS (
        SELECT
          d.id AS document_id,
          d.title,
          d.summary,
          CASE WHEN lower(split_part(d.language, '-', 1)) = 'en' THEN 'english' ELSE 'simple' END AS ts_cfg,
          c.ord,
          'Section ' || c.ord || ' › ' || d.tags[1] AS heading_path,
          'Chunk ' || c.ord || ' of ' || d.title || '. '
            || 'Covers ' || d.tags[1] || ' and ' || d.tags[2] || '. '
            || CASE
                 WHEN c.ord = 1 THEN (ARRAY[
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
                 ])[1 + ((d.doc_num / 30) % 10)]
                 ELSE (ARRAY[
                   'Verifies health checks, readiness probes, and graceful shutdown budgets.',
                   'Captures structured logs, trace spans, and per-route latency histograms.',
                   'Audits service client scopes, token hashes, and approval transitions.',
                   'Documents backup verification, point-in-time recovery, and restore drills.',
                   'Details cache invalidation, ETag preconditions, and optimistic concurrency.',
                   'Tracks capacity planning, memory ceilings, and worker pool utilization.',
                   'Defines escalation paths, on-call handoffs, and severity classification.',
                   'Checks schema constraints, index selectivity, and vacuum thresholds.'
                 ])[1 + ((d.doc_hash + c.ord) % 8)]
               END
            || ' '
            || CASE
                 WHEN c.ord = 1 AND right(d.id::text, 3) IN ('042', '043') THEN 'Includes quorum_election_v2 and hyperloglog_sketch diagnostics.'
                 WHEN c.ord = LEAST(2, $3::int) AND right(d.id::text, 2) = '17' THEN 'Uses pg_stat_statements and x_request_id tracing.'
                 WHEN c.ord = 1 AND d.doc_hash % 2 = 0 THEN 'Standard operational procedure and rollback checklist.'
                 ELSE 'Standard operational procedure and verification checklist.'
               END AS chunk_text
        FROM batch_docs d
        CROSS JOIN generate_series(1, $3::int) AS c(ord)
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
        'document',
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
  await pool.query(
    'ANALYZE collections, clients, documents, document_versions, document_sections, document_links, document_chunks, audit_events',
  )
  console.log(`ANALYZE completed in ${((performance.now() - tAnalyze) / 1000).toFixed(2)} s`)
  console.log(`Total seed time: ${((performance.now() - tStart) / 1000).toFixed(2)} s`)
} finally {
  await pool.end()
}
