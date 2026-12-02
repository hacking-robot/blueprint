import { describe, expect, test } from 'bun:test'
import {
  assetEtagOf,
  assetExtensionOf,
  assetName,
  assetNameIn,
  assetReplaceBodyLimit,
  assetServingOf,
  assetUploadBodyLimit,
  listAssetsQuery,
  listAssetsQueryShowing,
  listAssetVersionsQuery,
  MAX_ASSET_NAME_LENGTH,
  renameAssetRequest,
  restoreAssetRequest,
} from '../../src/domain/assets'
import { requestBodyLimit, serverBodyLimit } from '../../src/domain/documents'
import { resolvedAssetUrl } from '../../src/domain/links'
import { detectAssetType, validateAssetRenameName } from '../../src/services/asset/detect'
import { hostileFiles, officeFile, pdfFile, plainZipFile } from '../helpers/binary-files'

const enc = (text: string) => new TextEncoder().encode(text)

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 2, 0, 0, 0,
])
const JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
])
const GIF_BYTES = enc('GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;')
const WEBP_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])
const MACHO_BYTES = Uint8Array.from([
  0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01, 0, 0, 0, 0, 2, 0, 0, 0,
])
const WASM_BYTES = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

describe('asset domain rules', () => {
  test('validates strict basenames and rejects traversal, dotfiles, spaces and control chars', () => {
    for (const valid of ['a', 'diagram.png', 'IMG_2026-12.PNG', 'v1.2_arch.svg', 'README']) {
      expect(assetName.safeParse(valid).success, valid).toBe(true)
    }
    for (const invalid of [
      '',
      '.hidden',
      '..',
      '-dash.png',
      'sub/file.png',
      'a\\b.png',
      'has space.png',
      'quote".png',
      'a\u0000b.png',
      'a\ud800b.png',
      'a'.repeat(MAX_ASSET_NAME_LENGTH + 1),
    ]) {
      expect(assetName.safeParse(invalid).success, invalid).toBe(false)
    }
  })

  test('extracts lowercase extensions and candidate asset names from link targets', () => {
    expect(assetExtensionOf('diagram.PNG')).toBe('png')
    expect(assetExtensionOf('archive.tar.gz')).toBe('gz')
    expect(assetExtensionOf('README')).toBeUndefined()
    expect(assetExtensionOf('trailing.')).toBeUndefined()

    expect(assetNameIn('diagram.png')).toBe('diagram.png')
    expect(assetNameIn('./diagram.png')).toBe('diagram.png')
    expect(assetNameIn('././diagram.png?v=2#layer1')).toBe('diagram.png')
    expect(assetNameIn('diagram%2Epng')).toBe('diagram.png')
    expect(assetNameIn('malformed%ZZ.png')).toBe('malformed%ZZ.png')
    expect(assetNameIn('/applications/checkout/diagram.png')).toBeUndefined()
    expect(assetNameIn('../diagram.png')).toBeUndefined()
    expect(assetNameIn('sub/diagram.png')).toBeUndefined()
    expect(assetNameIn('.')).toBeUndefined()
    expect(assetNameIn('..')).toBeUndefined()
    expect(assetNameIn('')).toBeUndefined()
    expect(assetNameIn('a%00b.png')).toBeUndefined()
  })

  test('computes asset body limits and server backstop above both document and asset limits', () => {
    const doc = 2 * 1024 * 1024
    const asset = 25 * 1024 * 1024
    expect(assetReplaceBodyLimit(asset)).toBe(asset + 128 * 1024)
    expect(assetUploadBodyLimit(asset)).toBe(4 * asset + 128 * 1024)
    expect(serverBodyLimit(doc, asset)).toBe(assetUploadBodyLimit(asset) + 1024 * 1024)
    expect(serverBodyLimit(doc, 1024)).toBe(64 * 1024 * 1024)
    expect(serverBodyLimit(32 * 1024 * 1024, asset)).toBe(
      requestBodyLimit(32 * 1024 * 1024) + 1024 * 1024,
    )
  })

  test('serves only the inline allowlist inline and marks SVG, XML, PDF and Office as attachments', () => {
    expect(assetServingOf('image/png', 'flow.png')).toEqual({
      contentType: 'image/png',
      disposition: undefined,
    })
    expect(assetServingOf('text/plain', 'notes.txt')).toEqual({
      contentType: 'text/plain; charset=utf-8',
      disposition: undefined,
    })
    expect(assetServingOf('application/json', 'schema.json')).toEqual({
      contentType: 'application/json',
      disposition: undefined,
    })
    expect(assetServingOf('image/svg+xml', 'arch.svg')).toEqual({
      contentType: 'image/svg+xml',
      disposition: 'attachment; filename="arch.svg"',
    })
    expect(assetServingOf('application/pdf', 'spec.pdf')).toEqual({
      contentType: 'application/pdf',
      disposition: 'attachment; filename="spec.pdf"',
    })
    expect(assetServingOf('application/xml', 'diagram.drawio')).toEqual({
      contentType: 'application/xml',
      disposition: 'attachment; filename="diagram.drawio"',
    })
  })

  test('builds ETags, resolved asset URLs and validates query/body schemas', () => {
    expect(assetEtagOf({ id: 'abc', version: 3 })).toBe('"abc-v3"')
    expect(resolvedAssetUrl('http://localhost:3000/', 'doc-1', 'flow.png', null)).toBe(
      'http://localhost:3000/v1/documents/doc-1/assets/flow.png',
    )
    expect(resolvedAssetUrl('http://localhost:3000', 'doc-1', 'spec.pdf', 'page=2')).toBe(
      'http://localhost:3000/v1/documents/doc-1/assets/spec.pdf#page=2',
    )
    expect(listAssetsQuery.safeParse({}).success).toBe(true)
    expect(
      listAssetsQuery.safeParse({ include_deleted: 'true', only_deleted: 'true' }).success,
    ).toBe(true)
    expect(listAssetsQuery.safeParse({ only_deleted: 'true' }).success).toBe(false)
    expect(
      listAssetsQueryShowing({ include_deleted: 'false', only_deleted: 'false' }).safeParse({
        only_deleted: 'true',
      }).success,
    ).toBe(false)
    expect(listAssetVersionsQuery.safeParse({ limit: '20', cursor: 'abc' }).success).toBe(true)
    expect(renameAssetRequest.safeParse({ name: 'renamed.png' }).success).toBe(true)
    expect(restoreAssetRequest.safeParse({}).success).toBe(true)
    expect(restoreAssetRequest.safeParse({ name: 'restored.png' }).success).toBe(true)
  })
})

describe('asset type detection from bytes (FR-A2)', () => {
  test('detects allowed binary formats from their magic bytes regardless of extension', async () => {
    expect(await detectAssetType(PNG_BYTES, 'flow.png')).toEqual({
      ok: true,
      contentType: 'image/png',
    })
    // Byte-first: JPEG bytes uploaded as .png are detected as image/jpeg.
    expect(await detectAssetType(JPEG_BYTES, 'photo.png')).toEqual({
      ok: true,
      contentType: 'image/jpeg',
    })
    expect(await detectAssetType(GIF_BYTES, 'anim.gif')).toEqual({
      ok: true,
      contentType: 'image/gif',
    })
    expect(await detectAssetType(WEBP_BYTES, 'hero.webp')).toEqual({
      ok: true,
      contentType: 'image/webp',
    })
    expect(await detectAssetType(pdfFile(), 'spec.pdf')).toEqual({
      ok: true,
      contentType: 'application/pdf',
    })
    expect(await detectAssetType(officeFile('docx'), 'spec.docx')).toEqual({
      ok: true,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    expect(await detectAssetType(officeFile('xlsx'), 'model.xlsx')).toEqual({
      ok: true,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    expect(await detectAssetType(officeFile('pptx'), 'deck.pptx')).toEqual({
      ok: true,
      contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    })
    expect(await detectAssetType(plainZipFile(), 'bundle.zip')).toEqual({
      ok: true,
      contentType: 'application/zip',
    })
  })

  test('detects SVG, XML and allowed text/diagram formats', async () => {
    expect(
      await detectAssetType(
        enc('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'),
        'diagram.svg',
      ),
    ).toEqual({ ok: true, contentType: 'image/svg+xml' })
    expect(
      await detectAssetType(
        enc('\uFEFF<?xml version="1.0"?><!-- note --><!DOCTYPE svg><svg/>'),
        'diagram.svg',
      ),
    ).toEqual({ ok: true, contentType: 'image/svg+xml' })
    expect(
      await detectAssetType(enc('<?xml version="1.0"?><mxfile><diagram/></mxfile>'), 'arch.drawio'),
    ).toEqual({ ok: true, contentType: 'application/xml' })
    expect(await detectAssetType(enc('graph LR\n  A --> B\n'), 'flow.mmd')).toEqual({
      ok: true,
      contentType: 'text/plain',
    })
    expect(await detectAssetType(enc('{"type":"excalidraw"}'), 'sketch.excalidraw')).toEqual({
      ok: true,
      contentType: 'application/json',
    })
    expect(await detectAssetType(enc('key: value\n'), 'config.yaml')).toEqual({
      ok: true,
      contentType: 'application/yaml',
    })
    expect(await detectAssetType(enc('a,b\n1,2\n'), 'data.csv')).toEqual({
      ok: true,
      contentType: 'text/csv',
    })
    expect(await detectAssetType(enc('plain notes\n'), 'README')).toEqual({
      ok: true,
      contentType: 'text/plain',
    })
  })

  test('rejects executables, scripts and disallowed extensions even when disguised', async () => {
    for (const [label, bytes, name] of [
      ['ELF as png', hostileFiles.elf(), 'diagram.png'],
      ['PE exe as txt', hostileFiles.exe(), 'notes.txt'],
      ['Mach-O as png', MACHO_BYTES, 'diagram.png'],
      ['WASM as json', WASM_BYTES, 'data.json'],
      ['shebang script as txt', enc('#!/bin/sh\nrm -rf /\n'), 'notes.txt'],
      ['UTF-8 BOM shebang', enc('\uFEFF#!/usr/bin/env bash\necho hi'), 'notes.txt'],
      ['PNG bytes with .exe extension', PNG_BYTES, 'payload.exe'],
      ['plain text with .sh extension', enc('echo hi'), 'run.sh'],
      ['plain text with .js extension', enc('console.log(1)'), 'app.js'],
      ['plain text with .html extension', enc('hello'), 'index.html'],
    ] as const) {
      const result = await detectAssetType(bytes, name)
      expect(result.ok, label).toBe(false)
    }
  })

  test('rejects HTML and XHTML under any extension including UTF-16 BOM payloads', async () => {
    const utf16LeHtml = Uint8Array.from([
      0xff,
      0xfe,
      ...[...'<!DOCTYPE html><html></html>'].flatMap((ch) => [ch.charCodeAt(0), 0]),
    ])
    const utf16BeShebang = Uint8Array.from([
      0xfe,
      0xff,
      ...[...'#!/bin/sh'].flatMap((ch) => [0, ch.charCodeAt(0)]),
    ])
    const utf16Plain = Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00])

    for (const [label, bytes, name] of [
      ['doctype html as txt', enc('<!DOCTYPE html><html><body>hi</body></html>'), 'notes.txt'],
      ['script tag as txt', enc('  <!-- comment --><script>alert(1)</script>'), 'notes.txt'],
      ['html tag as svg', enc('<html><body>not svg</body></html>'), 'fake.svg'],
      [
        'xhtml as xml',
        enc('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body/></html>'),
        'page.xml',
      ],
      [
        'svg carrying xhtml namespace',
        enc('<svg xmlns="http://www.w3.org/1999/xhtml"><script/></svg>'),
        'bad.svg',
      ],
      ['UTF-16LE HTML', utf16LeHtml, 'notes.txt'],
      ['UTF-16BE shebang', utf16BeShebang, 'notes.txt'],
      ['UTF-16 plain text', utf16Plain, 'notes.txt'],
    ] as const) {
      const result = await detectAssetType(bytes, name)
      expect(result.ok, label).toBe(false)
    }
  })

  test('accepts an SVG whose labels or comments name the XHTML namespace, as the export of draw.io does, and refuses one whose root declares it', async () => {
    const xhtml = 'http://www.w3.org/1999/xhtml'
    // Before the second review of R1.12 every one of these was refused as HTML: the namespace was read anywhere in the first 8 KiB.
    for (const [label, text] of [
      [
        'an HTML label in a foreignObject, as draw.io writes each',
        `<svg xmlns="http://www.w3.org/2000/svg"><g><foreignObject width="10" height="10"><div xmlns="${xhtml}">Checkout</div></foreignObject></g><rect width="4" height="4"/></svg>`,
      ],
      [
        'the namespace in a comment',
        `<svg xmlns="http://www.w3.org/2000/svg"><!-- from ${xhtml} --><rect/></svg>`,
      ],
      [
        'the namespace in a title',
        `<svg xmlns="http://www.w3.org/2000/svg"><title>${xhtml}</title><rect/></svg>`,
      ],
      [
        'a prefix for the namespace on the root, which lives in the SVG namespace',
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="${xhtml}"><rect/></svg>`,
      ],
      // draw.io keeps a copy of the diagram in an attribute of the root.
      [
        'a copy of such a label in an attribute of the root',
        `<svg xmlns="http://www.w3.org/2000/svg" content="&lt;div xmlns='${xhtml}'&gt;Label&lt;/div&gt;"><rect/></svg>`,
      ],
      // A `>` inside a quoted value does not end the root, so the declaration after it is read.
      [
        'the root in the SVG namespace, a > in an attribute before it, and a prefix for the other after it',
        `<svg xmlns="http://www.w3.org/2000/svg" data-x="a > b" xmlns:y="${xhtml}"><rect/></svg>`,
      ],
      // draw.io keeps a copy of the diagram in an attribute of the root, which can run past the
      // first 8 KiB: the reading ends inside the value, and the root stands as it began.
      [
        'the root cut by the end of the first 8 KiB inside an attribute',
        `<svg xmlns="http://www.w3.org/2000/svg" data-x="${'a'.repeat(9000)}"><rect/></svg>`,
      ],
      // An empty diagram: the root closes itself after an attribute.
      ['a root that closes itself', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ] as const) {
      expect(await detectAssetType(enc(text), 'diagram.svg'), label).toEqual({
        ok: true,
        contentType: 'image/svg+xml',
      })
    }
    // The root itself in the namespace is a page, however its declaration is written.
    for (const [label, text] of [
      ['the root in the namespace', `<svg xmlns="${xhtml}"><script/></svg>`],
      [
        'the root in the namespace, single quotes and spaces around =',
        `<svg  xmlns = '${xhtml}'  ><script/></svg>`,
      ],
      [
        'the root in the namespace, in capitals',
        `<svg xmlns="${xhtml.toUpperCase()}"><script/></svg>`,
      ],
      // A `>` inside a quoted value does not end the root: the declaration is read after it.
      [
        'the root in the namespace after an attribute holding a >',
        `<svg data-x="a > b" xmlns="${xhtml}"><script/></svg>`,
      ],
      // Not well-formed XML, which asks for quotes, and read as HTML would.
      [
        'the root in the namespace, the value without quotes',
        `<svg xmlns=${xhtml}><script/></svg>`,
      ],
    ] as const) {
      const result = await detectAssetType(enc(text), 'diagram.svg')
      expect(result.ok, label).toBe(false)
    }
  })

  test('accepts an XML or a diagram whose text names the XHTML namespace away from its root, and refuses a root that lives in it', async () => {
    const xhtml = 'http://www.w3.org/1999/xhtml'
    // What draw.io keeps in the file of a diagram that has a table, uncompressed: the label of
    // the object, written in the namespace, as do the two uncompressed files of public
    // repositories that were read for this.
    const drawio = `<?xml version="1.0" encoding="UTF-8"?>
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
    // Before the third review of R1.12 every one of these was refused as HTML: the namespace
    // was read anywhere in the first 8 KiB of a file whose root is none of a page's.
    for (const [label, text, name, contentType] of [
      [
        'the file of a diagram of draw.io with a table',
        drawio,
        'service.drawio',
        'application/xml',
      ],
      [
        'an Atom feed whose entry holds its content as XHTML (RFC 4287)',
        `<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n  <title>Notes</title>\n  <entry>\n    <content type="xhtml">\n      <div xmlns="${xhtml}"><p>Checkout <em>flow</em></p></div>\n    </content>\n  </entry>\n</feed>\n`,
        'feed.xml',
        'application/xml',
      ],
      [
        'a stylesheet bound to a prefix of the namespace',
        `<?xml version="1.0"?>\n<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xmlns:x="${xhtml}" version="1.0">\n  <xsl:template match="/"><x:html><x:body/></x:html></xsl:template>\n</xsl:stylesheet>\n`,
        'page.xml',
        'application/xml',
      ],
      [
        'a property list that keeps the address as a value',
        `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>namespace</key><string>${xhtml}</string></dict></plist>`,
        'Info.plist',
        'application/xml',
      ],
      ['a comment before the root', `<!-- from ${xhtml} --><data/>`, 'data.xml', 'application/xml'],
      [
        'a doctype before the root',
        `<!DOCTYPE data SYSTEM "${xhtml}"><data/>`,
        'data.xml',
        'application/xml',
      ],
      [
        'a processing instruction before the root',
        `<?xml-stylesheet href="${xhtml}"?><data/>`,
        'data.xml',
        'application/xml',
      ],
      // A note that begins with a tag and goes on to speak of the namespace is no page either.
      [
        'a Markdown note that begins with a tag and names the namespace',
        `<p align="center">See ${xhtml} for the namespace.</p>\n`,
        'notes.md',
        'text/markdown',
      ],
    ] as const) {
      expect(await detectAssetType(enc(text), name), label).toEqual({ ok: true, contentType })
    }
    // The root itself in the namespace is a page, under a name of its own or under a prefix.
    for (const [label, text] of [
      ['a fragment whose root lives in the namespace', `<div xmlns="${xhtml}"><p>hi</p></div>`],
      [
        'a root with a prefix bound to the namespace',
        `<x:html xmlns:x="${xhtml}"><x:body/></x:html>`,
      ],
      [
        'the same with spaces around the = and capitals',
        `<X:HTML  xmlns:X = '${xhtml.toUpperCase()}'  ><X:BODY/></X:HTML>`,
      ],
    ] as const) {
      expect((await detectAssetType(enc(text), 'page.xml')).ok, label).toBe(false)
    }
  })

  test('reads the magic numbers of Mach-O and of the JVM by itself, where file-type does not', async () => {
    // The magic, then text. A universal binary read the other way round (`be ba fe ca`) is of no
    // type file-type knows, so the reading of the service is all that refuses it; before the
    // third review of R1.12 it compared a signed number with these magics and never matched one.
    const after = (magic: readonly number[]) =>
      Uint8Array.from([...magic, ...[...' is not a document'].flatMap((ch) => ch.charCodeAt(0))])
    const reason = 'contains an executable (Mach-O or JVM binary), which is not allowed'
    for (const [label, magic] of [
      ['Mach-O of 32 bits', [0xfe, 0xed, 0xfa, 0xce]],
      ['Mach-O of 64 bits, read the other way round', [0xcf, 0xfa, 0xed, 0xfe]],
      ['a universal binary', [0xca, 0xfe, 0xba, 0xbe]],
      ['a universal binary read the other way round', [0xbe, 0xba, 0xfe, 0xca]],
    ] as const) {
      expect(await detectAssetType(after(magic), 'notes.txt'), label).toEqual({ ok: false, reason })
    }
  })

  test('rejects mismatched binary/svg extensions, NUL/non-UTF-8 blobs and unknown extensions', async () => {
    expect((await detectAssetType(enc('not an svg'), 'fake.svg')).ok).toBe(false)
    expect((await detectAssetType(enc('plain text'), 'fake.png')).ok).toBe(false)
    expect((await detectAssetType(Uint8Array.from([0x01, 0x00, 0x02, 0x03]), 'blob.txt')).ok).toBe(
      false,
    )
    expect((await detectAssetType(Uint8Array.from([0xff, 0xfe, 0x80, 0x80]), 'bad.txt')).ok).toBe(
      false,
    )
    expect((await detectAssetType(Uint8Array.from([0xc0, 0xaf]), 'bad-utf8.txt')).ok).toBe(false)
    expect((await detectAssetType(enc('hello'), 'unknown.foobar')).ok).toBe(false)
    // A binary type that file-type names and the allowlist does not hold, and a text extension
    // that only `mime` resolves: two ways of the detector that no test had reached (the third
    // review of R1.12).
    expect(
      await detectAssetType(
        Uint8Array.from([0x38, 0x42, 0x50, 0x53, 0x00, 0x01, 0x00, 0x00]),
        'layout.psd',
      ),
    ).toEqual({
      ok: false,
      reason:
        'has binary type "image/vnd.adobe.photoshop", which is not in the allowed asset types',
    })
    expect(await detectAssetType(enc('plain notes\n'), 'notes.text')).toEqual({
      ok: true,
      contentType: 'text/plain',
    })
    // Unclosed comment/PI falls back safely without hanging.
    expect(await detectAssetType(enc('<!-- unclosed'), 'notes.txt')).toEqual({
      ok: true,
      contentType: 'text/plain',
    })
    expect(await detectAssetType(enc('<?xml unclosed'), 'notes.txt')).toEqual({
      ok: true,
      contentType: 'application/xml',
    })
    expect(await detectAssetType(enc('<?pi unclosed'), 'notes.txt')).toEqual({
      ok: true,
      contentType: 'text/plain',
    })
    expect(await detectAssetType(enc('<!doctype custom'), 'notes.txt')).toEqual({
      ok: true,
      contentType: 'text/plain',
    })
  })

  test('validates asset rename compatibility with stored content type', () => {
    expect(validateAssetRenameName('flow-v2.png', 'image/png')).toBeUndefined()
    expect(validateAssetRenameName('arch-v2.svg', 'image/svg+xml')).toBeUndefined()
    expect(validateAssetRenameName('notes.md', 'text/plain')).toBeUndefined()
    expect(validateAssetRenameName('payload.html', 'text/plain')).toBeDefined()
    expect(validateAssetRenameName('arch.png', 'image/svg+xml')).toBeDefined()
    expect(validateAssetRenameName('flow.svg', 'image/png')).toBeDefined()
    expect(validateAssetRenameName('flow.txt', 'image/png')).toBeDefined()
    expect(validateAssetRenameName('notes.png', 'text/plain')).toBeDefined()
  })
})
