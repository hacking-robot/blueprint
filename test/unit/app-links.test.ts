import { describe, expect, test } from 'bun:test'
import type { DocumentLinkView } from '../../src/domain/links'
import { createTestApp, HUMANS, PUBLIC_BASE_URL } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { aDocument } from '../helpers/document'

const alice = { Authorization: basicCredentials('alice', HUMANS.alice) }
const DOC_ID = '01950000-0000-7000-8000-000000000010'
const TARGET_ID = '01950000-0000-7000-8000-000000000020'

const BODY = [
  '---',
  'title: "Source"',
  'type: prd',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'prd:',
  '  priority: P1',
  '---',
  '',
  'See [target](target.md#goals).',
  '',
].join('\n')

const TARGET_START = new TextEncoder().encode(BODY).indexOf('target.md#goals'.charCodeAt(0))
const SAMPLE_LINK: DocumentLinkView = {
  ord: 1,
  kind: 'link',
  raw_target: 'target.md#goals',
  target: 'target.md#goals',
  target_kind: 'path',
  fragment: 'goals',
  resolved_document_id: TARGET_ID,
  resolved_document_path: 'applications/checkout/prd/target.md',
  resolved_document_title: 'Target',
  resolved_url: `${PUBLIC_BASE_URL}/v1/documents/${TARGET_ID}#goals`,
  start_offset: new TextEncoder().encode(BODY.slice(0, BODY.indexOf('target.md#goals'))).byteLength,
  end_offset:
    new TextEncoder().encode(BODY.slice(0, BODY.indexOf('target.md#goals'))).byteLength +
    'target.md#goals'.length,
  line: 10,
  column: 14,
}

void TARGET_START

describe('GET /v1/documents/:id/content?links=…', () => {
  test('defaults to original and forwards links=original and links=resolved with accurate Content-Length', async () => {
    const { app, documents } = createTestApp()
    documents.add({
      ...aDocument(
        { id: DOC_ID, index_status: 'indexed', indexed_revision: 1 },
        new TextEncoder().encode(BODY),
      ),
      links: [SAMPLE_LINK],
    })

    const original = await app.request(`/v1/documents/${DOC_ID}/content`, { headers: alice })
    expect(original.status).toBe(200)
    const originalText = await original.text()
    expect(originalText).toBe(BODY)
    expect(original.headers.get('Content-Length')).toBe(
      String(new TextEncoder().encode(BODY).byteLength),
    )
    expect(original.headers.get('ETag')).toBe(`"${DOC_ID}-r1"`)
    expect(original.headers.get('Cache-Control')).toBe('private, no-cache')

    const explicitOriginal = await app.request(`/v1/documents/${DOC_ID}/content?links=original`, {
      headers: alice,
    })
    expect(explicitOriginal.status).toBe(200)
    expect(await explicitOriginal.text()).toBe(BODY)

    const resolved = await app.request(`/v1/documents/${DOC_ID}/content?links=resolved`, {
      headers: alice,
    })
    expect(resolved.status).toBe(200)
    const resolvedText = await resolved.text()
    const expected = BODY.replace(
      'target.md#goals',
      `${PUBLIC_BASE_URL}/v1/documents/${TARGET_ID}#goals`,
    )
    expect(resolvedText).toBe(expected)
    expect(resolved.headers.get('Content-Length')).toBe(
      String(new TextEncoder().encode(expected).byteLength),
    )
    expect(resolved.headers.get('ETag')).toBe(`"${DOC_ID}-r1"`)
    expect(resolved.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(resolved.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(documents.calls.contentLinks).toEqual([
      { id: DOC_ID, links: undefined },
      { id: DOC_ID, links: 'original' },
      { id: DOC_ID, links: 'resolved' },
    ])
  })

  test('rejects invalid, repeated, and unknown query parameters with 400 problem details', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument({ id: DOC_ID }))

    const invalid = await app.request(`/v1/documents/${DOC_ID}/content?links=bogus`, {
      headers: alice,
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({
      status: 400,
      errors: [{ path: 'query.links' }],
    })

    const repeated = await app.request(
      `/v1/documents/${DOC_ID}/content?links=original&links=resolved`,
      { headers: alice },
    )
    expect(repeated.status).toBe(400)
    expect(await repeated.json()).toMatchObject({
      status: 400,
      errors: [{ path: 'query.links' }],
    })

    const unknown = await app.request(`/v1/documents/${DOC_ID}/content?foo=bar`, { headers: alice })
    expect(unknown.status).toBe(400)
  })

  test('preserves Content-Length over a real Bun.serve HTTP socket when links=resolved rewrites content', async () => {
    const { app, documents } = createTestApp()
    const padding = 'x'.repeat(800)
    const bigBody = `${BODY}\n${padding}\n`
    documents.add({
      ...aDocument(
        { id: DOC_ID, index_status: 'indexed', indexed_revision: 1 },
        new TextEncoder().encode(bigBody),
      ),
      links: [SAMPLE_LINK],
    })
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    try {
      const res = await fetch(
        `http://127.0.0.1:${server.port}/v1/documents/${DOC_ID}/content?links=resolved`,
        {
          headers: alice,
        },
      )
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(res.headers.get('content-length')).toBe(
        String(new TextEncoder().encode(text).byteLength),
      )
      expect(res.headers.get('transfer-encoding')).toBeNull()
    } finally {
      server.stop(true)
    }
  })
})

describe('GET /v1/documents/:id/links', () => {
  test('returns the document links with ETag and Cache-Control', async () => {
    const { app, documents, auth } = createTestApp()
    const reader = auth.add('reader', ['docs:read'])
    documents.add({
      ...aDocument(
        { id: DOC_ID, index_status: 'indexed', indexed_revision: 1 },
        new TextEncoder().encode(BODY),
      ),
      links: [SAMPLE_LINK],
    })

    const response = await app.request(`/v1/documents/${DOC_ID}/links`, {
      headers: { Authorization: `Bearer ${reader.token}` },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('ETag')).toBe(`"${DOC_ID}-r1"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(await response.json()).toEqual({
      document_id: DOC_ID,
      current_revision: 1,
      index_status: 'indexed',
      indexed_revision: 1,
      links: [SAMPLE_LINK],
    })
    expect(documents.calls.links).toEqual([DOC_ID])
  })

  test('enforces authentication, docs:read scope, UUID validation, and 404', async () => {
    const { app, auth } = createTestApp()
    const writerOnly = auth.add('writer', ['docs:write'])

    const unauth = await app.request(`/v1/documents/${DOC_ID}/links`)
    expect(unauth.status).toBe(401)

    const forbidden = await app.request(`/v1/documents/${DOC_ID}/links`, {
      headers: { Authorization: `Bearer ${writerOnly.token}` },
    })
    expect(forbidden.status).toBe(403)

    const badId = await app.request('/v1/documents/not-a-uuid/links', { headers: alice })
    expect(badId.status).toBe(400)

    const missing = await app.request(`/v1/documents/${DOC_ID}/links`, { headers: alice })
    expect(missing.status).toBe(404)
  })
})
