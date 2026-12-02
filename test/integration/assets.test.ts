import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { type Logger, pino } from 'pino'
import { createApp } from '../../src/app'
import {
  type AssetList,
  type AssetVersionList,
  type AssetView,
  assetUploadBodyLimit,
} from '../../src/domain/assets'
import { requestBodyLimit } from '../../src/domain/documents'
import type { AppEnv } from '../../src/domain/http'
import type { DocumentLinksView } from '../../src/domain/links'
import { createDeriveThread, type Derive } from '../../src/indexing/derive-thread'
import { createWorker } from '../../src/indexing/worker'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { createAuthService } from '../../src/services/auth/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { blobKey, sha256Hex } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { assets as assetsTable, auditEvents } from '../../src/storage/db/schema'
import { ASSET_BYTES, DOCUMENT_BYTES, READY, RETENTION_DELETED_DAYS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { hostileFiles, officeFile, pdfFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

const PUBLIC_BASE = 'https://docs.example.test'
const alice = { Authorization: basicCredentials('alice', 'alice-password') }

const PNG_V1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
])
const PNG_V2 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2,
  0, 0, 0, 2, 8, 2, 0, 0, 0, 0x11, 0x22, 0x33, 0x44,
])
const JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
])
const SVG_V1 = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>\n'
const SVG_V2 = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4"/></svg>\n'

function docMarkdown(title: string, body: string) {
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
    '',
  ].join('\n')
}

describe('assets (PostgreSQL + RustFS + live worker)', () => {
  let pgContainer: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let documents: DocumentService
  let derive: Derive
  let app: Hono<AppEnv>
  let smallLimitsApp: Hono<AppEnv>
  let readOnlyAuth: Record<string, string>
  let assetWriterAuth: Record<string, string>
  let deleteAuth: Record<string, string>
  const logger = pino({ level: 'silent' })

  const runJobs = async () => {
    const worker = createWorker({
      database,
      blobs,
      derive,
      logger,
      limits: { timeoutMs: 30_000, memoryLimitBytes: 1024 * 1024 * 1024 },
    })
    await worker.run({ untilEmpty: true })
  }

  const createDoc = async (path: string, content: string): Promise<string> => {
    const res = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content }),
    })
    expect(res.status, await res.clone().text()).toBe(201)
    const body = (await res.json()) as { document: { id: string } }
    return body.document.id
  }

  beforeAll(async () => {
    const [startedPg, startedStore] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    pgContainer = startedPg
    store = startedStore

    database = createDatabase(pgContainer.getConnectionUri(), logger)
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
      bucket: 'blueprint-assets-test',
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
    const assets = createAssetService({
      database,
      blobs,
      assetBytes: ASSET_BYTES,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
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
      assets,
      jobs: createJobService({ database }),
      search: createSearchService({ database }),
      audit: createAuditService({ database }),
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes: DOCUMENT_BYTES,
      assetBytes: ASSET_BYTES,
      publicBaseUrl: PUBLIC_BASE,
    })

    // Second app with tiny document limit (1 KiB -> ~134 KiB body limit) and 200 KiB asset limit
    // to prove multi-file asset uploads scale from MAX_ASSET_BYTES independently of MAX_DOCUMENT_BYTES.
    const smallAssetBytes = 200 * 1024
    smallLimitsApp = createApp({
      role: 'all',
      logger,
      readiness: { check: async () => READY },
      auth,
      collections,
      documents,
      assets: createAssetService({
        database,
        blobs,
        assetBytes: smallAssetBytes,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        logger,
      }),
      jobs: createJobService({ database }),
      search: createSearchService({ database }),
      audit: createAuditService({ database }),
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes: 1024,
      assetBytes: smallAssetBytes,
      publicBaseUrl: PUBLIC_BASE,
    })

    const byAlice = { kind: 'human' as const, name: 'alice' }
    readOnlyAuth = {
      Authorization: `Bearer ${(await auth.createClient({ name: 'asset-reader', scopes: ['docs:read'] }, byAlice, 'req_1')).token}`,
    }
    assetWriterAuth = {
      Authorization: `Bearer ${(await auth.createClient({ name: 'asset-writer', scopes: ['docs:read', 'assets:write'] }, byAlice, 'req_2')).token}`,
    }
    deleteAuth = {
      Authorization: `Bearer ${(await auth.createClient({ name: 'asset-admin', scopes: ['docs:read', 'docs:delete'] }, byAlice, 'req_3')).token}`,
    }

    await collections.create(
      {
        kind: 'application',
        slug: 'checkout',
        name: 'Checkout',
        owners: ['payments-platform'],
      },
      byAlice,
      'req_col',
    )
  }, 180_000)

  afterAll(async () => {
    derive.end()
    await database.close()
    await Promise.all([pgContainer.stop(), store.stop()])
  }, 60_000)

  test('uploads multiple assets, refuses executables & HTML, and serves SVG as sandboxed attachment while PNG is inline', async () => {
    const docId = await createDoc(
      'applications/checkout/prd/upload-security.md',
      docMarkdown('Upload Security', 'Body text.'),
    )

    // Executables & HTML (even disguised as safe extensions) are refused with 422 and store nothing.
    for (const [label, name, bytes] of [
      ['ELF disguised as PNG', 'elf.png', hostileFiles.elf()],
      ['PE executable disguised as TXT', 'pe.txt', hostileFiles.exe()],
      [
        'HTML disguised as TXT',
        'page.txt',
        new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>'),
      ],
      ['HTML named .html', 'index.html', new TextEncoder().encode('<h1>hi</h1>')],
      [
        'XHTML disguised as XML',
        'doc.xml',
        new TextEncoder().encode(
          '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"/>',
        ),
      ],
      ['Shebang script as TXT', 'run.txt', new TextEncoder().encode('#!/bin/sh\necho pwn\n')],
    ] as const) {
      const form = new FormData()
      form.append('file', new File([bytes], name, { type: 'image/png' }))
      const res = await app.request(`/v1/documents/${docId}/assets`, {
        method: 'POST',
        headers: assetWriterAuth,
        body: form,
      })
      expect(res.status, label).toBe(422)
      expect(await blobs.get(blobKey(sha256Hex(bytes))), label).toBeUndefined()
    }

    // Upload multiple safe files in one multipart request (PNG, SVG, PDF, DOCX, TXT, JPEG-as-PNG).
    const form = new FormData()
    form.append('files', new File([PNG_V1], 'flow.png', { type: 'application/octet-stream' }))
    form.append('files', new File([SVG_V1], 'diagram.svg', { type: 'text/plain' }))
    form.append('files', new File([pdfFile()], 'spec.pdf'))
    form.append('files', new File([officeFile('docx')], 'notes.docx'))
    form.append('files', new File(['hello world\n'], 'readme.txt'))
    form.append('files', new File([JPEG_BYTES], 'mismatched.png'))
    const uploaded = await app.request(`/v1/documents/${docId}/assets`, {
      method: 'POST',
      headers: assetWriterAuth,
      body: form,
    })
    expect(uploaded.status, await uploaded.clone().text()).toBe(201)
    const { assets: created } = (await uploaded.json()) as { assets: AssetView[] }
    expect(created.map((a) => [a.name, a.content_type])).toEqual([
      ['flow.png', 'image/png'],
      ['diagram.svg', 'image/svg+xml'],
      ['spec.pdf', 'application/pdf'],
      ['notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['readme.txt', 'text/plain'],
      // Byte-first detection overrides misleading .png extension.
      ['mismatched.png', 'image/jpeg'],
    ])

    // Duplicate upload of a live name -> 409 Conflict
    const dupForm = new FormData()
    dupForm.append('file', new File([PNG_V2], 'flow.png'))
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets`, {
          method: 'POST',
          headers: assetWriterAuth,
          body: dupForm,
        })
      ).status,
    ).toBe(409)

    // Download PNG: inline + nosniff + sandbox CSP + exact bytes + ETag
    const pngRes = await app.request(`/v1/documents/${docId}/assets/flow.png`, {
      headers: readOnlyAuth,
    })
    expect(pngRes.status).toBe(200)
    expect(pngRes.headers.get('Content-Type')).toBe('image/png')
    expect(pngRes.headers.get('Content-Disposition')).toBeNull()
    expect(pngRes.headers.get('Content-Length')).toBe(String(PNG_V1.byteLength))
    expect(pngRes.headers.get('ETag')).toBe(`"${created[0]?.id}-v1"`)
    expect(pngRes.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(pngRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(pngRes.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(PNG_V1)

    // Download SVG: attachment + sandbox CSP + nosniff (FR-A3 done-when!)
    const svgRes = await app.request(`/v1/documents/${docId}/assets/diagram.svg`, {
      headers: readOnlyAuth,
    })
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get('Content-Type')).toBe('image/svg+xml')
    expect(svgRes.headers.get('Content-Disposition')).toBe('attachment; filename="diagram.svg"')
    expect(svgRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(svgRes.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(await svgRes.text()).toBe(SVG_V1)

    // Download TXT: inline with UTF-8 charset
    const txtRes = await app.request(`/v1/documents/${docId}/assets/readme.txt`, {
      headers: readOnlyAuth,
    })
    expect(txtRes.status).toBe(200)
    expect(txtRes.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    expect(txtRes.headers.get('Content-Disposition')).toBeNull()

    // Download PDF: attachment
    const pdfRes = await app.request(`/v1/documents/${docId}/assets/spec.pdf`, {
      headers: readOnlyAuth,
    })
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get('Content-Type')).toBe('application/pdf')
    expect(pdfRes.headers.get('Content-Disposition')).toBe('attachment; filename="spec.pdf"')

    // Audit events recorded for every uploaded asset.
    const events = await database.db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.documentId, docId))
    expect(events.filter((e) => e.action === 'asset.created')).toHaveLength(6)
  })

  test('versions an asset on replacement, lists versions with pagination, downloads older versions and honours If-Match', async () => {
    const docId = await createDoc(
      'applications/checkout/prd/asset-versions.md',
      docMarkdown('Asset Versions', 'Versioning test.'),
    )

    // Upload v1
    const f1 = new FormData()
    f1.append('file', new File([SVG_V1], 'arch.svg'))
    const created = (await (
      await app.request(`/v1/documents/${docId}/assets`, {
        method: 'POST',
        headers: alice,
        body: f1,
      })
    ).json()) as { assets: AssetView[] }
    const asset = created.assets[0] as AssetView
    const etagV1 = `"${asset.id}-v1"`

    // Stale If-Match -> 412
    const staleForm = new FormData()
    staleForm.append('file', new File([SVG_V2], 'arch.svg'))
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/arch.svg`, {
          method: 'PATCH',
          headers: { ...alice, 'If-Match': `"${asset.id}-v99"` },
          body: staleForm,
        })
      ).status,
    ).toBe(412)

    // Identical bytes -> no-op, stays at v1
    const sameForm = new FormData()
    sameForm.append('file', new File([SVG_V1], 'arch.svg'))
    const noop = await app.request(`/v1/documents/${docId}/assets/arch.svg`, {
      method: 'PATCH',
      headers: { ...alice, 'If-Match': etagV1 },
      body: sameForm,
    })
    expect(noop.status).toBe(200)
    expect(((await noop.json()) as { asset: AssetView }).asset.current_version).toBe(1)

    // Replace with v2 -> version 2
    const f2 = new FormData()
    f2.append('file', new File([SVG_V2], 'arch.svg'))
    const rep2 = await app.request(`/v1/documents/${docId}/assets/arch.svg`, {
      method: 'PATCH',
      headers: { ...assetWriterAuth, 'If-Match': etagV1 },
      body: f2,
    })
    expect(rep2.status).toBe(200)
    expect(rep2.headers.get('ETag')).toBe(`"${asset.id}-v2"`)
    const afterV2 = ((await rep2.json()) as { asset: AssetView }).asset
    expect(afterV2.current_version).toBe(2)

    // Replace with v3 (a third distinct SVG)
    const svgV3 = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10z"/></svg>\n'
    const f3 = new FormData()
    f3.append('file', new File([svgV3], 'arch.svg'))
    const rep3 = await app.request(`/v1/documents/${docId}/assets/arch.svg`, {
      method: 'PATCH',
      headers: alice,
      body: f3,
    })
    expect(rep3.status).toBe(200)

    // List versions with pagination (limit=2 -> [3, 2], then cursor -> [1])
    const p1Res = await app.request(`/v1/documents/${docId}/assets/arch.svg/versions?limit=2`, {
      headers: readOnlyAuth,
    })
    expect(p1Res.status).toBe(200)
    const p1 = (await p1Res.json()) as AssetVersionList
    expect(p1.current_version).toBe(3)
    expect(p1.versions.map((v) => v.version)).toEqual([3, 2])
    expect(p1.versions[1]?.author).toBe('asset-writer')
    expect(p1.versions[1]?.author_client_id).not.toBeNull()
    expect(p1.next_cursor).not.toBeNull()

    const p2Res = await app.request(
      `/v1/documents/${docId}/assets/arch.svg/versions?limit=2&cursor=${p1.next_cursor}`,
      { headers: readOnlyAuth },
    )
    expect(p2Res.status).toBe(200)
    const p2 = (await p2Res.json()) as AssetVersionList
    expect(p2.versions.map((v) => v.version)).toEqual([1])
    expect(p2.versions[0]?.author).toBe('alice')
    expect(p2.versions[0]?.author_client_id).toBeNull()
    expect(p2.next_cursor).toBeNull()

    // Invalid cursor -> 400
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/arch.svg/versions?cursor=not-a-cursor`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(400)

    // Download v1 and v2 directly, each with exact bytes, attachment disposition and ETag
    const dlV1 = await app.request(`/v1/documents/${docId}/assets/arch.svg/versions/1`, {
      headers: readOnlyAuth,
    })
    expect(dlV1.status).toBe(200)
    expect(dlV1.headers.get('ETag')).toBe(`"${asset.id}-v1"`)
    expect(dlV1.headers.get('Content-Disposition')).toBe('attachment; filename="arch.svg"')
    expect(dlV1.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(await dlV1.text()).toBe(SVG_V1)

    const dlV2 = await app.request(`/v1/documents/${docId}/assets/arch.svg/versions/2`, {
      headers: readOnlyAuth,
    })
    expect(dlV2.status).toBe(200)
    expect(dlV2.headers.get('ETag')).toBe(`"${asset.id}-v2"`)
    expect(await dlV2.text()).toBe(SVG_V2)

    // Current download returns v3
    const dlCurrent = await app.request(`/v1/documents/${docId}/assets/arch.svg`, {
      headers: readOnlyAuth,
    })
    expect(dlCurrent.status).toBe(200)
    expect(await dlCurrent.text()).toBe(svgV3)
  })

  test('soft-deletes, lists deleted assets for administrators, restores, and returns 409 when name is taken or retention expired', async () => {
    const docId = await createDoc(
      'applications/checkout/prd/asset-lifecycle.md',
      docMarkdown('Asset Lifecycle', 'Lifecycle test.'),
    )

    // Upload logo.png and replace to v2 so we verify versions survive delete+restore
    const up = new FormData()
    up.append('file', new File([PNG_V1], 'logo.png'))
    const created = (
      (await (
        await app.request(`/v1/documents/${docId}/assets`, {
          method: 'POST',
          headers: alice,
          body: up,
        })
      ).json()) as { assets: AssetView[] }
    ).assets[0] as AssetView

    const rep = new FormData()
    rep.append('file', new File([PNG_V2], 'logo.png'))
    await app.request(`/v1/documents/${docId}/assets/logo.png`, {
      method: 'PATCH',
      headers: alice,
      body: rep,
    })

    // Soft delete (requires docs:delete; stale If-Match -> 412)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/logo.png`, {
          method: 'DELETE',
          headers: { ...deleteAuth, 'If-Match': `"${created.id}-v1"` },
        })
      ).status,
    ).toBe(412)
    const del = await app.request(`/v1/documents/${docId}/assets/logo.png`, {
      method: 'DELETE',
      headers: { ...deleteAuth, 'If-Match': `"${created.id}-v2"` },
    })
    expect(del.status).toBe(204)

    // Leaves default list and download returns 404 immediately
    const liveList = (await (
      await app.request(`/v1/documents/${docId}/assets`, { headers: readOnlyAuth })
    ).json()) as AssetList
    expect(liveList.assets).toEqual([])
    expect(
      (await app.request(`/v1/documents/${docId}/assets/logo.png`, { headers: readOnlyAuth }))
        .status,
    ).toBe(404)

    // Non-admin reader cannot include deleted assets (403); admin (docs:delete) lists them
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets?include_deleted=true`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(403)
    const deletedList = (await (
      await app.request(`/v1/documents/${docId}/assets?include_deleted=true&only_deleted=true`, {
        headers: deleteAuth,
      })
    ).json()) as AssetList
    expect(deletedList.assets).toHaveLength(1)
    expect(deletedList.assets[0]?.id).toBe(created.id)
    expect(deletedList.assets[0]?.deleted_at).not.toBeNull()

    // Restore by id -> live again with both versions preserved
    const restored = await app.request(`/v1/assets/${created.id}/restore`, {
      method: 'POST',
      headers: deleteAuth,
    })
    expect(restored.status).toBe(200)
    expect(((await restored.json()) as { asset: AssetView }).asset.deleted_at).toBeNull()
    const v1AfterRestore = await app.request(`/v1/documents/${docId}/assets/logo.png/versions/1`, {
      headers: readOnlyAuth,
    })
    expect(v1AfterRestore.status).toBe(200)
    expect(new Uint8Array(await v1AfterRestore.arrayBuffer())).toEqual(PNG_V1)

    // Restoring an already-live asset is idempotent 200
    expect(
      (
        await app.request(`/v1/assets/${created.id}/restore`, {
          method: 'POST',
          headers: deleteAuth,
        })
      ).status,
    ).toBe(200)

    // Delete again, upload a NEW live logo.png -> restoring old id returns 409 Conflict (FR-A5 done-when!)
    await app.request(`/v1/documents/${docId}/assets/logo.png`, {
      method: 'DELETE',
      headers: deleteAuth,
    })
    const replacementForm = new FormData()
    replacementForm.append('file', new File([PNG_V1], 'logo.png'))
    const newUpload = await app.request(`/v1/documents/${docId}/assets`, {
      method: 'POST',
      headers: alice,
      body: replacementForm,
    })
    expect(newUpload.status).toBe(201)

    const conflictRestore = await app.request(`/v1/assets/${created.id}/restore`, {
      method: 'POST',
      headers: deleteAuth,
    })
    expect(conflictRestore.status).toBe(409)

    // Restoring with a replacement name succeeds (plan.md decision 20)
    const renamedRestore = await app.request(`/v1/assets/${created.id}/restore`, {
      method: 'POST',
      headers: { ...deleteAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'logo-old.png' }),
    })
    expect(renamedRestore.status).toBe(200)
    expect(((await renamedRestore.json()) as { asset: AssetView }).asset.name).toBe('logo-old.png')

    // Retention expired -> 409 Conflict
    await app.request(`/v1/documents/${docId}/assets/logo-old.png`, {
      method: 'DELETE',
      headers: deleteAuth,
    })
    const expiredAt = new Date(Date.now() - (RETENTION_DELETED_DAYS + 1) * 24 * 60 * 60 * 1000)
    await database.db
      .update(assetsTable)
      .set({ deletedAt: expiredAt })
      .where(eq(assetsTable.id, created.id))
    const pastRetention = await app.request(`/v1/assets/${created.id}/restore`, {
      method: 'POST',
      headers: deleteAuth,
    })
    expect(pastRetention.status).toBe(409)

    // Restoring an asset of a deleted document -> 409 Conflict
    await app.request(`/v1/documents/${docId}/assets/logo.png`, {
      method: 'DELETE',
      headers: deleteAuth,
    })
    const liveIds = (await (
      await app.request(`/v1/documents/${docId}/assets?include_deleted=true&only_deleted=true`, {
        headers: deleteAuth,
      })
    ).json()) as AssetList
    const freshDeleted = liveIds.assets.find((a) => a.name === 'logo.png') as AssetView
    await app.request(`/v1/documents/${docId}`, { method: 'DELETE', headers: alice })
    const docDeletedRestore = await app.request(`/v1/assets/${freshDeleted.id}/restore`, {
      method: 'POST',
      headers: deleteAuth,
    })
    expect(docDeletedRestore.status).toBe(409)
  })

  test('resolves asset links, tracks referenced state, rewrites ?links=resolved and keeps sibling-document precedence exact', async () => {
    // Sibling PDF document with the same basename `spec.pdf` to verify asset-first precedence (architecture.md 6.4).
    const siblingForm = new FormData()
    siblingForm.set('path', 'applications/checkout/prd/spec.pdf')
    siblingForm.set(
      'header',
      JSON.stringify({
        title: 'Sibling PDF spec',
        type: 'prd',
        collection: 'applications/checkout',
        owners: ['payments-platform'],
        prd: { priority: 'P1' },
      }),
    )
    siblingForm.set('file', new File([pdfFile()], 'spec.pdf'))
    const siblingRes = await app.request('/v1/documents', {
      method: 'POST',
      headers: alice,
      body: siblingForm,
    })
    expect(siblingRes.status).toBe(201)
    const siblingId = ((await siblingRes.json()) as { document: { id: string } }).document.id

    const docBody = docMarkdown(
      'Asset Links Doc',
      [
        '# Diagrams',
        '',
        'Before upload: ![Flow](flow.png) and [Diagram](./diagram.svg#layer1) and <img src="flow.png"> and ![[diagram.svg]].',
        '',
        'Precedence check: [Spec](spec.pdf#page=2).',
      ].join('\n'),
    )
    const docId = await createDoc('applications/checkout/prd/asset-links.md', docBody)

    // Upload `flow.png` and unused `unused.txt` BEFORE indexing.
    const beforeIndexForm = new FormData()
    beforeIndexForm.append('files', new File([PNG_V1], 'flow.png'))
    beforeIndexForm.append('files', new File(['unused\n'], 'unused.txt'))
    const beforeUploaded = (await (
      await app.request(`/v1/documents/${docId}/assets`, {
        method: 'POST',
        headers: alice,
        body: beforeIndexForm,
      })
    ).json()) as { assets: AssetView[] }
    const flowAsset = beforeUploaded.assets.find((a) => a.name === 'flow.png') as AssetView

    // Index the document: `flow.png` resolves to asset, `diagram.svg` unresolved, `spec.pdf` resolves to sibling document.
    await runJobs()

    const linksAfterIndex = (await (
      await app.request(`/v1/documents/${docId}/links`, { headers: readOnlyAuth })
    ).json()) as DocumentLinksView
    expect(
      linksAfterIndex.links.map((l) => [
        l.raw_target,
        l.resolved_asset_name,
        l.resolved_document_id,
      ]),
    ).toEqual([
      ['flow.png', 'flow.png', null],
      ['./diagram.svg#layer1', null, null],
      ['flow.png', 'flow.png', null],
      ['diagram.svg', null, null],
      ['spec.pdf#page=2', null, siblingId],
    ])

    // Now upload `diagram.svg` and `spec.pdf` AFTER indexing -> synchronous link sync updates document_links immediately!
    const afterIndexForm = new FormData()
    afterIndexForm.append('files', new File([SVG_V1], 'diagram.svg'))
    afterIndexForm.append('files', new File([pdfFile()], 'spec.pdf'))
    const afterUploaded = (await (
      await app.request(`/v1/documents/${docId}/assets`, {
        method: 'POST',
        headers: alice,
        body: afterIndexForm,
      })
    ).json()) as { assets: AssetView[] }
    expect(afterUploaded.assets.map((a) => [a.name, a.referenced])).toEqual([
      ['diagram.svg', true],
      ['spec.pdf', true],
    ])

    // GET /assets reports referenced: true for used assets and false for unused.txt
    const list1 = (await (
      await app.request(`/v1/documents/${docId}/assets`, { headers: readOnlyAuth })
    ).json()) as AssetList
    expect(list1.assets.map((a) => [a.name, a.referenced])).toEqual([
      ['diagram.svg', true],
      ['flow.png', true],
      ['spec.pdf', true],
      ['unused.txt', false],
    ])

    // GET /content (default original) is byte-identical; ?links=resolved rewrites ALL asset links to absolute API URLs!
    const originalContent = await (
      await app.request(`/v1/documents/${docId}/content`, { headers: readOnlyAuth })
    ).text()
    expect(originalContent).toContain('![Flow](flow.png)')
    expect(originalContent).toContain('[Diagram](./diagram.svg#layer1)')
    expect(originalContent).toContain('[Spec](spec.pdf#page=2)')

    const resolvedRes = await app.request(`/v1/documents/${docId}/content?links=resolved`, {
      headers: readOnlyAuth,
    })
    expect(resolvedRes.status).toBe(200)
    const resolvedText = await resolvedRes.text()
    expect(resolvedRes.headers.get('Content-Length')).toBe(
      String(new TextEncoder().encode(resolvedText).byteLength),
    )
    expect(resolvedText).toContain(`![Flow](${PUBLIC_BASE}/v1/documents/${docId}/assets/flow.png)`)
    expect(resolvedText).toContain(
      `[Diagram](${PUBLIC_BASE}/v1/documents/${docId}/assets/diagram.svg#layer1)`,
    )
    expect(resolvedText).toContain(
      `<img src="${PUBLIC_BASE}/v1/documents/${docId}/assets/flow.png">`,
    )
    expect(resolvedText).toContain(`![[${PUBLIC_BASE}/v1/documents/${docId}/assets/diagram.svg]]`)
    // Asset `spec.pdf` beats sibling document `spec.pdf`
    expect(resolvedText).toContain(
      `[Spec](${PUBLIC_BASE}/v1/documents/${docId}/assets/spec.pdf#page=2)`,
    )

    // The document id in a rewritten asset URL is the document's own, whatever case the caller wrote it in, as `/links` gives it. Before the review of R1.12 it was the caller's.
    const byUpperId = await app.request(
      `/v1/documents/${docId.toUpperCase()}/content?links=resolved`,
      {
        headers: readOnlyAuth,
      },
    )
    expect(byUpperId.status).toBe(200)
    expect(await byUpperId.text()).toContain(
      `![Flow](${PUBLIC_BASE}/v1/documents/${docId}/assets/flow.png)`,
    )

    // Delete `spec.pdf` asset -> link immediately falls back to sibling document `spec.pdf`!
    await app.request(`/v1/documents/${docId}/assets/spec.pdf`, {
      method: 'DELETE',
      headers: alice,
    })
    const afterDeleteSpec = await (
      await app.request(`/v1/documents/${docId}/content?links=resolved`, { headers: readOnlyAuth })
    ).text()
    expect(afterDeleteSpec).toContain(`[Spec](${PUBLIC_BASE}/v1/documents/${siblingId}#page=2)`)

    // Delete `flow.png` -> immediately stops rewriting; restore -> rewrites again!
    await app.request(`/v1/documents/${docId}/assets/flow.png`, {
      method: 'DELETE',
      headers: alice,
    })
    const afterDeleteFlow = await (
      await app.request(`/v1/documents/${docId}/content?links=resolved`, { headers: readOnlyAuth })
    ).text()
    expect(afterDeleteFlow).toContain('![Flow](flow.png)')

    await app.request(`/v1/assets/${flowAsset.id}/restore`, { method: 'POST', headers: alice })
    const afterRestoreFlow = await (
      await app.request(`/v1/documents/${docId}/content?links=resolved`, { headers: readOnlyAuth })
    ).text()
    expect(afterRestoreFlow).toContain(
      `![Flow](${PUBLIC_BASE}/v1/documents/${docId}/assets/flow.png)`,
    )

    // Rename `flow.png` -> `payment-flow.png`: old link no longer resolves, referenced becomes false
    const renamedRes = await app.request(`/v1/documents/${docId}/assets/flow.png`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'payment-flow.png' }),
    })
    expect(renamedRes.status).toBe(200)
    expect(((await renamedRes.json()) as { asset: AssetView }).asset.referenced).toBe(false)
    const afterRename = await (
      await app.request(`/v1/documents/${docId}/content?links=resolved`, { headers: readOnlyAuth })
    ).text()
    expect(afterRename).toContain('![Flow](flow.png)')

    // The Location of an upload and of a rename gives the document's own id too, whatever case the
    // caller wrote it in, as the document routes do. Before the second review of R1.12 it was the caller's.
    const notesForm = new FormData()
    notesForm.append('file', new File(['notes\n'], 'notes.txt'))
    const notesUploaded = await app.request(`/v1/documents/${docId.toUpperCase()}/assets`, {
      method: 'POST',
      headers: alice,
      body: notesForm,
    })
    expect(notesUploaded.status).toBe(201)
    expect(notesUploaded.headers.get('Location')).toBe(`/v1/documents/${docId}/assets/notes.txt`)
    const notesRenamed = await app.request(
      `/v1/documents/${docId.toUpperCase()}/assets/notes.txt`,
      {
        method: 'PATCH',
        headers: { ...alice, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'meeting-notes.txt' }),
      },
    )
    expect(notesRenamed.status).toBe(200)
    expect(notesRenamed.headers.get('Location')).toBe(
      `/v1/documents/${docId}/assets/meeting-notes.txt`,
    )
  })

  test('enforces multi-file asset body limits independently of document limits and handles concurrent upload races cleanly', async () => {
    const docId = await createDoc(
      'applications/checkout/prd/asset-limits.md',
      docMarkdown('Asset Limits', 'Limits test.'),
    )

    // 3 files x 180 KiB = 540 KiB > requestBodyLimit(1024) (~134 KiB)
    // but each <= 200 KiB and total <= assetUploadBodyLimit(200 KiB) (~928 KiB).
    expect(3 * 180 * 1024).toBeGreaterThan(requestBodyLimit(1024))
    expect(3 * 180 * 1024).toBeLessThan(assetUploadBodyLimit(200 * 1024))
    const multiForm = new FormData()
    multiForm.append('files', new File(['a'.repeat(180 * 1024)], 'part1.txt'))
    multiForm.append('files', new File(['b'.repeat(180 * 1024)], 'part2.txt'))
    multiForm.append('files', new File(['c'.repeat(180 * 1024)], 'part3.txt'))
    const okMulti = await smallLimitsApp.request(`/v1/documents/${docId}/assets`, {
      method: 'POST',
      headers: alice,
      body: multiForm,
    })
    expect(okMulti.status).toBe(201)

    // Single file above 200 KiB -> 413
    const overOne = new FormData()
    overOne.append('file', new File(['d'.repeat(200 * 1024 + 1)], 'too-big.txt'))
    expect(
      (
        await smallLimitsApp.request(`/v1/documents/${docId}/assets`, {
          method: 'POST',
          headers: alice,
          body: overOne,
        })
      ).status,
    ).toBe(413)

    // Concurrent uploads of the same name: one 201 and one 409, never 500
    const uploadRace = () => {
      const f = new FormData()
      f.append('file', new File([PNG_V1], 'race.png'))
      return app.request(`/v1/documents/${docId}/assets`, {
        method: 'POST',
        headers: alice,
        body: f,
      })
    }
    const [r1, r2] = await Promise.all([uploadRace(), uploadRace()])
    expect([r1.status, r2.status].sort()).toEqual([201, 409])

    // Rename no-op, conflict, disallowed extension, and 404 on missing doc/asset/version
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/race.png`, {
          method: 'PATCH',
          headers: { ...alice, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'race.png' }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/race.png`, {
          method: 'PATCH',
          headers: { ...alice, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'race.svg' }),
        })
      ).status,
    ).toBe(422)
    const upOther = new FormData()
    upOther.append('file', new File([PNG_V2], 'taken.png'))
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets`, {
          method: 'POST',
          headers: alice,
          body: upOther,
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/race.png`, {
          method: 'PATCH',
          headers: { ...alice, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'taken.png' }),
        })
      ).status,
    ).toBe(409)

    const missingId = '01950000-0000-7000-8000-ffffffffffff'
    expect(
      (await app.request(`/v1/documents/${missingId}/assets`, { headers: readOnlyAuth })).status,
    ).toBe(404)
    expect(
      (await app.request(`/v1/documents/${missingId}/assets/race.png`, { headers: readOnlyAuth }))
        .status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${missingId}/assets/race.png/versions`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${missingId}/assets/race.png/versions/1`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/race.png/versions/99`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/missing.png/versions`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/missing.png/versions/1`, {
          headers: readOnlyAuth,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/missing.png`, {
          method: 'DELETE',
          headers: deleteAuth,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/assets/${missingId}/restore`, {
          method: 'POST',
          headers: deleteAuth,
        })
      ).status,
    ).toBe(404)
    // Include both live and deleted in one list call
    await app.request(`/v1/documents/${docId}/assets/race.png`, {
      method: 'DELETE',
      headers: deleteAuth,
    })
    const allList = (await (
      await app.request(`/v1/documents/${docId}/assets?include_deleted=true`, {
        headers: deleteAuth,
      })
    ).json()) as AssetList
    expect(allList.assets.some((a) => a.name === 'race.png' && a.deleted_at !== null)).toBe(true)
    expect(allList.assets.some((a) => a.name === 'taken.png' && a.deleted_at === null)).toBe(true)
    // Restore with incompatible replacement name -> 422
    const delRace = allList.assets.find((a) => a.name === 'race.png') as AssetView
    expect(
      (
        await app.request(`/v1/assets/${delRace.id}/restore`, {
          method: 'POST',
          headers: { ...deleteAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'bad.svg' }),
        })
      ).status,
    ).toBe(422)
    // Replace with disallowed bytes -> 422
    const badReplace = new FormData()
    badReplace.append('file', new File([hostileFiles.elf()], 'taken.png'))
    expect(
      (
        await app.request(`/v1/documents/${docId}/assets/taken.png`, {
          method: 'PATCH',
          headers: alice,
          body: badReplace,
        })
      ).status,
    ).toBe(422)
  })

  test('accepts the SVG export of draw.io, whose HTML labels name the XHTML namespace, and still refuses a root that lives in it', async () => {
    const docId = await createDoc(
      'applications/checkout/prd/drawio.md',
      docMarkdown('Draw.io', '![Service](service.svg)'),
    )
    const xhtml = 'http://www.w3.org/1999/xhtml'
    // What draw.io writes for a diagram with an HTML label.
    const exported = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="181" height="61"><g><foreignObject width="100%" height="100%"><div xmlns="${xhtml}" style="display: flex">Checkout service</div></foreignObject></g><rect width="10" height="10"/></svg>`
    // Before the second review of R1.12 this was 422, "contains HTML or XHTML content".
    const form = new FormData()
    form.append('file', new File([exported], 'service.svg'))
    const res = await app.request(`/v1/documents/${docId}/assets`, {
      method: 'POST',
      headers: alice,
      body: form,
    })
    expect(res.status, await res.clone().text()).toBe(201)
    expect(((await res.json()) as { assets: AssetView[] }).assets[0]?.content_type).toBe(
      'image/svg+xml',
    )

    // It is an SVG like any other: the reference of the document resolves to it, and it
    // downloads as an attachment under the sandboxing policy.
    await runJobs()
    const listed = (await (
      await app.request(`/v1/documents/${docId}/assets`, { headers: alice })
    ).json()) as AssetList
    expect(listed.assets.map((a) => [a.name, a.referenced])).toEqual([['service.svg', true]])
    const downloaded = await app.request(`/v1/documents/${docId}/assets/service.svg`, {
      headers: readOnlyAuth,
    })
    expect(downloaded.status).toBe(200)
    expect(downloaded.headers.get('Content-Type')).toBe('image/svg+xml')
    expect(downloaded.headers.get('Content-Disposition')).toBe('attachment; filename="service.svg"')
    expect(downloaded.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(downloaded.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(await downloaded.text()).toBe(exported)

    // An SVG whose root itself lives in the namespace is refused as before.
    const page = new FormData()
    page.append(
      'file',
      new File([`<svg xmlns="${xhtml}"><script>alert(1)</script></svg>`], 'page.svg'),
    )
    const refused = await app.request(`/v1/documents/${docId}/assets`, {
      method: 'POST',
      headers: alice,
      body: page,
    })
    expect(refused.status).toBe(422)
  })

  test('accepts the file of a diagram of draw.io whose table label names the XHTML namespace, and an XML feed that names it beside its root', async () => {
    const docId = await createDoc(
      'applications/checkout/prd/diagram.md',
      docMarkdown('Diagram', '[The table of the service](service.drawio), [the feed](feed.xml)'),
    )
    const xhtml = 'http://www.w3.org/1999/xhtml'
    // What draw.io keeps for a diagram with a table, uncompressed: the label of the object, in the namespace.
    const native = `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="app.diagrams.net">
  <diagram id="d1" name="Page-1">
    <mxGraphModel pageWidth="850" pageHeight="1100">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <UserObject label="&lt;table xmlns=&quot;${xhtml}&quot; cellspacing=&quot;0&quot; style=&quot;font-size: 11px&quot;&gt;&lt;tr&gt;&lt;td&gt;Checkout flow&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;" id="2">
          <mxGeometry x="40" y="40" width="160" height="80" as="geometry" />
        </UserObject>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`
    // Before the third review of R1.12 both were 422, "contains HTML or XHTML content": the
    // namespace was read anywhere in the first 8 KiB of a file whose root is none of a page's.
    const form = new FormData()
    form.append('file', new File([native], 'service.drawio'))
    form.append(
      'file',
      new File(
        [
          `<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n  <entry>\n    <content type="xhtml"><div xmlns="${xhtml}"><p>Checkout</p></div></content>\n  </entry>\n</feed>\n`,
        ],
        'feed.xml',
      ),
    )
    const res = await app.request(`/v1/documents/${docId}/assets`, {
      method: 'POST',
      headers: alice,
      body: form,
    })
    expect(res.status, await res.clone().text()).toBe(201)
    const uploaded = (await res.json()) as { assets: AssetView[] }
    expect(uploaded.assets.map((a) => [a.name, a.content_type])).toEqual([
      ['service.drawio', 'application/xml'],
      ['feed.xml', 'application/xml'],
    ])

    // They are XML like any other: the references of the document resolve to them, and they
    // download as attachments under the sandboxing policy.
    await runJobs()
    const listed = (await (
      await app.request(`/v1/documents/${docId}/assets`, { headers: alice })
    ).json()) as AssetList
    expect(listed.assets.map((a) => [a.name, a.referenced])).toEqual([
      ['feed.xml', true],
      ['service.drawio', true],
    ])
    const downloaded = await app.request(`/v1/documents/${docId}/assets/service.drawio`, {
      headers: readOnlyAuth,
    })
    expect(downloaded.status).toBe(200)
    expect(downloaded.headers.get('Content-Type')).toBe('application/xml')
    expect(downloaded.headers.get('Content-Disposition')).toBe(
      'attachment; filename="service.drawio"',
    )
    expect(downloaded.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(await downloaded.text()).toBe(native)
  })

  test('re-resolves the links of a document in one statement for every group of links that resolve alike', async () => {
    // An application whose every statement is recorded, built as `app` is.
    const statements: string[] = []
    const counted = countingDatabase(pgContainer.getConnectionUri(), logger, statements)
    const countedAssets = createAssetService({
      database: counted,
      blobs,
      assetBytes: ASSET_BYTES,
      retentionDeletedDays: RETENTION_DELETED_DAYS,
      logger,
    })
    const countedApp = createApp({
      role: 'all',
      logger,
      readiness: { check: async () => READY },
      auth: createAuthService({ database: counted, logger }),
      collections: createCollectionService({ database: counted }),
      documents: createDocumentService({
        database: counted,
        blobs,
        documentBytes: DOCUMENT_BYTES,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        publicBaseUrl: PUBLIC_BASE,
        logger,
      }),
      assets: countedAssets,
      jobs: createJobService({ database: counted }),
      search: createSearchService({ database: counted }),
      audit: createAuditService({ database: counted }),
      verifyPassword: (name, password) => name === 'alice' && password === 'alice-password',
      documentBytes: DOCUMENT_BYTES,
      assetBytes: ASSET_BYTES,
      publicBaseUrl: PUBLIC_BASE,
    })
    const countedDoc = async (path: string, body: string[]): Promise<string> => {
      const res = await countedApp.request('/v1/documents', {
        method: 'POST',
        headers: { ...alice, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content: docMarkdown(path, body.join('\n')) }),
      })
      expect(res.status, await res.clone().text()).toBe(201)
      return ((await res.json()) as { document: { id: string } }).document.id
    }
    const countedJobs = async () => {
      const worker = createWorker({
        database: counted,
        blobs,
        derive,
        logger,
        limits: { timeoutMs: 30_000, memoryLimitBytes: 1024 * 1024 * 1024 },
      })
      await worker.run({ untilEmpty: true })
    }
    const uploadTo = async (documentId: string, name: string): Promise<void> => {
      const form = new FormData()
      form.append('file', new File([PNG_V1], name))
      const res = await countedApp.request(`/v1/documents/${documentId}/assets`, {
        method: 'POST',
        headers: alice,
        body: form,
      })
      expect(res.status, await res.clone().text()).toBe(201)
    }
    /** How many statements changed the links of a document since the count was last reset. */
    const linkUpdates = () =>
      statements.filter((text) => text.startsWith('update "document_links"')).length

    // Five references to `logo.png` and two to `other.png`, neither resolved until its asset exists.
    const docId = await countedDoc('applications/checkout/prd/link-sync.md', [
      '# Links',
      '',
      ...Array.from({ length: 5 }, () => '![Logo](logo.png)'),
      ...Array.from({ length: 2 }, () => '![Other](other.png)'),
    ])
    await countedJobs()

    statements.length = 0
    await uploadTo(docId, 'logo.png')
    // Before the second review of R1.12 this was five: a statement for each link that changed.
    expect(linkUpdates()).toBe(1)
    statements.length = 0
    await uploadTo(docId, 'other.png')
    expect(linkUpdates()).toBe(1)

    // A rename changes the five again, in one statement, and every link answers as it should.
    statements.length = 0
    const renamed = await countedApp.request(`/v1/documents/${docId}/assets/logo.png`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'brand.png' }),
    })
    expect(renamed.status).toBe(200)
    expect(linkUpdates()).toBe(1)
    const links = (await (
      await countedApp.request(`/v1/documents/${docId}/links`, { headers: alice })
    ).json()) as DocumentLinksView
    expect(links.links.map((link) => [link.raw_target, link.resolved_asset_name])).toEqual([
      ['logo.png', null],
      ['logo.png', null],
      ['logo.png', null],
      ['logo.png', null],
      ['logo.png', null],
      ['other.png', 'other.png'],
      ['other.png', 'other.png'],
    ])

    // A group of more than a thousand links is written in batches of a thousand.
    const manyId = await countedDoc('applications/checkout/prd/link-sync-many.md', [
      '# Many',
      '',
      ...Array.from({ length: 1050 }, () => '![Big](big.png)'),
    ])
    await countedJobs()
    statements.length = 0
    await uploadTo(manyId, 'big.png')
    expect(linkUpdates()).toBe(2)
    await counted.close()
  }, 60_000)
})

/**
 * The same database, with every statement the store receives appended to
 * `statements`. Every statement, in a transaction or not, is sent through a
 * client of the pool, so each client's `query` is read as the pool connects
 * it: once per statement, and whatever its arguments, which are handed on.
 */
function countingDatabase(
  connectionString: string,
  logger: Logger,
  statements: string[],
): Database {
  const database = createDatabase(connectionString, logger)
  database.pool.on('connect', (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown
    client.query = ((...args: unknown[]) => {
      const text =
        typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | null)?.text
      if (text !== undefined) statements.push(text)
      return query(...args)
    }) as typeof client.query
  })
  return database
}
