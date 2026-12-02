import { describe, expect, test } from 'bun:test'
import { assetUploadBodyLimit, MAX_ASSETS_PER_UPLOAD } from '../../src/domain/assets'
import { requestBodyLimit } from '../../src/domain/documents'
import { createTestApp, HUMANS } from '../helpers/app'
import { anAsset } from '../helpers/asset'
import { basicCredentials } from '../helpers/auth'
import { hostileFiles } from '../helpers/binary-files'

const alice = { Authorization: basicCredentials('alice', HUMANS.alice) }
const DOC_ID = '01950000-0000-7000-8000-000000000099'
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 2, 0, 0, 0,
])
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>\n'
const SVG_V2 = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="6"/></svg>\n'

describe('asset routes (unit)', () => {
  test('enforces scopes across read, write, delete and include_deleted', async () => {
    const { app, auth, assets } = createTestApp()
    const readOnly = auth.add('reader', ['docs:read']).token
    const assetWriter = auth.add('uploader', ['assets:write']).token
    const seeded = assets.add(anAsset(DOC_ID, { name: 'diagram.svg' }))

    expect((await app.request(`/v1/documents/${DOC_ID}/assets`)).status).toBe(401)
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets`, {
          headers: { Authorization: `Bearer ${assetWriter}` },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets?include_deleted=true`, {
          headers: { Authorization: `Bearer ${readOnly}` },
        })
      ).status,
    ).toBe(403)
    // only_deleted=true also requires docs:delete before query validation.
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets?only_deleted=true`, {
          headers: { Authorization: `Bearer ${readOnly}` },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${readOnly}` },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/diagram.svg`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${assetWriter}` },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request(`/v1/assets/${seeded.view.id}/restore`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${assetWriter}` },
        })
      ).status,
    ).toBe(403)
  })

  test('uploads single and multiple assets and validates multipart errors', async () => {
    const { app } = createTestApp()

    // Non-multipart -> 415
    const wrongType = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(wrongType.status).toBe(415)

    // Malformed multipart -> 400
    const broken = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'multipart/form-data; boundary=abc' },
      body: 'not-multipart',
    })
    expect(broken.status).toBe(400)

    // Unknown part + text part -> 400
    const unknownPart = new FormData()
    unknownPart.append('extra', 'hi')
    unknownPart.append('file', 'plain text not file')
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets`, {
          method: 'POST',
          headers: alice,
          body: unknownPart,
        })
      ).status,
    ).toBe(400)

    // Empty upload -> 400
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets`, {
          method: 'POST',
          headers: alice,
          body: new FormData(),
        })
      ).status,
    ).toBe(400)

    // Too many files -> 400
    const tooMany = new FormData()
    for (let i = 0; i <= MAX_ASSETS_PER_UPLOAD; i++) {
      tooMany.append('files', new File([PNG_BYTES], `img-${i}.png`))
    }
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets`, {
          method: 'POST',
          headers: alice,
          body: tooMany,
        })
      ).status,
    ).toBe(400)

    // Path traversal filename and duplicate name in batch -> 400
    const badNames = new FormData()
    badNames.append('files', new File([PNG_BYTES], '../evil.png'))
    badNames.append('files', new File([PNG_BYTES], 'good.png'))
    badNames.append('files', new File([PNG_BYTES], 'good.png'))
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets`, {
          method: 'POST',
          headers: alice,
          body: badNames,
        })
      ).status,
    ).toBe(400)

    // A part whose filename is empty is refused by name. Bun gives its File no `name`, where the
    // DOM says `""`; before the second review of R1.12 the answer read `"undefined" Invalid input:
    // expected string, received undefined`.
    const nameless = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'multipart/form-data; boundary=nameless-boundary' },
      body: [
        '--nameless-boundary',
        'Content-Disposition: form-data; name="file"; filename=""',
        'Content-Type: text/plain',
        '',
        'hello',
        '--nameless-boundary--',
        '',
      ].join('\r\n'),
    })
    expect(nameless.status).toBe(400)
    // Both rules of a name answer an empty one: its length and its pattern.
    expect(((await nameless.json()) as { errors: unknown[] }).errors).toEqual([
      { path: 'body.file', message: '"" is empty' },
      {
        path: 'body.file',
        message:
          '"" is not a valid asset name. Use a basename of letters, digits, ".", "_" and "-", starting with a letter or a digit (no slashes or spaces)',
      },
    ])

    // Single file upload returns 201 with item Location and ETag
    const one = new FormData()
    one.append('file', new File([PNG_BYTES], 'flow.png'))
    const createdOne = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: alice,
      body: one,
    })
    expect(createdOne.status).toBe(201)
    expect(createdOne.headers.get('Location')).toBe(`/v1/documents/${DOC_ID}/assets/flow.png`)
    expect(createdOne.headers.get('ETag')).toMatch(/^"[0-9a-f-]+-v1"$/)

    // Multi-file upload returns 201 with collection Location
    const two = new FormData()
    two.append('files', new File([SVG_TEXT], 'arch.svg'))
    two.append('files', new File(['hello\n'], 'notes.txt'))
    const createdTwo = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: alice,
      body: two,
    })
    expect(createdTwo.status).toBe(201)
    expect(createdTwo.headers.get('Location')).toBe(`/v1/documents/${DOC_ID}/assets`)

    // Executable and HTML rejected with 422
    const hostile = new FormData()
    hostile.append('files', new File([hostileFiles.elf()], 'diagram.png'))
    hostile.append('files', new File(['<!DOCTYPE html><html><script/></html>'], 'doc.txt'))
    const rejected = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: alice,
      body: hostile,
    })
    expect(rejected.status).toBe(422)
    const problem = (await rejected.json()) as { errors: { path: string }[] }
    expect(problem.errors).toHaveLength(2)
  })

  test('applies asset upload body limit independently from the smaller document body limit', async () => {
    // Document limit is tiny (1 KiB -> requestBodyLimit ~134 KiB); asset limit is 200 KiB.
    const documentBytes = 1024
    const assetBytes = 200 * 1024
    const { app } = createTestApp({ documentBytes, assetBytes })

    // A 180 KiB valid text asset exceeds requestBodyLimit(documentBytes) (~134 KiB)
    // but fits within assetBytes (200 KiB) and assetUploadBodyLimit(assetBytes).
    const payload = 'a'.repeat(180 * 1024)
    expect(payload.length).toBeGreaterThan(requestBodyLimit(documentBytes))
    const form = new FormData()
    form.append('file', new File([payload], 'big.txt'))
    const ok = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: alice,
      body: form,
    })
    expect(ok.status).toBe(201)

    // Single file above assetBytes -> 413
    const tooBigFile = new FormData()
    tooBigFile.append('file', new File(['b'.repeat(assetBytes + 1)], 'oversize.txt'))
    const fileTooLarge = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: alice,
      body: tooBigFile,
    })
    expect(fileTooLarge.status).toBe(413)

    // Multipart request body exceeding assetUploadBodyLimit -> 413 before parsing
    const bodyLimit = assetUploadBodyLimit(assetBytes)
    const bodyTooLarge = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: {
        ...alice,
        'Content-Type': 'multipart/form-data; boundary=xyz',
        'Content-Length': String(bodyLimit + 10),
      },
      body: 'x',
    })
    expect(bodyTooLarge.status).toBe(413)

    // Non-asset routes still keep the smaller document body limit
    const docTooLarge = await app.request('/v1/documents', {
      method: 'POST',
      headers: {
        ...alice,
        'Content-Type': 'application/json',
        'Content-Length': String(requestBodyLimit(documentBytes) + 10),
      },
      body: '{}',
    })
    expect(docTooLarge.status).toBe(413)
  })

  test('downloads inline raster images, attachment SVGs, replaces/renames, versions, deletes and restores', async () => {
    const { app, assets } = createTestApp({ assetBytes: 1024 })
    const png = assets.add(
      anAsset(DOC_ID, { name: 'flow.png', content_type: 'image/png' }, PNG_BYTES),
    )
    const svg = assets.add(
      anAsset(
        DOC_ID,
        { name: 'arch.svg', content_type: 'image/svg+xml' },
        new TextEncoder().encode(SVG_TEXT),
      ),
    )

    // Download PNG: inline with security headers
    const getPng = await app.request(`/v1/documents/${DOC_ID}/assets/flow.png`, { headers: alice })
    expect(getPng.status).toBe(200)
    expect(getPng.headers.get('Content-Type')).toBe('image/png')
    expect(getPng.headers.get('Content-Disposition')).toBeNull()
    expect(getPng.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(getPng.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(getPng.headers.get('ETag')).toBe(`"${png.view.id}-v1"`)

    // Download SVG: attachment + sandbox
    const getSvg = await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, { headers: alice })
    expect(getSvg.status).toBe(200)
    expect(getSvg.headers.get('Content-Type')).toBe('image/svg+xml')
    expect(getSvg.headers.get('Content-Disposition')).toBe('attachment; filename="arch.svg"')
    expect(getSvg.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(getSvg.headers.get('X-Content-Type-Options')).toBe('nosniff')

    // Missing asset -> 404
    expect(
      (await app.request(`/v1/documents/${DOC_ID}/assets/missing.png`, { headers: alice })).status,
    ).toBe(404)

    // PATCH replace validation errors (unknown part, missing file, duplicate file, text file, oversize, 415)
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
          method: 'PATCH',
          headers: { ...alice, 'Content-Type': 'text/plain' },
          body: 'hi',
        })
      ).status,
    ).toBe(415)
    const badReplace1 = new FormData()
    badReplace1.append('other', 'x')
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
          method: 'PATCH',
          headers: alice,
          body: badReplace1,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
          method: 'PATCH',
          headers: alice,
          body: new FormData(),
        })
      ).status,
    ).toBe(400)
    const dupReplace = new FormData()
    dupReplace.append('file', new File([SVG_V2], 'arch.svg'))
    dupReplace.append('file', new File([SVG_V2], 'arch.svg'))
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
          method: 'PATCH',
          headers: alice,
          body: dupReplace,
        })
      ).status,
    ).toBe(400)
    const textReplace = new FormData()
    textReplace.append('file', 'not a file')
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
          method: 'PATCH',
          headers: alice,
          body: textReplace,
        })
      ).status,
    ).toBe(400)
    const oversizeReplace = new FormData()
    oversizeReplace.append('file', new File(['a'.repeat(2000)], 'arch.svg'))
    expect(
      (
        await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
          method: 'PATCH',
          headers: alice,
          body: oversizeReplace,
        })
      ).status,
    ).toBe(413)

    // Replace SVG -> v2
    const okReplace = new FormData()
    okReplace.append('file', new File([SVG_V2], 'arch.svg'))
    const replaced = await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
      method: 'PATCH',
      headers: { ...alice, 'If-Match': `"${svg.view.id}-v1"` },
      body: okReplace,
    })
    expect(replaced.status).toBe(200)
    expect(replaced.headers.get('ETag')).toBe(`"${svg.view.id}-v2"`)

    // List versions & download v1
    const versions = await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg/versions?limit=1`, {
      headers: alice,
    })
    expect(versions.status).toBe(200)
    const vBody = (await versions.json()) as {
      current_version: number
      versions: { version: number }[]
      next_cursor: string | null
    }
    expect(vBody.current_version).toBe(2)
    expect(vBody.versions.map((v) => v.version)).toEqual([2])
    expect(vBody.next_cursor).not.toBeNull()

    const v1 = await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg/versions/1`, {
      headers: alice,
    })
    expect(v1.status).toBe(200)
    expect(await v1.text()).toBe(SVG_TEXT)
    expect(v1.headers.get('ETag')).toBe(`"${svg.view.id}-v1"`)
    expect(
      (await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg/versions/99`, { headers: alice }))
        .status,
    ).toBe(404)

    // JSON rename
    const renamed = await app.request(`/v1/documents/${DOC_ID}/assets/arch.svg`, {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'architecture.svg' }),
    })
    expect(renamed.status).toBe(200)
    expect(renamed.headers.get('Location')).toBe(`/v1/documents/${DOC_ID}/assets/architecture.svg`)

    // Delete & restore with empty body (no Content-Type) and with replacement name
    const del = await app.request(`/v1/documents/${DOC_ID}/assets/architecture.svg`, {
      method: 'DELETE',
      headers: alice,
    })
    expect(del.status).toBe(204)

    const restoreEmpty = await app.request(`/v1/assets/${svg.view.id}/restore`, {
      method: 'POST',
      headers: alice,
    })
    expect(restoreEmpty.status).toBe(200)
    expect(restoreEmpty.headers.get('Location')).toBe(
      `/v1/documents/${DOC_ID}/assets/architecture.svg`,
    )

    // Delete again and restore with JSON body
    await app.request(`/v1/documents/${DOC_ID}/assets/architecture.svg`, {
      method: 'DELETE',
      headers: alice,
    })
    const restoreRenamed = await app.request(`/v1/assets/${svg.view.id}/restore`, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'arch-restored.svg' }),
    })
    expect(restoreRenamed.status).toBe(200)
    expect(restoreRenamed.headers.get('Location')).toBe(
      `/v1/documents/${DOC_ID}/assets/arch-restored.svg`,
    )
  })

  test('gives an upload and a replacement a timeout of their own, longer than that of an ordinary request', async () => {
    // Here an ordinary request is answered 503 after 60 ms, an upload or a replacement after 5 s.
    const { app, assets } = createTestApp({ requestTimeoutMs: 60, assetBodyTimeoutMs: 5_000 })

    /** A body that arrives in two halves, 300 ms apart: past the timeout of an ordinary request. */
    const slow = (text: string): ReadableStream<Uint8Array> => {
      const bytes = new TextEncoder().encode(text)
      const half = Math.ceil(bytes.byteLength / 2)
      return new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(bytes.subarray(0, half))
          await Bun.sleep(300)
          controller.enqueue(bytes.subarray(half))
          controller.close()
        },
      })
    }
    const multipart = (content: string) =>
      [
        '--slow-boundary',
        'Content-Disposition: form-data; name="file"; filename="slow.txt"',
        'Content-Type: text/plain',
        '',
        content,
        '--slow-boundary--',
        '',
      ].join('\r\n')
    const multipartHeaders = {
      ...alice,
      'Content-Type': 'multipart/form-data; boundary=slow-boundary',
    }
    const streamed = { duplex: 'half' } as RequestInit

    // Before the review of R1.12 both were answered 503 at 60 ms, although a body of 100 MiB can hardly arrive in 30 s.
    const uploaded = await app.request(`/v1/documents/${DOC_ID}/assets`, {
      method: 'POST',
      headers: multipartHeaders,
      body: slow(multipart('a body that takes its time\n')),
      ...streamed,
    })
    expect(uploaded.status).toBe(201)
    // The replacement goes to the asset the fake service holds, which knows nothing of the upload above.
    assets.add(anAsset(DOC_ID, { name: 'slow.txt' }))
    const replaced = await app.request(`/v1/documents/${DOC_ID}/assets/slow.txt`, {
      method: 'PATCH',
      headers: multipartHeaders,
      body: slow(multipart('another body that takes its time\n')),
      ...streamed,
    })
    expect(replaced.status).toBe(200)

    // An ordinary route keeps its own timeout.
    const document = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: slow(JSON.stringify({ path: 'applications/checkout/prd/slow.md', content: '# Slow' })),
      ...streamed,
    })
    expect(document.status).toBe(503)
    expect(((await document.json()) as { type: string }).type).toBe(
      'https://blueprint.example/problems/request-timeout',
    )
  })
})
