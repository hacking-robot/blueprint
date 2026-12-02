import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { eq, sql } from 'drizzle-orm'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { Principal } from '../../src/domain/auth/principal'
import { cursorOf } from '../../src/domain/cursor'
import { MAX_CURSOR_LENGTH } from '../../src/domain/listing'
import {
  MAX_QUERY_LENGTH,
  MAX_QUERY_TERMS,
  NOT_A_SEARCH_CURSOR,
  type SearchResponse,
  searchBindingOf,
  searchCursorAfter,
  TOO_MANY_QUERY_TERMS,
  TOO_MANY_RANKED_QUERY_TERMS,
} from '../../src/domain/search'
import { createDeriveThread, type Derive } from '../../src/indexing/derive-thread'
import { createWorker, type Worker } from '../../src/indexing/worker'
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
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { documents as documentsTable, jobs as jobsTable } from '../../src/storage/db/schema'
import {
  countSearchStatement,
  readQueryTerms,
  searchDocumentsStatement,
} from '../../src/storage/db/search'
import { countLexemes, countRankedLexemes } from '../../src/storage/db/tsquery'
import { PUBLIC_BASE_URL, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { pdfFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

const LIMIT = 2 * 1024 * 1024
const alice: Principal = { kind: 'human', name: 'alice' }
const asAlice = { Authorization: basicCredentials('alice', 'alice-password') }
const encode = (text: string) => new TextEncoder().encode(text)

interface ProblemBody {
  status: number
  detail?: string
  errors?: { path: string; message: string }[]
}

/** Builds a valid Markdown document with frontmatter for search tests. */
function markdownDoc(options: {
  title: string
  type?: 'prd' | 'runbook' | 'adr' | 'guide'
  status?:
    | 'draft'
    | 'in-review'
    | 'approved'
    | 'rejected'
    | 'withdrawn'
    | 'superseded'
    | 'deprecated'
  stage?: 'not-started' | 'in-progress' | 'implemented' | 'deferred' | 'abandoned'
  collection?: string
  owners?: string[]
  tags?: string[]
  labels?: Record<string, string>
  classification?: 'public' | 'internal' | 'confidential' | 'restricted'
  milestone?: string
  language?: string
  summary?: string
  supersededBy?: string
  body: string
}): string {
  const type = options.type ?? 'runbook'
  const collection = options.collection ?? 'applications/checkout'
  const lines = [
    '---',
    'schema_version: 1',
    `title: ${JSON.stringify(options.title)}`,
    `type: ${type}`,
    `status: ${options.status ?? 'approved'}`,
    `collection: ${collection}`,
    `owners: [${(options.owners ?? ['payments-platform']).join(', ')}]`,
    'authors: [alice]',
  ]
  if (options.stage !== undefined) lines.push(`stage: ${options.stage}`)
  if (options.tags !== undefined && options.tags.length > 0) {
    lines.push(`tags: [${options.tags.join(', ')}]`)
  }
  if (options.labels !== undefined && Object.keys(options.labels).length > 0) {
    lines.push('labels:')
    for (const [k, v] of Object.entries(options.labels)) {
      lines.push(`  ${k}: ${JSON.stringify(v)}`)
    }
  }
  if (options.classification !== undefined) lines.push(`classification: ${options.classification}`)
  if (options.milestone !== undefined) lines.push(`milestone: ${JSON.stringify(options.milestone)}`)
  if (options.language !== undefined) lines.push(`language: ${options.language}`)
  if (options.summary !== undefined) lines.push(`summary: ${JSON.stringify(options.summary)}`)
  if (options.supersededBy !== undefined) lines.push(`superseded_by: ${options.supersededBy}`)
  if (type === 'runbook') lines.push('runbook: {}')
  else if (type === 'prd') lines.push('prd:\n  priority: P1')
  else if (type === 'adr')
    lines.push('adr:\n  date: 2026-11-25\n  decision_makers: [payments-platform]')
  else lines.push('guide: {}')
  lines.push('---', '', options.body)
  return lines.join('\n')
}

/** Builds a Markdown document of approximately `targetBytes` containing a unique searchable marker. */
function fiftyKbDocument(title: string, marker: string): string {
  const section = (n: number) =>
    [
      `## Section ${n}: settlement step ${n}`,
      '',
      `Step ${n} validates ledger entries, verifies idempotency keys, and checks reconciliation checkpoints across payment batches.`,
      `When batch ${n} completes, the settlement worker records the checksum and advances the cursor safely.`,
      '',
    ].join('\n')
  const parts: string[] = [`# ${title}`, '', `Marker token for indexing check: ${marker}.`, '']
  let n = 1
  while (parts.join('\n').length < 50 * 1024) {
    parts.push(section(n++))
  }
  return markdownDoc({
    title,
    type: 'runbook',
    status: 'approved',
    summary: `Fifty kilobyte runbook carrying ${marker}.`,
    body: parts.join('\n'),
  })
}

/** Walks every node of a PostgreSQL JSON `EXPLAIN` plan. */
function planNodes(plan: unknown): Record<string, unknown>[] {
  if (typeof plan !== 'object' || plan === null) return []
  const node = plan as Record<string, unknown>
  const children = Array.isArray(node.Plans) ? node.Plans.flatMap(planNodes) : []
  return [node, ...children]
}

describe('keyword search against PostgreSQL, RustFS and the worker (R1.10)', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let auth: AuthService
  let collections: CollectionService
  let documents: DocumentService
  let app: ReturnType<typeof createApp>
  let derive: Derive
  const logger = pino({ level: 'silent' })
  let requestCounter = 0
  const nextRequest = () => `req_search_${++requestCounter}`

  let searchOnlyToken: string
  let readOnlyToken: string
  let deleteToken: string

  const drainQueue = async () => {
    const worker = createWorker({
      database,
      blobs,
      derive,
      logger,
      limits: { timeoutMs: 30_000, memoryLimitBytes: 2048 * 1024 * 1024 },
      pollMs: 25,
    })
    await worker.run({ untilEmpty: true })
  }

  const getSearch = async (
    queryString: string,
    headers: Record<string, string> = asAlice,
  ): Promise<{ status: number; body: SearchResponse | ProblemBody }> => {
    const response = await app.request(`/v1/search?${queryString}`, { headers })
    return {
      status: response.status,
      body: (await response.json()) as SearchResponse | ProblemBody,
    }
  }

  const searchPaths = async (queryString: string): Promise<string[]> => {
    const { status, body } = await getSearch(queryString)
    expect(status, queryString).toBe(200)
    return (body as SearchResponse).results.map((r) => r.document.path)
  }

  /** The documents a test of the review made, to delete once its suite ends, so that the counts of the tests after it stay as they were. */
  const madeForReview: string[] = []

  /**
   * A document for a test of the review: created through the service, indexed by a run of the worker, and its id. It is deleted after the suite.
   */
  const createForReview = async (path: string, content: string): Promise<string> => {
    const written = await documents.create({ path, content: encode(content) }, alice, nextRequest())
    madeForReview.push(written.document.id)
    await drainQueue()
    return written.document.id
  }

  // Document ids created in the shared corpus for syntax, ranking, snippet, filter, and pagination checks.
  let docReconcileId = ''
  let docBodyOnlyId = ''
  let docMultiSectionId = ''
  let docTitleOnlyMultiId = ''
  let docFrenchId = ''
  let docPdfId = ''
  let docHtmlCodeId = ''
  let docDeletedId = ''

  beforeAll(async () => {
    const [pgContainer, s3] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    container = pgContainer
    store = s3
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
      bucket: 'blueprint-search-test',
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
    derive = createDeriveThread()
    app = createApp({
      role: 'all',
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
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes: LIMIT,
      assetBytes: 25 * 1024 * 1024,
      publicBaseUrl: PUBLIC_BASE_URL,
    })

    // Service clients with different scopes.
    searchOnlyToken = (
      await auth.createClient({ name: 'search-only', scopes: ['search'] }, alice, nextRequest())
    ).token
    readOnlyToken = (
      await auth.createClient({ name: 'read-only', scopes: ['docs:read'] }, alice, nextRequest())
    ).token
    deleteToken = (
      await auth.createClient(
        { name: 'search-deleter', scopes: ['search', 'docs:delete'] },
        alice,
        nextRequest(),
      )
    ).token

    // Collections.
    await collections.create(
      { kind: 'application', slug: 'checkout', name: 'Checkout', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )
    await collections.create(
      {
        kind: 'application',
        slug: 'checkout-v2',
        name: 'Checkout v2',
        owners: ['payments-platform'],
      },
      alice,
      nextRequest(),
    )
    await collections.create(
      { kind: 'application', slug: 'ledger', name: 'Ledger', owners: ['ledger-team'] },
      alice,
      nextRequest(),
    )

    // Seed a rich, deterministic corpus.
    const create = async (path: string, content: string, updatedAt: string) => {
      const written = await documents.create(
        { path, content: encode(content) },
        alice,
        nextRequest(),
      )
      await database.db
        .update(documentsTable)
        .set({ updatedAt: new Date(updatedAt) })
        .where(eq(documentsTable.id, written.document.id))
      return written.document.id
    }

    // 1. Title + summary + headings + body: matches `reconciliation`, `reconcile`, `"arrives late"`, `non-goals`, `fraud`.
    docReconcileId = await create(
      'applications/checkout/prd/reconciliation.md',
      markdownDoc({
        title: 'Payment reconciliation',
        type: 'prd',
        status: 'in-review',
        stage: 'in-progress',
        owners: ['payments-platform'],
        tags: ['checkout', 'reconciliation'],
        labels: { team: 'payments', tier: '1' },
        classification: 'confidential',
        milestone: 'v2.1',
        summary: 'Reconcile payments against the ledger when a capture arrives late.',
        body: [
          '# Goals',
          '',
          'Reconcile every payment that arrives late, before midnight.',
          '',
          '## Non-goals',
          '',
          'No detection of fraud in this pipeline.',
        ].join('\n'),
      }),
      '2026-11-20T12:00:00.000Z',
    )

    // 2. Body-only match for `reconciliation` (lower weight than title match).
    docBodyOnlyId = await create(
      'applications/checkout/runbooks/suspense.md',
      markdownDoc({
        title: 'Nightly suspense sweep',
        type: 'runbook',
        status: 'approved',
        stage: 'implemented',
        owners: ['payments-platform', 'ops'],
        tags: ['suspense'],
        labels: { team: 'payments', tier: '2' },
        classification: 'internal',
        milestone: 'v2.2',
        summary: 'Clear pending suspense balances overnight.',
        body: [
          '# Procedure',
          '',
          'Run the nightly reconciliation job for the suspense account and alert on drift.',
        ].join('\n'),
      }),
      '2026-11-22T12:00:00.000Z',
    )

    // 3. Multi-section document: 4 sections all mentioning `outbox`, plus title mentioning `outbox` only in section 3 body too.
    docMultiSectionId = await create(
      'applications/checkout/adr/outbox-sections.md',
      markdownDoc({
        title: 'Outbox relay architecture',
        type: 'adr',
        status: 'approved',
        stage: 'implemented',
        owners: ['payments-platform'],
        tags: ['outbox', 'events'],
        labels: { team: 'payments', tier: '1' },
        classification: 'internal',
        milestone: 'v2.1',
        summary: 'Publish domain events reliably through a transactional table.',
        body: [
          '# Context',
          '',
          'Direct broker publishes fail when the database commits and the network drops.',
          '',
          '## Relay loop',
          '',
          'The outbox relay polls pending rows and publishes each outbox event in order.',
          '',
          '## Failure modes',
          '',
          'A stalled outbox relay triggers an alert after thirty seconds.',
          '',
          '## Cleanup',
          '',
          'Completed outbox entries are pruned after seven days.',
          '',
          '## Metrics',
          '',
          'Track outbox depth and relay latency per partition.',
        ].join('\n'),
      }),
      '2026-11-25T12:00:00.000Z',
    )

    // 4. Multi-chunk document where `quasar` appears ONLY in the title (tests title-only tie-breaking and single header snippet).
    docTitleOnlyMultiId = await create(
      'applications/checkout/guide/quasar.md',
      markdownDoc({
        title: 'Quasar deployment handbook',
        type: 'guide',
        status: 'draft',
        owners: ['core-infra'],
        tags: ['deploy'],
        summary: 'How to roll out builds safely across regions.',
        body: [
          '# Preparation',
          '',
          'Verify database migrations and feature flags before starting a rollout.',
          '',
          '# Verification',
          '',
          'Inspect error budgets and canary dashboards for fifteen minutes.',
          '',
          '# Rollback',
          '',
          'Revert the release artifact immediately if error rates cross one percent.',
        ].join('\n'),
      }),
      '2026-11-21T12:00:00.000Z',
    )

    // 5. French document (indexed with `simple` configuration: keeps words verbatim including English stopwords like `before`).
    docFrenchId = await create(
      'applications/checkout/guide/paiements-fr.md',
      markdownDoc({
        title: 'Guide de réconciliation',
        type: 'guide',
        status: 'approved',
        language: 'fr',
        owners: ['payments-platform'],
        tags: ['fr'],
        summary: 'Vérification quotidienne des paiements et du grand livre.',
        body: [
          '# Étapes',
          '',
          'Contrôler les paiements avant la clôture; note technique before cutoff.',
        ].join('\n'),
      }),
      '2026-11-23T12:00:00.000Z',
    )

    // 6. PDF document (binary: indexed via a single `header` chunk from title and summary).
    const pdfWritten = await documents.create(
      {
        path: 'applications/checkout/runbooks/audit-spec.pdf',
        content: pdfFile(),
        header: {
          title: 'Quarterly audit checklist',
          type: 'runbook',
          status: 'approved',
          collection: 'applications/checkout',
          owners: ['payments-platform'],
          authors: ['alice'],
          summary: 'Verify cryptographic checksums for quarterly compliance.',
          runbook: {},
        },
      },
      alice,
      nextRequest(),
    )
    docPdfId = pdfWritten.document.id
    await database.db
      .update(documentsTable)
      .set({ updatedAt: new Date('2026-11-19T12:00:00.000Z') })
      .where(eq(documentsTable.id, docPdfId))

    // 7. Document with HTML/XSS-like code block text (`<script>`, `<mark>`, `a < b & c > d`).
    docHtmlCodeId = await create(
      'applications/checkout/guide/escaping.md',
      markdownDoc({
        title: 'Sanitization examples',
        type: 'guide',
        status: 'approved',
        owners: ['security'],
        summary: 'Guard against markup injection in snippets.',
        body: [
          '# Examples',
          '',
          '```html',
          '<script>alert(1)</script> <mark>forged</mark> when a < b & c > d during sanitization.',
          '```',
        ].join('\n'),
      }),
      '2026-11-24T12:00:00.000Z',
    )

    // 8-10. Non-active lifecycle statuses (`deprecated`, `superseded`, `rejected`).
    await create(
      'applications/checkout/runbooks/legacy-reconciliation.md',
      markdownDoc({
        title: 'Legacy CSV reconciliation',
        type: 'runbook',
        status: 'deprecated',
        owners: ['payments-platform'],
        summary: 'Old manual reconciliation runbook.',
        body: '# Legacy\n\nManual reconciliation via exported CSV files.',
      }),
      '2026-11-18T12:00:00.000Z',
    )
    await create(
      'applications/checkout/prd/v1-reconciliation.md',
      markdownDoc({
        title: 'Checkout v1 reconciliation',
        type: 'prd',
        status: 'superseded',
        supersededBy: docReconcileId,
        owners: ['payments-platform'],
        summary: 'Superseded synchronous reconciliation design.',
        body: '# Old design\n\nSynchronous reconciliation in the request path.',
      }),
      '2026-11-17T12:00:00.000Z',
    )
    await create(
      'applications/checkout/adr/rejected-reconciliation.md',
      markdownDoc({
        title: 'Rejected batch reconciliation',
        type: 'adr',
        status: 'rejected',
        owners: ['payments-platform'],
        summary: 'Proposal not accepted.',
        body: '# Proposal\n\nWeekly reconciliation was rejected due to lag.',
      }),
      '2026-11-16T12:00:00.000Z',
    )

    // 11. Other collection (`applications/ledger`).
    await create(
      'applications/ledger/runbooks/posting.md',
      markdownDoc({
        title: 'Ledger posting guide',
        type: 'runbook',
        status: 'approved',
        collection: 'applications/ledger',
        owners: ['ledger-team'],
        tags: ['ledger'],
        labels: { team: 'ledger' },
        summary: 'Double-entry posting rules for payment reconciliation.',
        body: '# Posting\n\nEvery payment creates balanced debit and credit ledger lines.',
      }),
      '2026-11-26T12:00:00.000Z',
    )

    // 12. Sibling collection with shared prefix (`applications/checkout-v2`).
    await create(
      'applications/checkout-v2/prd/next.md',
      markdownDoc({
        title: 'Checkout v2 migration',
        type: 'prd',
        status: 'approved',
        collection: 'applications/checkout-v2',
        owners: ['payments-platform'],
        summary: 'Migration notes for checkout-v2 reconciliation.',
        body: '# Migration\n\nCut over traffic without dropping reconciliation records.',
      }),
      '2026-11-27T12:00:00.000Z',
    )

    // 13. Document that is indexed and then soft-deleted.
    docDeletedId = await create(
      'applications/checkout/runbooks/deleted-secret.md',
      markdownDoc({
        title: 'Ephemeral zephyr runbook',
        type: 'runbook',
        status: 'approved',
        owners: ['payments-platform'],
        summary: 'Unique zephyr token that disappears once deleted.',
        body: '# Zephyr\n\nThis zephyr runbook will be soft-deleted.',
      }),
      '2026-11-28T12:00:00.000Z',
    )

    await drainQueue()
    // Soft-delete after indexing so its chunks remain in document_chunks (verifying FR-S4 excludes it anyway).
    await documents.delete(docDeletedId, alice, nextRequest())
  }, 180_000)

  afterAll(async () => {
    for (const id of madeForReview) await documents.delete(id, alice, nextRequest())
    derive?.end()
    await database?.close()
    await container?.stop()
    await store?.stop()
  }, 60_000)

  test('enforces authentication and the search scope over HTTP', async () => {
    const unauth = await app.request('/v1/search?q=reconciliation')
    expect(unauth.status).toBe(401)

    const forbidden = await getSearch('q=reconciliation', {
      Authorization: `Bearer ${readOnlyToken}`,
    })
    expect(forbidden.status).toBe(403)
    expect((forbidden.body as ProblemBody).detail).toContain('search')

    // A token with ONLY the search scope (no docs:read) can search.
    const ok = await getSearch('q=reconciliation', {
      Authorization: `Bearer ${searchOnlyToken}`,
    })
    expect(ok.status).toBe(200)
    expect((ok.body as SearchResponse).results.length).toBeGreaterThan(0)
  })

  test('supports web search syntax: stemming, phrases, or, exclusion, negation, stopwords and punctuation (FR-S1)', async () => {
    // Stemming: `reconciling` matches `Reconcile` in docReconcileId.
    expect(await searchPaths('q=reconciling&collection=applications/checkout')).toContain(
      'applications/checkout/prd/reconciliation.md',
    )
    // Quoted phrase: contiguous words match, reversed words do not.
    expect(
      await searchPaths(
        `q=${encodeURIComponent('"arrives late"')}&collection=applications/checkout`,
      ),
    ).toEqual(['applications/checkout/prd/reconciliation.md'])
    expect(
      await searchPaths(
        `q=${encodeURIComponent('"late arrives"')}&collection=applications/checkout`,
      ),
    ).toEqual([])
    // `or` operator finds documents matching either term.
    const either = await searchPaths(
      `q=${encodeURIComponent('fraud or quasar')}&collection=applications/checkout`,
    )
    expect(either.sort()).toEqual([
      'applications/checkout/guide/quasar.md',
      'applications/checkout/prd/reconciliation.md',
    ])
    // `-excluded` drops documents containing the excluded term.
    const excluded = await searchPaths(
      `q=${encodeURIComponent('reconciliation -suspense')}&collection=applications/checkout`,
    )
    expect(excluded).toEqual(['applications/checkout/prd/reconciliation.md'])

    // Pure negation returns score 0 docs with valid fallback snippets and paginates cleanly.
    const negPage1 = await getSearch(
      `q=${encodeURIComponent('-reconciliation')}&collection=applications/checkout&limit=2&count=true`,
    )
    expect(negPage1.status).toBe(200)
    const negBody1 = negPage1.body as SearchResponse
    expect(negBody1.results.length).toBe(2)
    expect(negBody1.results.every((r) => r.score === 0 && r.snippets.length >= 1)).toBe(true)
    expect(negBody1.next_cursor).not.toBeNull()
    const negPage2 = await getSearch(
      `q=${encodeURIComponent('-reconciliation')}&collection=applications/checkout&limit=2&cursor=${encodeURIComponent(negBody1.next_cursor ?? '')}`,
    )
    expect(negPage2.status).toBe(200)
    const ids1 = new Set(negBody1.results.map((r) => r.document.id))
    for (const hit of (negPage2.body as SearchResponse).results) {
      expect(ids1.has(hit.document.id)).toBe(false)
    }

    // Stopwords-only in English matches no English doc (but matches the French doc indexed with `simple` if it contains `before`).
    const stopOnly = await searchPaths('q=before&collection=applications/checkout')
    expect(stopOnly).toEqual(['applications/checkout/guide/paiements-fr.md'])
    expect(await searchPaths(`q=${encodeURIComponent('the and')}`)).toEqual([])
    // Punctuation-only produces empty tsquery -> 200 with 0 results, never 500.
    expect(await searchPaths(`q=${encodeURIComponent('""" ---')}`)).toEqual([])
  })

  test('searches non-English documents with the simple configuration alongside English documents (D-08)', async () => {
    const french = await getSearch(
      `q=${encodeURIComponent('paiements')}&collection=applications/checkout`,
    )
    expect(french.status).toBe(200)
    const body = french.body as SearchResponse
    expect(body.results.map((r) => r.document.id)).toEqual([docFrenchId])
    expect(body.results[0]?.snippets[0]?.text).toContain('<mark>paiements</mark>')
    expect(body.results[0]?.snippets[0]?.heading_path).toBe('Étapes')

    // Mixed query matching both an English doc and the French doc in one request.
    const mixed = await searchPaths(
      `q=${encodeURIComponent('paiements or quasar')}&collection=applications/checkout`,
    )
    expect(mixed.sort()).toEqual([
      'applications/checkout/guide/paiements-fr.md',
      'applications/checkout/guide/quasar.md',
    ])
  })

  test('ranks title above summary/heading above body, and breaks title ties cleanly (D-08)', async () => {
    // `reconciliation` is in docReconcileId's title (A=1.0) and docBodyOnlyId's body (C=0.2).
    const { status, body } = await getSearch('q=reconciliation&collection=applications/checkout')
    expect(status).toBe(200)
    const res = body as SearchResponse
    expect(res.results.map((r) => r.document.id)).toEqual([docReconcileId, docBodyOnlyId])
    expect(res.results[0]?.score).toBeGreaterThan(res.results[1]?.score ?? 0)

    // Title-only match on multi-chunk doc: deterministic chunk 1, single header snippet (not 3 duplicates).
    const quasar = (await getSearch('q=quasar')).body as SearchResponse
    expect(quasar.results.map((r) => r.document.id)).toEqual([docTitleOnlyMultiId])
    expect(quasar.results[0]?.snippets).toEqual([
      {
        heading_path: '',
        text: '<mark>Quasar</mark> deployment handbook',
        source: 'header',
        section_ord: null,
        chunk_ord: 1,
      },
    ])

    // Multi-section doc where `outbox` is in title AND 4 of 5 chunks: chunk with 2 body hits wins over chunk 1 (no body hit), and at most 3 snippets return.
    const outbox = (await getSearch('q=outbox&collection=applications/checkout'))
      .body as SearchResponse
    const multi = outbox.results.find((r) => r.document.id === docMultiSectionId)
    expect(multi).toBeDefined()
    expect(multi?.snippets.length).toBe(3)
    // Chunk 1 (`Context`) has no `outbox` in its text; chunk 2 (`Context › Relay loop`) has `outbox` twice so it beats chunk 1!
    expect(multi?.snippets[0]?.heading_path).toBe('Context › Relay loop')
    expect(multi?.snippets[0]?.text).toContain('<mark>outbox</mark>')
    expect(multi?.snippets.every((s) => s.source === 'document')).toBe(true)
  })

  test('highlights body, heading, summary, title, cross-field, PDF header, and escapes HTML safely (FR-S1)', async () => {
    // Heading-only match: `non-goals` is in heading path, not in body text.
    const headingHit = (await getSearch('q=non-goals&collection=applications/checkout'))
      .body as SearchResponse
    expect(headingHit.results.map((r) => r.document.id)).toEqual([docReconcileId])
    expect(headingHit.results[0]?.snippets[0]).toMatchObject({
      heading_path: 'Goals › Non-goals',
      source: 'document',
    })
    expect(headingHit.results[0]?.snippets[0]?.text).toContain('<mark>')

    // Cross-field query: `reconciliation` is only in title, `fraud` is only in chunk 2 body.
    const crossField = (
      await getSearch(
        `q=${encodeURIComponent('reconciliation fraud')}&collection=applications/checkout`,
      )
    ).body as SearchResponse
    expect(crossField.results.map((r) => r.document.id)).toEqual([docReconcileId])
    expect(crossField.results[0]?.snippets[0]).toMatchObject({
      heading_path: 'Goals › Non-goals',
      source: 'document',
      chunk_ord: 2,
    })
    expect(crossField.results[0]?.snippets[0]?.text).toContain('<mark>fraud</mark>')

    // PDF document indexed by title and summary (`source: 'header'`).
    const pdfHit = (await getSearch('q=cryptographic')).body as SearchResponse
    expect(pdfHit.results.map((r) => r.document.id)).toEqual([docPdfId])
    expect(pdfHit.results[0]?.snippets).toEqual([
      {
        heading_path: '',
        text: 'Verify <mark>cryptographic</mark> checksums for quarterly compliance.',
        source: 'header',
        section_ord: null,
        chunk_ord: 1,
      },
    ])

    // HTML-like text inside a code block: no unescaped `<script>` or forged `<mark>`, literal `<`, `>`, `&` escaped.
    const safe = (await getSearch('q=sanitization')).body as SearchResponse
    const htmlDoc = safe.results.find((r) => r.document.id === docHtmlCodeId)
    expect(htmlDoc).toBeDefined()
    const snippetText = htmlDoc?.snippets[0]?.text ?? ''
    expect(snippetText).toContain('<mark>sanitization</mark>')
    expect(snippetText).not.toContain('<script>')
    expect(snippetText).not.toContain('<mark>forged</mark>')
    expect(snippetText).toContain('&lt;')
    expect(snippetText).toContain('&amp;')
    expect(snippetText).toContain('&gt;')
  })

  test('applies every listing filter and lifecycle rules, and never returns deleted documents (FR-S4)', async () => {
    // Deleted document is NEVER returned, even to a human or a caller with docs:delete.
    expect(await searchPaths('q=zephyr&lifecycle=all')).toEqual([])
    const asDeleter = await getSearch('q=zephyr&lifecycle=all', {
      Authorization: `Bearer ${deleteToken}`,
    })
    expect(asDeleter.status).toBe(200)
    expect((asDeleter.body as SearchResponse).results).toEqual([])
    // Deleted flags from listing are refused with 400.
    expect((await getSearch('q=zephyr&include_deleted=true')).status).toBe(400)
    expect((await getSearch('q=zephyr&only_deleted=true')).status).toBe(400)

    // Default lifecycle=active excludes deprecated, superseded, rejected.
    const activeAll = await searchPaths('q=reconciliation')
    expect(activeAll).toContain('applications/checkout/prd/reconciliation.md')
    expect(activeAll).toContain('applications/checkout/runbooks/suspense.md')
    expect(activeAll).toContain('applications/ledger/runbooks/posting.md')
    expect(activeAll).toContain('applications/checkout-v2/prd/next.md')
    expect(activeAll).not.toContain('applications/checkout/runbooks/legacy-reconciliation.md')
    expect(activeAll).not.toContain('applications/checkout/prd/v1-reconciliation.md')
    expect(activeAll).not.toContain('applications/checkout/adr/rejected-reconciliation.md')

    // lifecycle=all includes deprecated, superseded, rejected.
    const allStatuses = await searchPaths('q=reconciliation&lifecycle=all')
    expect(allStatuses).toContain('applications/checkout/runbooks/legacy-reconciliation.md')
    expect(allStatuses).toContain('applications/checkout/prd/v1-reconciliation.md')
    expect(allStatuses).toContain('applications/checkout/adr/rejected-reconciliation.md')

    // Explicit status overrides default active lifecycle.
    expect(await searchPaths('q=reconciliation&status=deprecated')).toEqual([
      'applications/checkout/runbooks/legacy-reconciliation.md',
    ])
    expect(
      (await searchPaths('q=reconciliation&status=deprecated&status=superseded')).sort(),
    ).toEqual([
      'applications/checkout/prd/v1-reconciliation.md',
      'applications/checkout/runbooks/legacy-reconciliation.md',
    ])

    // Disjoint lifecycle=active + status=deprecated returns 0 results and count=0.
    const disjoint = await getSearch(
      'q=reconciliation&lifecycle=active&status=deprecated&count=true',
    )
    expect(disjoint.status).toBe(200)
    expect(disjoint.body).toMatchObject({ results: [], next_cursor: null, count: 0 })

    // Path prefix respects segment boundary (`applications/checkout` excludes `applications/checkout-v2`).
    const underCheckout = await searchPaths('q=reconciliation&path=applications/checkout')
    expect(underCheckout).not.toContain('applications/checkout-v2/prd/next.md')
    expect(await searchPaths('q=reconciliation&path=applications/checkout/prd')).toEqual([
      'applications/checkout/prd/reconciliation.md',
    ])

    // Collection (single, repeated, unknown).
    expect(await searchPaths('q=reconciliation&collection=applications/ledger')).toEqual([
      'applications/ledger/runbooks/posting.md',
    ])
    expect(await searchPaths('q=reconciliation&collection=applications/nowhere')).toEqual([])

    // Type, stage, owner, tag, label (AND), classification, milestone, updated range.
    expect(await searchPaths('q=reconciliation&collection=applications/checkout&type=prd')).toEqual(
      ['applications/checkout/prd/reconciliation.md'],
    )
    expect(
      await searchPaths('q=reconciliation&collection=applications/checkout&stage=implemented'),
    ).toEqual(['applications/checkout/runbooks/suspense.md'])
    expect(await searchPaths('q=reconciliation&owner=ledger-team')).toEqual([
      'applications/ledger/runbooks/posting.md',
    ])
    expect(await searchPaths('q=reconciliation&tag=suspense')).toEqual([
      'applications/checkout/runbooks/suspense.md',
    ])
    expect(await searchPaths('q=reconciliation&label=team=payments&label=tier=1')).toEqual([
      'applications/checkout/prd/reconciliation.md',
    ])
    expect(await searchPaths('q=reconciliation&label=team=payments&label=tier=999')).toEqual([])
    expect(await searchPaths('q=reconciliation&classification=confidential')).toEqual([
      'applications/checkout/prd/reconciliation.md',
    ])
    expect(await searchPaths('q=reconciliation&milestone=v2.2')).toEqual([
      'applications/checkout/runbooks/suspense.md',
    ])
    expect(
      await searchPaths('q=reconciliation&updated_after=2026-11-21&updated_before=2026-11-23'),
    ).toEqual(['applications/checkout/runbooks/suspense.md'])
  })

  test('never returns stale revisions when pending or failed, and updates on move and restore (FR-I4)', async () => {
    const path = 'applications/checkout/runbooks/lifecycle-search.md'
    const created = await documents.create(
      {
        path,
        content: encode(
          markdownDoc({
            title: 'Cobalt flux runbook',
            summary: 'First revision carrying cobaltalpha.',
            body: '# v1\n\nInitial version with cobaltalpha token.',
          }),
        ),
      },
      alice,
      nextRequest(),
    )
    const id = created.document.id

    // Before indexing: pending, not searchable.
    expect(await searchPaths('q=cobaltalpha')).toEqual([])

    // After indexing: searchable.
    await drainQueue()
    expect(await searchPaths('q=cobaltalpha')).toEqual([path])

    // Replace with revision 2 (before worker runs: pending, chunks still belong to rev 1).
    await documents.replace(
      id,
      {
        content: encode(
          markdownDoc({
            title: 'Cobalt flux runbook',
            summary: 'Second revision carrying cobaltbeta.',
            body: '# v2\n\nReplaced version with cobaltbeta token.',
          }),
        ),
      },
      alice,
      nextRequest(),
    )
    // Neither stale rev 1 text nor unindexed rev 2 text is returned!
    expect(await searchPaths('q=cobaltalpha')).toEqual([])
    expect(await searchPaths('q=cobaltbeta')).toEqual([])

    // Simulate a dead indexing job for rev 2 (`index_status = 'failed'`, `indexed_revision = 1`, rev 1 chunks still in table).
    await database.db
      .update(documentsTable)
      .set({ indexStatus: 'failed' })
      .where(eq(documentsTable.id, id))
    await database.db
      .update(jobsTable)
      .set({ status: 'dead', attempts: 5, lastError: 'simulated failure', finishedAt: new Date() })
      .where(sql`${jobsTable.payload}->>'document_id' = ${id} and ${jobsTable.status} = 'pending'`)
    expect(await searchPaths('q=cobaltalpha')).toEqual([])
    expect(await searchPaths('q=cobaltbeta')).toEqual([])

    // Retry the dead job via HTTP and drain the worker: rev 2 becomes searchable and rev 1 stays gone.
    const deadList = await app.request(`/v1/jobs?status=dead&document_id=${id}`, {
      headers: asAlice,
    })
    const deadJobId = ((await deadList.json()) as { jobs: { id: string }[] }).jobs[0]?.id
    expect(deadJobId).toBeDefined()
    const retried = await app.request(`/v1/jobs/${deadJobId}/retry`, {
      method: 'POST',
      headers: asAlice,
    })
    expect(retried.status).toBe(200)
    await drainQueue()
    expect(await searchPaths('q=cobaltalpha')).toEqual([])
    expect(await searchPaths('q=cobaltbeta')).toEqual([path])

    // Move inside the same collection: remains searchable at its new path with the old path in aliases.
    const movedPath = 'applications/checkout/runbooks/lifecycle-search-moved.md'
    await documents.patch(id, { path: movedPath }, alice, nextRequest())
    const movedSearch = (await getSearch('q=cobaltbeta')).body as SearchResponse
    expect(movedSearch.results.map((r) => r.document.path)).toEqual([movedPath])
    expect(movedSearch.results[0]?.document.aliases).toEqual([path])
    await drainQueue()

    // Soft-delete removes it immediately; restore + re-index brings it back.
    await documents.delete(id, alice, nextRequest())
    expect(await searchPaths('q=cobaltbeta')).toEqual([])
    await documents.restore(id, {}, alice, nextRequest())
    await drainQueue()
    expect(await searchPaths('q=cobaltbeta')).toEqual([movedPath])

    // Clean up so later pagination counts stay predictable.
    await documents.delete(id, alice, nextRequest())
  })

  test('paginates cleanly across tied scores and timestamps, and refuses tampered cursors', async () => {
    // Create three docs with identical title/body/updated_at to force exact score + timestamp ties broken by id.
    const tiedTime = '2026-11-29T10:00:00.000Z'
    const tiedIds: string[] = []
    for (let i = 1; i <= 3; i++) {
      const created = await documents.create(
        {
          path: `applications/checkout/runbooks/tie-${i}.md`,
          content: encode(
            markdownDoc({
              title: 'Tied obsidian entry',
              summary: 'Identical obsidian summary.',
              body: '# Section\n\nIdentical obsidian body.',
            }),
          ),
        },
        alice,
        nextRequest(),
      )
      tiedIds.push(created.document.id)
      await database.db
        .update(documentsTable)
        .set({ updatedAt: new Date(tiedTime) })
        .where(eq(documentsTable.id, created.document.id))
    }
    await drainQueue()

    // Full unpaginated order of all active + inactive `reconciliation` docs (7 docs with varying scores).
    const full = (await getSearch('q=reconciliation&lifecycle=all&count=true&limit=50'))
      .body as SearchResponse
    expect(full.count).toBe(full.results.length)
    expect(full.results.length).toBeGreaterThanOrEqual(7)

    for (const limit of [1, 2, 3]) {
      const walked: string[] = []
      let cursor: string | null = null
      let guard = 0
      do {
        const qs = `q=reconciliation&lifecycle=all&count=true&limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`
        const { status, body } = await getSearch(qs)
        expect(status).toBe(200)
        const page = body as SearchResponse
        expect(page.count).toBe(full.count)
        walked.push(...page.results.map((r) => r.document.id))
        cursor = page.next_cursor
        guard++
        expect(guard).toBeLessThan(20)
      } while (cursor !== null)
      expect(walked).toEqual(full.results.map((r) => r.document.id))
    }

    // Walk tied obsidian docs one at a time: id descending breaks exact score + updated_at ties.
    const tiedWalk: string[] = []
    let cursor: string | null = null
    do {
      const qs = `q=obsidian&limit=1${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`
      const page = (await getSearch(qs)).body as SearchResponse
      tiedWalk.push(...page.results.map((r) => r.document.id))
      cursor = page.next_cursor
    } while (cursor !== null)
    expect(tiedWalk).toEqual([...tiedIds].sort().reverse())

    // Tampered cursors are always 400 and never 500.
    const firstTiedId = tiedIds[0] ?? ''
    const badCursors = [
      'not-a-cursor',
      searchCursorAfter(await searchBindingOf('keyword', 'other-query'), {
        score: 1,
        updatedAt: tiedTime,
        id: firstTiedId,
      }),
      cursorOf({
        mode: 'keyword',
        q: 'obsidian',
        score: -1,
        updated_at: tiedTime,
        id: firstTiedId,
      }),
      cursorOf({
        mode: 'keyword',
        q: 'obsidian',
        score: 1,
        updated_at: '0000-01-01T00:00:00.000Z',
        id: firstTiedId,
      }),
      cursorOf({
        mode: 'keyword',
        q: 'obsidian',
        score: 1,
        updated_at: '2026-11-29T10:00:00+25:00',
        id: firstTiedId,
      }),
      cursorOf({
        mode: 'keyword',
        q: 'obsidian',
        score: 1,
        updated_at: tiedTime,
        id: 'not-a-uuid',
      }),
    ]
    for (const bad of badCursors) {
      const refused = await getSearch(`q=obsidian&cursor=${encodeURIComponent(bad)}`)
      expect(refused.status).toBe(400)
      expect((refused.body as ProblemBody).errors).toEqual([
        { path: 'query.cursor', message: NOT_A_SEARCH_CURSOR },
      ])
    }

    for (const id of tiedIds) await documents.delete(id, alice, nextRequest())
  })

  test('uses the GIN index document_chunks_search_idx on both english and simple branches', async () => {
    const plan = await database.db.transaction(async (tx) => {
      // On a tiny table the planner prefers a nested loop through documents_pkey; disabling seqscan and nestloop confirms both branches of our exact statement are GIN-indexable.
      await tx.execute(sql`set local enable_seqscan = off`)
      await tx.execute(sql`set local enable_nestloop = off`)
      const terms = await readQueryTerms(tx, 'reconciliation')
      const stmt = searchDocumentsStatement({
        terms,
        where: { filter: { deleted: 'exclude' }, collectionIds: undefined },
        position: undefined,
        limit: 21,
      })
      const explained = await tx.execute(sql`explain (format json) ${stmt}`)
      return (explained.rows[0] as { 'QUERY PLAN': { Plan: unknown }[] })['QUERY PLAN']?.[0]?.Plan
    })
    const ginNodes = planNodes(plan).filter(
      (node) =>
        node['Node Type'] === 'Bitmap Index Scan' &&
        node['Index Name'] === 'document_chunks_search_idx',
    )
    // Both the english branch and the simple branch scan the GIN index directly.
    expect(ginNodes.length).toBe(2)
  })

  test('handles adversarial web-search queries without any 500 error', async () => {
    const queries = [
      '"',
      '""',
      '"""',
      '-',
      '---',
      'or',
      'or or or',
      '-or',
      '"unclosed phrase',
      'a "b c" or -d',
      "it's don't won't",
      '100% _ % \\ * ? + [a-z] (foo)',
      'SELECT * FROM documents; DROP TABLE documents; --',
      '🚀🔥 payment-v2 /applications/checkout/prd/x.md?a=1#b',
      'a'.repeat(500),
      'word '.repeat(99),
      '日本語 テスト reconciliation',
      '!@#$%^&*()_+-=[]{}|;:\'",.<>/?`~',
    ]
    for (const q of queries) {
      const { status } = await getSearch(`q=${encodeURIComponent(q)}`)
      expect(status, q).toBe(200)
    }
  })

  // ---- The review of R1.10: each fault it found, with the test that holds the fix ----

  test('an exclusion is asked of the document and not of the chunk (the review of R1.10)', async () => {
    // The document of `reconciliation.md` holds `fraud` in its second chunk and `reconciliation` in its first. Asked of each chunk alone, `reconciliation -fraud` matched its first chunk, and the document came back although it says `fraud`.
    const idsFor = async (queryString: string): Promise<string[]> => {
      const { status, body } = await getSearch(`${queryString}&lifecycle=all&limit=100`)
      expect(status, queryString).toBe(200)
      return (body as SearchResponse).results.map((r) => r.document.id)
    }
    // On its own the term finds the document.
    expect(await idsFor('q=reconciliation')).toContain(docReconcileId)
    // With the exclusion the document is left out, and the documents that say `reconciliation` without `fraud` are kept: what the term alone finds, less what `fraud` finds.
    const excluded = await idsFor(`q=${encodeURIComponent('reconciliation -fraud')}`)
    const withFraud = new Set(await idsFor('q=fraud'))
    const termAlone = new Set(await idsFor('q=reconciliation'))
    expect(excluded.sort()).toEqual([...termAlone].filter((id) => !withFraud.has(id)).sort())
    expect(excluded).not.toContain(docReconcileId)
    expect(withFraud.has(docReconcileId)).toBe(true)
    // A phrase that is excluded is asked of the document too, at the distance the store prints: `of` is a stopword, dropped with its place kept, so the phrase is `detect <2> fraud`. Read as adjacent words it would never have matched, and the document would not have been excluded (found in the review).
    expect(
      await idsFor(`q=${encodeURIComponent('reconciliation -"detection of fraud"')}`),
    ).not.toContain(docReconcileId)
    // The same distance finds the phrase when it is searched for.
    expect(await idsFor(`q=${encodeURIComponent('"detection of fraud"')}`)).toEqual([
      docReconcileId,
    ])
    // The exclusion of a term the document does not hold excludes nothing.
    expect(await idsFor('q=reconciliation -zebra')).toContain(docReconcileId)
    // Counted the same way as the page.
    const counted = await getSearch(
      `q=${encodeURIComponent('reconciliation -fraud')}&lifecycle=all&count=true&limit=100`,
    )
    expect((counted.body as SearchResponse).count).toBe(excluded.length)
  })

  test('a query of exclusions alone matches the documents without the term, at the score 0 (the review of R1.10)', async () => {
    // Before the fix the highlighting of such a query was a 500.
    const page = await getSearch(
      `q=${encodeURIComponent('-reconciliation')}&collection=applications/checkout&lifecycle=all&count=true&limit=50`,
    )
    expect(page.status).toBe(200)
    const body = page.body as SearchResponse
    const without = body.results.filter((r) => r.document.id !== docReconcileId)
    expect(without.length).toBeGreaterThan(0)
    for (const hit of without) expect(hit.score).toBe(0)
    // Every result carries at least one excerpt, unhighlighted, and no marker of the shield is left in it.
    for (const hit of body.results) {
      expect(hit.snippets.length).toBeGreaterThan(0)
      expect(hit.snippets.some((snippet) => snippet.text.includes('<mark>'))).toBe(false)
      expect(hit.snippets.some((snippet) => snippet.text.includes('\u0001'))).toBe(false)
    }
    // Every document that says `reconciliation` is left out.
    const saying = (
      await getSearch('q=reconciliation&collection=applications/checkout&lifecycle=all&limit=50')
    ).body as SearchResponse
    const said = new Set(saying.results.map((r) => r.document.id))
    for (const hit of body.results) expect(said.has(hit.document.id)).toBe(false)
  })

  test('a snippet keeps the angle brackets of code, as the file writes them (the review of R1.10)', async () => {
    // Code is stored as it is written, so `<...>` in it reaches the highlighting. The parser of PostgreSQL read each as a tag and dropped it: `Bearer <token>` came back as `Bearer`, and a whole `<script>` block as the words inside it.
    const snippetsOf = async (path: string, body: string, summary: string, query: string) => {
      const id = await createForReview(path, markdownDoc({ title: 'Brackets', summary, body }))
      const { status, body: answer } = await getSearch(`q=${encodeURIComponent(query)}`)
      expect(status).toBe(200)
      const result = (answer as SearchResponse).results.find((r) => r.document.id === id)
      expect(result).toBeDefined()
      return result?.snippets.map((snippet) => snippet.text) ?? []
    }
    // Inline code in a paragraph: the brackets kept, and HTML-escaped.
    const inline = await snippetsOf(
      'applications/checkout/guide/brackets-inline.md',
      '# Use\n\nSend the `Bearer <token>` header and expect a `Promise<Document>` during verification.',
      'Headers and generics during verification.',
      'verification',
    )
    expect(inline[0]).toContain('Bearer &lt;token&gt;')
    expect(inline[0]).toContain('Promise&lt;Document&gt;')
    // A code block: nothing dropped, the forged tags escaped and not taken for the marks of the service, and a comparison kept as it is.
    const block = await snippetsOf(
      'applications/checkout/guide/brackets-block.md',
      '# Example\n\n```html\n<script>alert(1)</script> <mark>forged</mark> when a < b & c > d during verification.\n```',
      'A code block during verification.',
      'verification',
    )
    // The excerpt of 30 words may begin at the first word of the block, so the opening bracket of `<script>` is not always inside it; every bracket it does show is kept.
    expect(block[0]).toMatch(/(?:^| )&lt;script&gt;|script&gt;/)
    expect(block[0]).toContain('alert(1)&lt;/script&gt;')
    expect(block[0]).toContain('&lt;mark&gt;forged&lt;/mark&gt;')
    expect(block[0]).toContain('a &lt; b &amp; c &gt; d')
    expect(block.join(' ')).not.toContain('<mark>forged</mark>')
    // No marker of the shield reaches the client.
    for (const text of [...inline, ...block]) expect(text).not.toContain('\u0001')
  })

  test('a query of more terms than the store is asked to rank is a 400 about q, and one at the bound is served (the review of R1.10)', async () => {
    // `ts_rank_cd` takes a time that grows with the square of the width of the tsquery: 2.2 s for 243 terms against one document.
    const words = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(' ')
    const at = await getSearch(`q=${encodeURIComponent(words(MAX_QUERY_TERMS, 'term'))}`)
    expect(at.status).toBe(200)
    const over = await getSearch(`q=${encodeURIComponent(words(MAX_QUERY_TERMS + 1, 'term'))}`)
    expect(over.status).toBe(400)
    expect((over.body as ProblemBody).errors).toEqual([
      { path: 'query.q', message: TOO_MANY_QUERY_TERMS },
    ])
    // A phrase counts by its words.
    const phrases = (count: number) =>
      Array.from({ length: count }, (_, i) => `"left${i} right${i}"`).join(' ')
    expect((await getSearch(`q=${encodeURIComponent(phrases(MAX_QUERY_TERMS / 2))}`)).status).toBe(
      200,
    )
    expect(
      (await getSearch(`q=${encodeURIComponent(phrases(MAX_QUERY_TERMS / 2 + 1))}`)).status,
    ).toBe(400)
    // A term that repeats is asked for once, so a hundred of one word are one term.
    expect((await getSearch(`q=${encodeURIComponent('word '.repeat(100).trim())}`)).status).toBe(
      200,
    )
    // An excluded term counts as a term.
    expect(
      (await getSearch(`q=${encodeURIComponent(`${words(MAX_QUERY_TERMS, 'term')} -excluded`)}`))
        .status,
    ).toBe(400)
  })

  test('the cursor of a page is bound to a digest of the query, so a long query paginates (the review of R1.10)', async () => {
    // A query of 500 characters that JSON writes with six per control character made a cursor of 4,139, over the 4,096 the route reads: the page after it was refused, for the cursor the service itself gave.
    const first = await createForReview(
      'applications/checkout/guide/long-a.md',
      markdownDoc({
        title: 'Long query A',
        summary: 'Holds the marker.',
        body: '# A\n\nThe marker quokkareset appears here.',
      }),
    )
    const second = await createForReview(
      'applications/checkout/guide/long-b.md',
      markdownDoc({
        title: 'Long query B',
        summary: 'Holds the marker.',
        body: '# B\n\nThe marker quokkareset appears here too.',
      }),
    )
    const query = `${'\u0001'.repeat(MAX_QUERY_LENGTH - ' quokkareset'.length)} quokkareset`
    expect(query).toHaveLength(MAX_QUERY_LENGTH)
    const page1 = await app.request(
      `/v1/search?q=${encodeURIComponent(query)}&limit=1&count=true`,
      { headers: asAlice },
    )
    expect(page1.status).toBe(200)
    const body1 = (await page1.json()) as SearchResponse
    expect(body1.count).toBe(2)
    expect(body1.next_cursor?.length ?? 0).toBeLessThan(MAX_CURSOR_LENGTH)
    // The cursor names neither the query nor its characters.
    expect(body1.next_cursor).not.toContain('quokkareset')
    const page2 = await app.request(
      `/v1/search?q=${encodeURIComponent(query)}&limit=1&cursor=${encodeURIComponent(body1.next_cursor ?? '')}`,
      { headers: asAlice },
    )
    expect(page2.status).toBe(200)
    const body2 = (await page2.json()) as SearchResponse
    expect(new Set([body1.results[0]?.document.id, body2.results[0]?.document.id])).toEqual(
      new Set([first, second]),
    )
    expect(body2.next_cursor).toBeNull()
    // The same cursor with another query is refused.
    const other = await app.request(
      `/v1/search?q=${encodeURIComponent(`${'\u0001'.repeat(MAX_QUERY_LENGTH - ' quokkareset'.length)} quokkareser`)}&limit=1&cursor=${encodeURIComponent(body1.next_cursor ?? '')}`,
      { headers: asAlice },
    )
    expect(other.status).toBe(400)
  })

  test('the answer of a search is revalidated before a cache reuses it, as a document is (the review of R1.10)', async () => {
    const response = await app.request('/v1/search?q=reconciliation', { headers: asAlice })
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
  })

  test('the exclusion keeps the index: the plan reads the GIN index for the term and for the excluded one', async () => {
    const plan = await database.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      await tx.execute(sql`set local enable_nestloop = off`)
      const terms = await readQueryTerms(tx, 'reconciliation -fraud')
      const explained = await tx.execute(
        sql`explain (format json) ${searchDocumentsStatement({
          terms,
          where: { filter: { deleted: 'exclude' }, collectionIds: undefined },
          position: undefined,
          limit: 21,
        })}`,
      )
      return (explained.rows[0] as { 'QUERY PLAN': { Plan: unknown }[] })['QUERY PLAN']?.[0]?.Plan
    })
    // Two branches, each reading the index once for the term and once for the excluded one.
    const scans = planNodes(plan).filter(
      (node) =>
        node['Node Type'] === 'Bitmap Index Scan' &&
        node['Index Name'] === 'document_chunks_search_idx',
    )
    expect(scans).toHaveLength(4)
  })

  // ---- The second review of R1.10: each fault it found, with the test that holds the fix ----

  test('a query the store prints with a phrase in parentheses behind two negations is searched, and is no 500 (the second review of R1.10)', async () => {
    // `--"a b"` is printed `!!( 'a' <-> 'b' )`: the two negations cancel. The reader took the parentheses for a negated phrase alone, threw, and the route was a 500. A hyphenated word such as `quokka-reset` is a phrase of three lexemes, which the store sets in parentheses for the same reason.
    const hyphenated = await createForReview(
      'applications/checkout/guide/double-negation.md',
      markdownDoc({
        title: 'Double negation',
        summary: 'Holds the marker.',
        body: '# Use\n\nThe marker quokka-reset appears here.',
      }),
    )
    const found = await getSearch(`q=${encodeURIComponent('--quokka-reset')}`)
    expect(found.status).toBe(200)
    expect((found.body as SearchResponse).results.map((r) => r.document.id)).toEqual([hyphenated])
    // A phrase behind two negations: the phrase is asked for. Under `simple` alone the store keeps the parentheses, since no word of it is a stopword.
    const phrase = await createForReview(
      'applications/checkout/guide/double-negation-phrase.md',
      markdownDoc({
        title: 'Double negation, a phrase',
        language: 'fr',
        summary: 'Holds the marker.',
        body: '# Use\n\nThe zanzibar xylophone pair appears here.',
      }),
    )
    for (const q of [
      '--"zanzibar xylophone"',
      '- - "zanzibar xylophone"',
      '----"zanzibar xylophone"',
    ]) {
      const page = await getSearch(`q=${encodeURIComponent(q)}`)
      expect(page.status, q).toBe(200)
      expect(
        (page.body as SearchResponse).results.map((r) => r.document.id),
        q,
      ).toEqual([phrase])
    }
    // An odd number of negations still excludes the phrase: a clause of exclusions alone matches every document without it.
    const odd = await getSearch(`q=${encodeURIComponent('---"zanzibar xylophone"')}`)
    expect(odd.status).toBe(200)
    const oddIds = (odd.body as SearchResponse).results.map((r) => r.document.id)
    expect(oddIds.length).toBeGreaterThan(0)
    expect(oddIds).not.toContain(phrase)
  })

  test('an exclusion belongs to its or-clause, as PostgreSQL reads the query (the second review of R1.10)', async () => {
    // Before the fix every exclusion of the query was asked of every clause, so `wombatalpha -phantom OR wombatbeta` was read as `wombatalpha OR wombatbeta, and not phantom`: the beta document was left out although its clause forbids nothing.
    // Three documents in a collection of their own, so that a clause of exclusions alone, which matches everything without the word, has an exact answer.
    await collections.create(
      {
        kind: 'application',
        slug: 'or-negation',
        name: 'Or negation',
        owners: ['payments-platform'],
      },
      alice,
      nextRequest(),
    )
    const inCollection = 'collection=applications/or-negation&lifecycle=all&limit=100'
    const make = (name: string, body: string) =>
      createForReview(
        `applications/or-negation/${name}.md`,
        markdownDoc({
          title: `Or negation ${name}`,
          collection: 'applications/or-negation',
          summary: 'Holds the marker.',
          body,
        }),
      )
    // The alpha document says the word the alpha clause forbids, the beta document the word of the beta clause, and the clean one neither.
    const alpha = await make('alpha', '# A\n\nwombatalpha says phantom here.')
    const beta = await make('beta', '# B\n\nwombatbeta says dragon here.')
    const clean = await make(
      'clean',
      '# C\n\nwombatalpha and wombatbeta, both said here and nothing else.',
    )
    // The document that tells the two readings apart: it says wombatbeta, and phantom, which only the alpha clause forbids. Read clause by clause it is in through the beta clause; read as `alpha OR beta, and not phantom`, it was out before the fix.
    const cross = await make('cross', '# D\n\nwombatbeta says phantom here.')
    const idsFor = async (q: string): Promise<string[]> => {
      const { status, body } = await getSearch(`q=${encodeURIComponent(q)}&${inCollection}`)
      expect(status, q).toBe(200)
      return (body as SearchResponse).results.map((r) => r.document.id).sort()
    }
    const sorted = (...ids: string[]) => ids.sort()

    // The exclusion forbids phantom of the clause that asks for alpha only. The cross document says phantom and is in through the beta clause, which forbids nothing: before the fix it was left out, since the exclusion was asked of every clause at once.
    expect(await idsFor('wombatalpha -phantom OR wombatbeta')).toEqual(sorted(beta, clean, cross))
    // One clause: the exclusion is the clause's own, as it was before the fix too.
    expect(await idsFor('wombatalpha -phantom')).toEqual([clean])
    // Each clause with an exclusion of its own: alpha without phantom, or beta without dragon. The cross document is in through the second, although the first forbids a word it says.
    expect(await idsFor('wombatalpha -phantom OR wombatbeta -dragon')).toEqual(sorted(clean, cross))
    // PostgreSQL reads `a or -b` as `a OR (NOT b)`, each clause on its own: the alpha document says phantom but is in through its first clause.
    expect(await idsFor('wombatalpha OR -phantom')).toEqual(sorted(alpha, beta, clean))
    expect(await idsFor('wombatalpha OR -dragon')).toEqual(sorted(alpha, clean, cross))
    // Clauses of exclusions alone, which read the same before the fix: without phantom, or without dragon, is every document that lacks at least one of them.
    expect(await idsFor('-phantom OR -dragon')).toEqual(sorted(alpha, beta, clean, cross))
    expect(await idsFor('-phantom')).toEqual(sorted(beta, clean))
    // Counted as the page is.
    const counted = await getSearch(
      `q=${encodeURIComponent('wombatalpha -phantom OR wombatbeta')}&${inCollection}&count=true`,
    )
    expect((counted.body as SearchResponse).count).toBe(3)
  })

  test('a query of many or-clauses is answered within the time of the store, and one past the bound of what is ranked is a 400 (the second review of R1.10)', async () => {
    // Clauses of two words drawn from one alphabet: the words repeat, so the query has few terms over all and many to rank. 66 such clauses of 12 words were under the bound of 40 terms, and given to `ts_headline` as 66 branches they were the death of the backend for its memory on a chunk of 400 tokens, every connection with it.
    const letters = ['p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z']
    const pairs: string[] = []
    for (let i = 0; i < letters.length; i++) {
      for (let j = i + 1; j < letters.length; j++) pairs.push(`${letters[i]} ${letters[j]}`)
    }
    // 55 clauses of two words. Under `simple` they are 11 terms over all and 110 to rank; under `english` the stopwords `s` and `t` drop out of the query, leaving 9 terms and 54 clauses. The service bounds the wider of the two readings, as it ranks.
    const many = pairs.join(' OR ')
    expect(many.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
    const terms = await database.db.transaction((tx) => readQueryTerms(tx, many))
    expect(countLexemes(terms.simple)).toBe(11)
    expect(countRankedLexemes(terms.simple)).toBe(110)
    expect(countLexemes(terms.english)).toBe(9)
    expect(countRankedLexemes(terms.english)).toBe(81)
    const over = await getSearch(`q=${encodeURIComponent(many)}`)
    expect(over.status).toBe(400)
    expect((over.body as ProblemBody).errors).toEqual([
      { path: 'query.q', message: TOO_MANY_RANKED_QUERY_TERMS },
    ])

    // Within the bound: 30 clauses, 60 to rank. A document with the words is found, its snippet marks them, and the answer comes in the time of a page.
    const atBound = pairs.slice(0, 30).join(' OR ')
    const id = await createForReview(
      'applications/checkout/guide/many-clauses.md',
      markdownDoc({
        title: 'Many clauses',
        summary: 'Holds the marker.',
        body: '# Use\n\np q r s t u v w x y z, all the letters of the alphabet, with a markerclove.',
      }),
    )
    const started = performance.now()
    const page = await getSearch(`q=${encodeURIComponent(atBound)}`)
    expect(page.status).toBe(200)
    const elapsed = performance.now() - started
    const body = page.body as SearchResponse
    expect(body.results.map((r) => r.document.id)).toEqual([id])
    expect(body.results[0]?.snippets[0]?.text).toContain('<mark>p</mark>')
    // Before the fix the highlighting alone took 5 s for 20 clauses, and longer than the store lived for more.
    expect(elapsed).toBeLessThan(2_000)

    // A clause that repeats is ranked once: as many clauses of one word as the bound of length holds are one to rank, and served.
    const copies = Math.floor((MAX_QUERY_LENGTH + 4) / 'markerclove OR '.length)
    const repeated = Array.from({ length: copies }, () => 'markerclove').join(' OR ')
    expect(repeated.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
    expect(copies).toBeGreaterThan(30)
    const repeatedTerms = await database.db.transaction((tx) => readQueryTerms(tx, repeated))
    expect(countRankedLexemes(repeatedTerms.english)).toBe(1)
    const again = await getSearch(`q=${encodeURIComponent(repeated)}`)
    expect(again.status).toBe(200)
    expect((again.body as SearchResponse).results.map((r) => r.document.id)).toEqual([id])
  })

  // ---- The third review of R1.10: each fault it found, with the test that holds the fix ----

  test('an excluded or-clause never scores, outranks or highlights a document that matched only through another clause (the third review of R1.10)', async () => {
    await collections.create(
      {
        kind: 'application',
        slug: 'excluded-score',
        name: 'Excluded score',
        owners: ['payments-platform'],
      },
      alice,
      nextRequest(),
    )
    const inCollection = 'collection=applications/excluded-score&lifecycle=all&limit=100'
    const make = (name: string, body: string) =>
      createForReview(
        `applications/excluded-score/${name}.md`,
        markdownDoc({
          title: `Excluded score ${name}`,
          collection: 'applications/excluded-score',
          summary: 'Holds the marker.',
          body,
        }),
      )

    // `mixed` repeats `narwhalalpha` five times but also carries `narwhalxeno`, so `narwhalalpha -narwhalxeno` is excluded; it matches `narwhalalpha -narwhalxeno OR narwhalbeta` only via its single `narwhalbeta`.
    const mixed = await make(
      'mixed',
      '# Mixed\n\nnarwhalalpha narwhalalpha narwhalalpha narwhalalpha narwhalalpha narwhalxeno narwhalbeta.',
    )
    // `strongBeta` matches `narwhalbeta` three times and must outrank `mixed`.
    const strongBeta = await make('strong-beta', '# Beta\n\nnarwhalbeta narwhalbeta narwhalbeta.')
    // `multiChunk` has `narwhalalpha` x4 + `narwhalbeta` x1 in chunk 1, `narwhalbeta` x3 in chunk 2, and `narwhalxeno` in chunk 3: chunk 2 must win as the top snippet because `narwhalalpha -narwhalxeno` is excluded across the document.
    const filler = Array.from({ length: 420 }, (_, i) => `pad${i}`).join(' ')
    const multiChunk = await make(
      'multi-chunk',
      [
        '# One',
        '',
        `narwhalalpha narwhalalpha narwhalalpha narwhalalpha narwhalbeta. ${filler}`,
        '',
        '# Two',
        '',
        'narwhalbeta narwhalbeta narwhalbeta.',
        '',
        '# Three',
        '',
        'narwhalxeno appears only in the third section.',
      ].join('\n'),
    )
    // `negOnly` has `narwhalalpha` x3 and `narwhalxeno`, so for `narwhalalpha -narwhalxeno OR -narwhalzeta` it matches only `-narwhalzeta` and must score 0 with no highlight.
    const negOnly = await make(
      'neg-only',
      '# Neg\n\nnarwhalalpha narwhalalpha narwhalalpha narwhalxeno.',
    )
    // `cleanAlpha` has `narwhalalpha` without `narwhalxeno` (even with `narwhalzeta`): it matches `narwhalalpha -narwhalxeno` and must score > 0 and highlight `narwhalalpha`.
    const cleanAlpha = await make(
      'clean-alpha',
      '# Clean\n\nnarwhalalpha narwhalalpha narwhalzeta.',
    )

    // 1. `narwhalalpha -narwhalxeno OR narwhalbeta`: `strongBeta` and `multiChunk` (3x beta) outrank `mixed` (1x beta), and `mixed` / `multiChunk` highlight only `narwhalbeta`, never the excluded `narwhalalpha`.
    const orBeta = await getSearch(
      `q=${encodeURIComponent('narwhalalpha -narwhalxeno OR narwhalbeta')}&${inCollection}`,
    )
    expect(orBeta.status).toBe(200)
    const orBetaResults = (orBeta.body as SearchResponse).results
    const mixedResult = orBetaResults.find((r) => r.document.id === mixed)
    const strongBetaResult = orBetaResults.find((r) => r.document.id === strongBeta)
    const multiChunkResult = orBetaResults.find((r) => r.document.id === multiChunk)
    expect(mixedResult).toBeDefined()
    expect(strongBetaResult).toBeDefined()
    expect(multiChunkResult).toBeDefined()
    expect(strongBetaResult?.score ?? 0).toBeGreaterThan(mixedResult?.score ?? 0)
    expect(mixedResult?.snippets[0]?.text).toContain('<mark>narwhalbeta</mark>')
    expect(mixedResult?.snippets[0]?.text).not.toContain('<mark>narwhalalpha</mark>')
    expect(multiChunkResult?.snippets[0]?.heading_path).toBe('Two')
    expect(multiChunkResult?.snippets[0]?.text).toContain('<mark>narwhalbeta</mark>')
    expect(
      multiChunkResult?.snippets.every((s) => !s.text.includes('<mark>narwhalalpha</mark>')),
    ).toBe(true)

    // 2. `narwhalalpha -narwhalxeno OR -narwhalzeta`: `negOnly` matches only `-narwhalzeta` -> score 0 and unhighlighted fallback snippet, behind `cleanAlpha`.
    const orNeg = await getSearch(
      `q=${encodeURIComponent('narwhalalpha -narwhalxeno OR -narwhalzeta')}&${inCollection}`,
    )
    expect(orNeg.status).toBe(200)
    const orNegResults = (orNeg.body as SearchResponse).results
    const negOnlyResult = orNegResults.find((r) => r.document.id === negOnly)
    const cleanAlphaResult = orNegResults.find((r) => r.document.id === cleanAlpha)
    expect(cleanAlphaResult?.score ?? 0).toBeGreaterThan(0)
    expect(cleanAlphaResult?.snippets[0]?.text).toContain('<mark>narwhalalpha</mark>')
    expect(negOnlyResult?.score).toBe(0)
    expect(negOnlyResult?.snippets.every((s) => !s.text.includes('<mark>'))).toBe(true)

    // 3. `narwhalalpha -narwhalxeno OR narwhalalpha -narwhalzeta OR narwhalbeta`: `negOnly` lacks `narwhalzeta`, so the second clause holds -> score > 0 and `<mark>narwhalalpha</mark>`.
    const twoGuards = await getSearch(
      `q=${encodeURIComponent('narwhalalpha -narwhalxeno OR narwhalalpha -narwhalzeta OR narwhalbeta')}&${inCollection}`,
    )
    expect(twoGuards.status).toBe(200)
    const negOnlyTwo = (twoGuards.body as SearchResponse).results.find(
      (r) => r.document.id === negOnly,
    )
    expect(negOnlyTwo?.score ?? 0).toBeGreaterThan(0)
    expect(negOnlyTwo?.snippets[0]?.text).toContain('<mark>narwhalalpha</mark>')
  })

  test('order-swapped and repeated clauses are deduplicated, and countSearchStatement computes no scores (the third review of R1.10)', async () => {
    // 16 distinct orderings of the same 4 words: 64 naive terms (> MAX_RANKED_QUERY_TERMS = 60), but only 1 distinct clause of 4 terms once order-normalized.
    const perms = [
      'a1 b1 c1 d1',
      'a1 b1 d1 c1',
      'a1 c1 b1 d1',
      'a1 c1 d1 b1',
      'a1 d1 b1 c1',
      'a1 d1 c1 b1',
      'b1 a1 c1 d1',
      'b1 a1 d1 c1',
      'b1 c1 a1 d1',
      'b1 c1 d1 a1',
      'b1 d1 a1 c1',
      'b1 d1 c1 a1',
      'c1 a1 b1 d1',
      'c1 a1 d1 b1',
      'c1 b1 a1 d1',
      'c1 b1 d1 a1',
    ]
    const permuted = perms.join(' OR ')
    expect(permuted.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
    const terms = await database.db.transaction((tx) => readQueryTerms(tx, permuted))
    expect(countRankedLexemes(terms.english)).toBe(4)
    expect(countRankedLexemes(terms.simple)).toBe(4)
    expect((await getSearch(`q=${encodeURIComponent(permuted)}`)).status).toBe(200)

    // Repeated pure exclusions collapse to one anti-join scan when english and simple agree (1 total, not 80), and one per branch when stemming differs (2 total, not 80); countSearchStatement computes no ts_rank_cd or score-guard subplans.
    const repeatedNeg = Array.from({ length: 40 }, () => '-narwhalxeno').join(' OR ')
    const negPlan = await database.db.transaction(async (tx) => {
      const negTerms = await readQueryTerms(tx, repeatedNeg)
      const explained = await tx.execute(
        sql`explain (format json) ${countSearchStatement(negTerms, {
          filter: { deleted: 'exclude' },
          collectionIds: undefined,
        })}`,
      )
      return (explained.rows[0] as { 'QUERY PLAN': { Plan: unknown }[] })['QUERY PLAN']?.[0]?.Plan
    })
    const excludedScans = planNodes(negPlan).filter(
      (node) => typeof node.Alias === 'string' && node.Alias.startsWith('excluded'),
    )
    expect(excludedScans).toHaveLength(1)

    const stemmedRepeatedNeg = Array.from({ length: 40 }, () => '-reconciliation').join(' OR ')
    const stemmedNegPlan = await database.db.transaction(async (tx) => {
      const negTerms = await readQueryTerms(tx, stemmedRepeatedNeg)
      const explained = await tx.execute(
        sql`explain (format json) ${countSearchStatement(negTerms, {
          filter: { deleted: 'exclude' },
          collectionIds: undefined,
        })}`,
      )
      return (explained.rows[0] as { 'QUERY PLAN': { Plan: unknown }[] })['QUERY PLAN']?.[0]?.Plan
    })
    const stemmedExcludedScans = planNodes(stemmedNegPlan).filter(
      (node) => typeof node.Alias === 'string' && node.Alias.startsWith('excluded'),
    )
    expect(stemmedExcludedScans).toHaveLength(2)

    // When english and simple parse identically (e.g. `postgresql -rollback`), searchDocumentsStatement emits a single GIN-indexable branch instead of scanning twice, and still matches both English and non-English documents.
    const singleBranchPlan = await database.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      await tx.execute(sql`set local enable_nestloop = off`)
      const sameTerms = await readQueryTerms(tx, 'postgresql -rollback')
      const explained = await tx.execute(
        sql`explain (format json) ${searchDocumentsStatement({
          terms: sameTerms,
          where: { filter: { deleted: 'exclude' }, collectionIds: undefined },
          position: undefined,
          limit: 21,
        })}`,
      )
      return (explained.rows[0] as { 'QUERY PLAN': { Plan: unknown }[] })['QUERY PLAN']?.[0]?.Plan
    })
    const singleBranchGinScans = planNodes(singleBranchPlan).filter(
      (node) =>
        node['Node Type'] === 'Bitmap Index Scan' &&
        node['Index Name'] === 'document_chunks_search_idx',
    )
    expect(singleBranchGinScans).toHaveLength(2)

    const countPlan = await database.db.transaction(async (tx) => {
      const mixedTerms = await readQueryTerms(tx, 'narwhalalpha -narwhalxeno OR narwhalbeta')
      const explained = await tx.execute(
        sql`explain (verbose) ${countSearchStatement(mixedTerms, {
          filter: { deleted: 'exclude' },
          collectionIds: undefined,
        })}`,
      )
      return explained.rows.map((r) => (r as { 'QUERY PLAN': string })['QUERY PLAN']).join('\n')
    })
    expect(countPlan).not.toContain('ts_rank_cd')
  })

  test('disjoint lifecycle and status filters still refuse an over-limit q with 400 (the third review of R1.10)', async () => {
    const tooMany = Array.from({ length: MAX_QUERY_TERMS + 1 }, (_, i) => `term${i}`).join(' ')
    const response = await getSearch(
      `q=${encodeURIComponent(tooMany)}&lifecycle=active&status=deprecated`,
    )
    expect(response.status).toBe(400)
    expect((response.body as ProblemBody).errors).toEqual([
      { path: 'query.q', message: TOO_MANY_QUERY_TERMS },
    ])
  })

  test('makes a 50 KB document keyword-searchable within 10 s of the acknowledged write at p95 (FR-S7)', async () => {
    const worker: Worker = createWorker({
      database,
      blobs,
      derive,
      logger,
      limits: { timeoutMs: 30_000, memoryLimitBytes: 2048 * 1024 * 1024 },
      pollMs: 50,
    })
    const loop = worker.run()
    const latenciesMs: number[] = []
    const createdIds: string[] = []
    try {
      for (let i = 1; i <= 5; i++) {
        const marker = `lagprobe50kb${i}xyz`
        const content = fiftyKbDocument(`Fifty KB lag probe ${i}`, marker)
        expect(encode(content).byteLength).toBeGreaterThanOrEqual(50 * 1024)

        const createResp = await app.request('/v1/documents', {
          method: 'POST',
          headers: { ...asAlice, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: `applications/checkout/runbooks/lag-probe-${i}.md`,
            content,
          }),
        })
        expect(createResp.status).toBe(201)
        const ackedAt = performance.now()
        const created = (await createResp.json()) as { document: { id: string } }
        createdIds.push(created.document.id)

        let found = false
        while (performance.now() - ackedAt < 10_000) {
          const { status, body } = await getSearch(`q=${marker}`)
          expect(status).toBe(200)
          const res = body as SearchResponse
          if (res.results.some((r) => r.document.id === created.document.id)) {
            latenciesMs.push(performance.now() - ackedAt)
            found = true
            break
          }
          await Bun.sleep(25)
        }
        expect(found, `document ${i} was not searchable within 10 s`).toBe(true)
      }
    } finally {
      await worker.stop()
      await loop
      for (const id of createdIds) await documents.delete(id, alice, nextRequest())
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b)
    const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
    expect(p95).toBeLessThan(10_000)
  }, 60_000)
})
