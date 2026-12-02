import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import type { Hono } from 'hono'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import type { AppEnv } from '../../src/domain/http'
import type { DocumentLinksView } from '../../src/domain/links'
import { createDeriveThread, type Derive } from '../../src/indexing/derive-thread'
import { deriveFile } from '../../src/indexing/pipeline'
import { createWorker } from '../../src/indexing/worker'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { createAuthService } from '../../src/services/auth/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { blobKey } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { ASSET_BYTES, DOCUMENT_BYTES, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { pdfFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

const PUBLIC_BASE = 'https://docs.example.com/blueprint/'
const NORMALIZED_BASE = 'https://docs.example.com/blueprint'
const MD_FILE = { extension: 'md', kind: 'markdown', mediaType: 'text/markdown' } as const

const alice = { Authorization: basicCredentials('alice', 'alice-password') }

function markdown(title: string, body: string): string {
  return [
    '---',
    `title: "${title}"`,
    'type: prd',
    'collection: applications/checkout',
    'owners: [payments-platform]',
    'prd:',
    '  priority: P1',
    '---',
    '',
    body,
  ].join('\n')
}

describe('link rewriting on read and document links against real stores', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let documents: DocumentService
  let derive: Derive
  let app: Hono<AppEnv>
  let readerHeaders: Record<string, string>

  const logger = pino({ level: 'silent' })

  const drainQueue = async () => {
    const worker = createWorker({
      database,
      blobs,
      derive,
      logger,
      limits: { timeoutMs: 30_000, memoryLimitBytes: 1024 * 1024 * 1024 },
    })
    await worker.run({ untilEmpty: true })
  }

  const createDoc = async (path: string, content: string) => {
    const res = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      document: { id: string; path: string; revision: number; sha256: string; size_bytes: number }
    }
    return body.document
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
      bucket: 'blueprint-links-test',
      region: LOCAL_S3_REGION,
      logger,
    })
    await blobs.ensureBucket()

    const auth = createAuthService({ database, logger })
    const collections = createCollectionService({ database })
    documents = createDocumentService({
      database,
      blobs,
      documentBytes: DOCUMENT_BYTES,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      publicBaseUrl: PUBLIC_BASE,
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
        assetBytes: ASSET_BYTES,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        logger,
      }),
      jobs: createJobService({ database }),
      search: createSearchService({ database }),
      audit: createAuditService({ database }),
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes: DOCUMENT_BYTES,
      assetBytes: ASSET_BYTES,
      publicBaseUrl: PUBLIC_BASE,
    })

    const reader = await auth.createClient(
      { name: 'link-reader', scopes: ['docs:read'] },
      { kind: 'human', name: 'alice' },
      'req_setup',
    )
    readerHeaders = { Authorization: `Bearer ${reader.token}` }

    const col = await app.request('/v1/collections', {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'application',
        slug: 'checkout',
        name: 'Checkout',
        owners: ['payments-platform'],
      }),
    })
    expect(col.status).toBe(201)
    // Like every integration file, the setup has the time two containers take to start: without it
    // the 5 s of Bun ended the hook on the runner of the CI, and no test of this file ran there
    // from R1.11 to the review of R1.12 (found in the second review of R1.12).
  }, 180_000)

  afterAll(async () => {
    derive?.end()
    await database?.close()
    await Promise.all([container?.stop(), store?.stop()])
  }, 60_000)

  test('default read is byte-identical, links=resolved changes only resolved URL ranges, and /links reflects live targets', async () => {
    const target = await createDoc(
      'applications/checkout/prd/target.md',
      markdown('Target PRD', '# Goals\n\nTarget body.\n'),
    )
    const adr = await createDoc(
      'applications/checkout/adr/old-outbox.md',
      markdown('Use outbox for events', '# Decision\n\nUse an outbox table.\n'),
    )
    // Move ADR so its old path becomes a former path (alias).
    const moved = await app.request(`/v1/documents/${adr.id}`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'applications/checkout/adr/outbox.md' }),
    })
    expect(moved.status).toBe(200)

    const sourceBody = [
      '# Overview — 概要 🚀',
      '',
      `Relative [sibling](./target.md#goals) and [abs](/applications/checkout/prd/target.md) and [by-id](${target.id}#top).`,
      'Alias [old-adr](../adr/old-outbox.md#decision) and image ![pic](./target.md).',
      'Ref link [outbox][adr-ref].',
      'Wiki [[target.md]] and [[target.md#goals|Goals]] and ![[../adr/outbox.md#decision]].',
      'HTML <a href="./target.md#a&quot;b">dq</a> <a href=\'./target.md#a&#39;b\'>sq</a> <a href=target.md>uq</a>.',
      'Self [self](source.md#overview) and untouched [ext](https://example.com) <https://example.com/auto> [frag](#overview) [q](?page=2) [empty]() [missing](./nope.md).',
      'Code `[not-a-link](./target.md)` stays literal.',
      '',
      '```md',
      '[fenced](./target.md) [[target.md]] <a href="./target.md">',
      '```',
      '',
      '[adr-ref]: ../adr/outbox.md#decision "ADR"',
      '',
    ].join('\r\n')

    const source = await createDoc(
      'applications/checkout/prd/source.md',
      markdown('Source PRD', sourceBody),
    )

    // Before indexing: /links reports pending with empty list, and ?links=resolved returns stored bytes untouched.
    const pendingLinksRes = await app.request(`/v1/documents/${source.id}/links`, {
      headers: readerHeaders,
    })
    expect(pendingLinksRes.status).toBe(200)
    expect(await pendingLinksRes.json()).toEqual({
      document_id: source.id,
      current_revision: 1,
      index_status: 'pending',
      indexed_revision: null,
      links: [],
    })

    const blob = await blobs.get(blobKey(source.sha256))
    expect(blob).toBeDefined()
    const storedBytes = new Uint8Array(await new Response(blob?.body).arrayBuffer())

    const pendingResolved = await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
      headers: readerHeaders,
    })
    expect(pendingResolved.status).toBe(200)
    expect(new Uint8Array(await pendingResolved.arrayBuffer())).toEqual(storedBytes)

    // Index all pending documents.
    await drainQueue()

    // 1. Default response and explicit links=original are byte-identical to stored content.
    for (const query of ['', '?links=original']) {
      const res = await app.request(`/v1/documents/${source.id}/content${query}`, {
        headers: readerHeaders,
      })
      expect(res.status).toBe(200)
      const received = new Uint8Array(await res.arrayBuffer())
      expect(Buffer.compare(received, storedBytes)).toBe(0)
      expect(res.headers.get('Content-Length')).toBe(String(storedBytes.byteLength))
      expect(res.headers.get('ETag')).toBe(`"${source.id}-r1"`)
      expect(res.headers.get('Cache-Control')).toBe('private, no-cache')
      expect(res.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    }

    // 2. GET /v1/documents/{id}/links returns all links in file order with live resolution.
    const linksRes = await app.request(`/v1/documents/${source.id}/links`, {
      headers: readerHeaders,
    })
    expect(linksRes.status).toBe(200)
    expect(linksRes.headers.get('ETag')).toBe(`"${source.id}-r1"`)
    expect(linksRes.headers.get('Cache-Control')).toBe('private, no-cache')
    const linksBody = (await linksRes.json()) as DocumentLinksView
    expect(linksBody.document_id).toBe(source.id)
    expect(linksBody.current_revision).toBe(1)
    expect(linksBody.index_status).toBe('indexed')
    expect(linksBody.indexed_revision).toBe(1)

    const byRaw = (raw: string) => linksBody.links.find((l) => l.raw_target === raw)
    expect(byRaw('./target.md#goals')).toMatchObject({
      kind: 'link',
      target_kind: 'path',
      fragment: 'goals',
      resolved_document_id: target.id,
      resolved_document_path: 'applications/checkout/prd/target.md',
      resolved_document_title: 'Target PRD',
      resolved_url: `${NORMALIZED_BASE}/v1/documents/${target.id}#goals`,
    })
    expect(byRaw('../adr/old-outbox.md#decision')).toMatchObject({
      kind: 'link',
      target_kind: 'path',
      fragment: 'decision',
      resolved_document_id: adr.id,
      // Current live path after move!
      resolved_document_path: 'applications/checkout/adr/outbox.md',
      resolved_document_title: 'Use outbox for events',
      resolved_url: `${NORMALIZED_BASE}/v1/documents/${adr.id}#decision`,
    })
    expect(byRaw(`${target.id}#top`)).toMatchObject({
      target_kind: 'id',
      resolved_document_id: target.id,
      resolved_url: `${NORMALIZED_BASE}/v1/documents/${target.id}#top`,
    })
    expect(byRaw('source.md#overview')).toMatchObject({
      resolved_document_id: source.id,
      resolved_url: `${NORMALIZED_BASE}/v1/documents/${source.id}#overview`,
    })
    expect(byRaw('https://example.com')).toMatchObject({
      target_kind: 'external',
      resolved_document_id: null,
      resolved_document_path: null,
      resolved_document_title: null,
      resolved_url: null,
    })
    expect(byRaw('#overview')).toMatchObject({
      target_kind: 'fragment',
      resolved_document_id: null,
      resolved_url: null,
    })
    expect(byRaw('./nope.md')).toMatchObject({
      target_kind: 'path',
      resolved_document_id: null,
      resolved_url: null,
    })

    // 3. GET /v1/documents/{id}/content?links=resolved changes ONLY the resolved URL byte ranges.
    const resolvedRes = await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
      headers: readerHeaders,
    })
    expect(resolvedRes.status).toBe(200)
    const rewrittenBytes = new Uint8Array(await resolvedRes.arrayBuffer())
    expect(resolvedRes.headers.get('Content-Length')).toBe(String(rewrittenBytes.byteLength))
    expect(resolvedRes.headers.get('ETag')).toBe(`"${source.id}-r1"`)

    const rewrittenLinks = linksBody.links.filter((l) => l.resolved_url !== null)
    expect(rewrittenLinks.length).toBeGreaterThan(10)

    // Verify programmatically that every byte outside the resolved URL ranges is byte-identical.
    const rewrittenText = new TextDecoder().decode(rewrittenBytes)
    expect(rewrittenText).toContain(`[sibling](${NORMALIZED_BASE}/v1/documents/${target.id}#goals)`)
    expect(rewrittenText).toContain(`[abs](${NORMALIZED_BASE}/v1/documents/${target.id})`)
    expect(rewrittenText).toContain(`[by-id](${NORMALIZED_BASE}/v1/documents/${target.id}#top)`)
    expect(rewrittenText).toContain(`[old-adr](${NORMALIZED_BASE}/v1/documents/${adr.id}#decision)`)
    expect(rewrittenText).toContain(`![pic](${NORMALIZED_BASE}/v1/documents/${target.id})`)
    expect(rewrittenText).toContain(`[[${NORMALIZED_BASE}/v1/documents/${target.id}]]`)
    expect(rewrittenText).toContain(`[[${NORMALIZED_BASE}/v1/documents/${target.id}#goals|Goals]]`)
    expect(rewrittenText).toContain(`![[${NORMALIZED_BASE}/v1/documents/${adr.id}#decision]]`)
    expect(rewrittenText).toContain(
      `<a href="${NORMALIZED_BASE}/v1/documents/${target.id}#a&quot;b">dq</a>`,
    )
    expect(rewrittenText).toContain(
      `<a href='${NORMALIZED_BASE}/v1/documents/${target.id}#a&#39;b'>sq</a>`,
    )
    expect(rewrittenText).toContain(`<a href="${NORMALIZED_BASE}/v1/documents/${target.id}">uq</a>`)
    expect(rewrittenText).toContain(
      `[adr-ref]: ${NORMALIZED_BASE}/v1/documents/${adr.id}#decision "ADR"`,
    )
    // Untouched links and code blocks remain literal.
    expect(rewrittenText).toContain('[ext](https://example.com)')
    expect(rewrittenText).toContain('[frag](#overview)')
    expect(rewrittenText).toContain('[q](?page=2)')
    expect(rewrittenText).toContain('[empty]()')
    expect(rewrittenText).toContain('[missing](./nope.md)')
    expect(rewrittenText).toContain('`[not-a-link](./target.md)`')
    expect(rewrittenText).toContain('[fenced](./target.md) [[target.md]] <a href="./target.md">')

    // Verify programmatically that EVERY byte outside the resolved [start_offset, end_offset) ranges is byte-identical.
    let origPos = 0
    let newPos = 0
    const enc = new TextEncoder()
    for (const origLink of rewrittenLinks) {
      const gapLen = origLink.start_offset - origPos
      expect(
        Buffer.compare(
          storedBytes.subarray(origPos, origLink.start_offset),
          rewrittenBytes.subarray(newPos, newPos + gapLen),
        ),
      ).toBe(0)
      newPos += gapLen
      // Advance past the rewritten target bytes (unquoted HTML adds quotes; HTML escapes `"` and `'`).
      let expectedWritten = origLink.resolved_url as string
      if (origLink.kind === 'html') {
        const beforeByte = storedBytes[origLink.start_offset - 1]
        if (beforeByte === 0x22) {
          expectedWritten = expectedWritten.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
        } else if (beforeByte === 0x27) {
          expectedWritten = expectedWritten.replaceAll('&', '&amp;').replaceAll("'", '&#39;')
        } else {
          expectedWritten = `"${expectedWritten}"`
        }
      }
      const writtenBytes = enc.encode(expectedWritten)
      expect(
        Buffer.compare(
          rewrittenBytes.subarray(newPos, newPos + writtenBytes.byteLength),
          writtenBytes,
        ),
      ).toBe(0)
      origPos = origLink.end_offset
      newPos += writtenBytes.byteLength
    }
    expect(Buffer.compare(storedBytes.subarray(origPos), rewrittenBytes.subarray(newPos))).toBe(0)

    // Re-parsing the rewritten bytes preserves every non-wiki link cleanly.
    const reparsed = await deriveFile({ bytes: rewrittenBytes, file: MD_FILE })
    expect(reparsed.links.length).toBe(linksBody.links.filter((l) => l.kind !== 'wiki').length)

    // 4. Soft-deleting target immediately stops resolving it in /links and ?links=resolved without re-indexing source.
    const del = await app.request(`/v1/documents/${target.id}`, {
      method: 'DELETE',
      headers: alice,
    })
    expect(del.status).toBe(204)

    const afterDeleteLinks = (await (
      await app.request(`/v1/documents/${source.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(afterDeleteLinks.links.find((l) => l.raw_target === './target.md#goals')).toMatchObject({
      resolved_document_id: null,
      resolved_document_path: null,
      resolved_document_title: null,
      resolved_url: null,
    })
    // Links to live `adr` still resolve!
    expect(
      afterDeleteLinks.links.find((l) => l.raw_target === '../adr/old-outbox.md#decision')
        ?.resolved_document_id,
    ).toBe(adr.id)

    const afterDeleteContent = await (
      await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
        headers: readerHeaders,
      })
    ).text()
    expect(afterDeleteContent).toContain('[sibling](./target.md#goals)')
    expect(afterDeleteContent).toContain(
      `[old-adr](${NORMALIZED_BASE}/v1/documents/${adr.id}#decision)`,
    )

    // Restoring target makes it resolve again immediately.
    const restore = await app.request(`/v1/documents/${target.id}/restore`, {
      method: 'POST',
      headers: alice,
    })
    expect(restore.status).toBe(200)

    const afterRestoreContent = await (
      await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
        headers: readerHeaders,
      })
    ).text()
    expect(afterRestoreContent).toContain(
      `[sibling](${NORMALIZED_BASE}/v1/documents/${target.id}#goals)`,
    )

    // 5. Updating source to revision 2 without indexing never applies revision 1's stale offsets or leaks stale links.
    const v2Content = markdown(
      'Source PRD v2',
      'Completely different shorter body pointing to [adr](../adr/outbox.md).\n',
    )
    const put = await app.request(`/v1/documents/${source.id}/content`, {
      method: 'PUT',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: v2Content, change_note: 'Rewrite body' }),
    })
    expect(put.status).toBe(200)
    const v2 = (await put.json()) as { document: { revision: number; sha256: string } }
    expect(v2.document.revision).toBe(2)

    const staleLinks = (await (
      await app.request(`/v1/documents/${source.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(staleLinks).toEqual({
      document_id: source.id,
      current_revision: 2,
      index_status: 'pending',
      indexed_revision: 1,
      links: [],
    })

    const v2Original = new Uint8Array(
      await (
        await app.request(`/v1/documents/${source.id}/content`, { headers: readerHeaders })
      ).arrayBuffer(),
    )
    const v2ResolvedBeforeIndex = new Uint8Array(
      await (
        await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
          headers: readerHeaders,
        })
      ).arrayBuffer(),
    )
    expect(Buffer.compare(v2ResolvedBeforeIndex, v2Original)).toBe(0)

    // Once revision 2 is indexed, revision 2 links rewrite cleanly.
    await drainQueue()
    const v2Links = (await (
      await app.request(`/v1/documents/${source.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(v2Links.indexed_revision).toBe(2)
    expect(v2Links.links).toHaveLength(1)
    expect(v2Links.links[0]?.resolved_document_id).toBe(adr.id)

    const v2Resolved = await (
      await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
        headers: readerHeaders,
      })
    ).text()
    expect(v2Resolved).toContain(`[adr](${NORMALIZED_BASE}/v1/documents/${adr.id})`)

    // 6. Soft-deleting source makes both /links and /content?links=resolved return 404.
    const delSource = await app.request(`/v1/documents/${source.id}`, {
      method: 'DELETE',
      headers: alice,
    })
    expect(delSource.status).toBe(204)
    expect(
      (await app.request(`/v1/documents/${source.id}/links`, { headers: readerHeaders })).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${source.id}/content?links=resolved`, {
          headers: readerHeaders,
        })
      ).status,
    ).toBe(404)
  }, 60_000)

  test('non-Markdown documents return empty links and untouched bytes under links=resolved', async () => {
    const txtRes = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'applications/checkout/notes/plain.txt',
        content: 'Plain text [not](target.md)\n',
        header: {
          title: 'Plain notes',
          type: 'runbook',
          collection: 'applications/checkout',
          owners: ['payments-platform'],
          runbook: { applications: ['applications/checkout'] },
        },
      }),
    })
    expect(txtRes.status).toBe(201)
    const { document: txtDoc } = (await txtRes.json()) as { document: { id: string } }

    const pdfBytes = pdfFile()
    const form = new FormData()
    form.set('path', 'applications/checkout/files/spec.pdf')
    form.set(
      'header',
      JSON.stringify({
        title: 'Binary spec',
        type: 'guide',
        collection: 'applications/checkout',
        owners: ['payments-platform'],
        guide: { applies_to: ['applications/checkout'] },
      }),
    )
    form.set('file', new File([pdfBytes], 'spec.pdf', { type: 'application/pdf' }))
    const pdfRes = await app.request('/v1/documents', {
      method: 'POST',
      headers: alice,
      body: form,
    })
    expect(pdfRes.status).toBe(201)
    const { document: pdfDoc } = (await pdfRes.json()) as { document: { id: string } }

    await drainQueue()

    const txtLinks = (await (
      await app.request(`/v1/documents/${txtDoc.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(txtLinks.index_status).toBe('indexed')
    expect(txtLinks.links).toEqual([])

    const txtResolved = await app.request(`/v1/documents/${txtDoc.id}/content?links=resolved`, {
      headers: readerHeaders,
    })
    expect(txtResolved.status).toBe(200)
    expect(await txtResolved.text()).toBe('Plain text [not](target.md)\n')

    const pdfLinks = (await (
      await app.request(`/v1/documents/${pdfDoc.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(pdfLinks.index_status).toBe('indexed')
    expect(pdfLinks.links).toEqual([])

    const pdfResolved = await app.request(`/v1/documents/${pdfDoc.id}/content?links=resolved`, {
      headers: readerHeaders,
    })
    expect(pdfResolved.status).toBe(200)
    expect(pdfResolved.headers.get('Content-Disposition')).toContain('attachment')
    expect(Buffer.compare(new Uint8Array(await pdfResolved.arrayBuffer()), pdfBytes)).toBe(0)
  }, 60_000)

  test('same-collection move re-resolves relative links on re-index and documents with only non-rewritable links stream untouched', async () => {
    const sibling = await createDoc(
      'applications/checkout/folder-a/sibling.md',
      markdown('Sibling', '# Sibling\n\nTarget.\n'),
    )
    const mover = await createDoc(
      'applications/checkout/folder-a/mover.md',
      markdown('Mover', 'See [sibling](./sibling.md).\n'),
    )
    const externalOnly = await createDoc(
      'applications/checkout/folder-a/external-only.md',
      markdown(
        'External only',
        'See [web](https://example.com) and [top](#top) and [missing](./none.md).\n',
      ),
    )
    await drainQueue()

    // Indexed document with only external/fragment/unresolved links streams byte-identical under links=resolved.
    const extOriginal = new Uint8Array(
      await (
        await app.request(`/v1/documents/${externalOnly.id}/content`, { headers: readerHeaders })
      ).arrayBuffer(),
    )
    const extResolved = new Uint8Array(
      await (
        await app.request(`/v1/documents/${externalOnly.id}/content?links=resolved`, {
          headers: readerHeaders,
        })
      ).arrayBuffer(),
    )
    expect(Buffer.compare(extResolved, extOriginal)).toBe(0)

    // Before moving, `./sibling.md` resolves to `sibling.id`.
    const beforeMove = (await (
      await app.request(`/v1/documents/${mover.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(beforeMove.links[0]?.resolved_document_id).toBe(sibling.id)

    // Move `mover` to `folder-b` (same collection: revision stays 1, re-index job queued).
    const moved = await app.request(`/v1/documents/${mover.id}`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'applications/checkout/folder-b/mover.md' }),
    })
    expect(moved.status).toBe(200)
    await drainQueue()

    // After re-indexing from `folder-b`, `./sibling.md` no longer resolves to `folder-a/sibling.md`.
    const afterMove = (await (
      await app.request(`/v1/documents/${mover.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(afterMove.index_status).toBe('indexed')
    expect(afterMove.links[0]?.resolved_document_id).toBeNull()
    expect(afterMove.links[0]?.resolved_url).toBeNull()

    const contentAfterMove = await (
      await app.request(`/v1/documents/${mover.id}/content?links=resolved`, {
        headers: readerHeaders,
      })
    ).text()
    expect(contentAfterMove).toContain('[sibling](./sibling.md)')
  }, 60_000)

  test('same-collection move and restore to another path withhold stale links while index_status is not indexed', async () => {
    const sibling = await createDoc(
      'applications/checkout/move-a/sibling.md',
      markdown('Move A Sibling', '# Sibling\n\nTarget.\n'),
    )
    const doc = await createDoc(
      'applications/checkout/move-a/referrer.md',
      markdown('Referrer', 'See [sibling](./sibling.md#sibling).\n'),
    )
    await drainQueue()

    // Indexed at move-a: resolves to sibling.
    const indexed = (await (
      await app.request(`/v1/documents/${doc.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(indexed.index_status).toBe('indexed')
    expect(indexed.indexed_revision).toBe(1)
    expect(indexed.links[0]?.resolved_document_id).toBe(sibling.id)

    // Move within the same collection to move-b: revision and indexed_revision stay 1, index_status becomes pending.
    const moved = await app.request(`/v1/documents/${doc.id}`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'applications/checkout/move-b/referrer.md' }),
    })
    expect(moved.status).toBe(200)

    // Before re-indexing: /links must withhold stale move-a links and ?links=resolved must return stored bytes untouched.
    const pendingAfterMove = (await (
      await app.request(`/v1/documents/${doc.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(pendingAfterMove).toEqual({
      document_id: doc.id,
      current_revision: 1,
      index_status: 'pending',
      indexed_revision: 1,
      links: [],
    })
    const contentPendingMove = await (
      await app.request(`/v1/documents/${doc.id}/content?links=resolved`, {
        headers: readerHeaders,
      })
    ).text()
    expect(contentPendingMove).toContain('[sibling](./sibling.md#sibling)')
    expect(contentPendingMove).not.toContain(sibling.id)

    // Move back to move-a and index so it resolves to sibling again before testing restore.
    const movedBack = await app.request(`/v1/documents/${doc.id}`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'applications/checkout/move-a/referrer.md' }),
    })
    expect(movedBack.status).toBe(200)
    await drainQueue()

    // Soft-delete and restore to move-b (revision and indexed_revision stay 1, index_status becomes pending).
    expect(
      (await app.request(`/v1/documents/${doc.id}`, { method: 'DELETE', headers: alice })).status,
    ).toBe(204)
    expect(
      (
        await app.request(`/v1/documents/${doc.id}/restore`, {
          method: 'POST',
          headers: { ...alice, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'applications/checkout/move-b/restored.md' }),
        })
      ).status,
    ).toBe(200)

    const pendingAfterRestore = (await (
      await app.request(`/v1/documents/${doc.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(pendingAfterRestore).toEqual({
      document_id: doc.id,
      current_revision: 1,
      index_status: 'pending',
      indexed_revision: 1,
      links: [],
    })
    const contentPendingRestore = await (
      await app.request(`/v1/documents/${doc.id}/content?links=resolved`, {
        headers: readerHeaders,
      })
    ).text()
    expect(contentPendingRestore).toContain('[sibling](./sibling.md#sibling)')
    expect(contentPendingRestore).not.toContain(sibling.id)

    // Once re-indexed at move-b, links report indexed with unresolved ./sibling.md.
    await drainQueue()
    const indexedAfterRestore = (await (
      await app.request(`/v1/documents/${doc.id}/links`, { headers: readerHeaders })
    ).json()) as DocumentLinksView
    expect(indexedAfterRestore.index_status).toBe('indexed')
    expect(indexedAfterRestore.links).toHaveLength(1)
    expect(indexedAfterRestore.links[0]?.resolved_document_id).toBeNull()
  }, 60_000)
})
