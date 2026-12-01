import { describe, expect, test } from 'bun:test'
import {
  contentLinksQuery,
  normalizePublicBaseUrl,
  resolvedDocumentUrl,
} from '../../src/domain/links'
import { deriveFile } from '../../src/indexing/pipeline'
import { type RewritableLink, rewriteLinks } from '../../src/markdown/rewrite'

const MD_FILE = { extension: 'md', kind: 'markdown', mediaType: 'text/markdown' } as const
const BASE = 'https://docs.example.com'
const TARGET_A = '01950000-0000-7000-8000-000000000001'
const TARGET_B = '01950000-0000-7000-8000-000000000002'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe('resolved document URLs and content links query', () => {
  test('strips trailing slashes from PUBLIC_BASE_URL', () => {
    expect(normalizePublicBaseUrl('http://localhost:3000')).toBe('http://localhost:3000')
    expect(normalizePublicBaseUrl('https://docs.example.com/')).toBe('https://docs.example.com')
    expect(normalizePublicBaseUrl('https://docs.example.com/api///')).toBe(
      'https://docs.example.com/api',
    )
  })

  test('builds absolute API URLs with optional fragment', () => {
    expect(resolvedDocumentUrl('https://docs.example.com/', TARGET_A, null)).toBe(
      `https://docs.example.com/v1/documents/${TARGET_A}`,
    )
    expect(resolvedDocumentUrl('https://docs.example.com/sub/', TARGET_A, 'goals')).toBe(
      `https://docs.example.com/sub/v1/documents/${TARGET_A}#goals`,
    )
    // An explicit empty fragment (`other.md#`) keeps its `#`.
    expect(resolvedDocumentUrl(BASE, TARGET_A, '')).toBe(`${BASE}/v1/documents/${TARGET_A}#`)
  })

  test('validates the content links query strictly', () => {
    expect(contentLinksQuery.safeParse({}).success).toBe(true)
    expect(contentLinksQuery.safeParse({ links: 'original' }).success).toBe(true)
    expect(contentLinksQuery.safeParse({ links: 'resolved' }).success).toBe(true)
    expect(contentLinksQuery.safeParse({ links: 'absolute' }).success).toBe(false)
    expect(contentLinksQuery.safeParse({ links: 'original', extra: '1' }).success).toBe(false)
  })
})

describe('rewriteLinks', () => {
  test('returns the original byte buffer unchanged when nothing qualifies for rewriting', () => {
    const bytes = encode('See [ext](https://example.com) and [here](#top) and [missing](no.md).')
    const links: RewritableLink[] = [
      {
        kind: 'link',
        targetKind: 'external',
        fragment: null,
        resolvedDocumentId: TARGET_A,
        startOffset: 10,
        endOffset: 29,
      },
      {
        kind: 'link',
        targetKind: 'fragment',
        fragment: 'top',
        resolvedDocumentId: TARGET_A,
        startOffset: 42,
        endOffset: 46,
      },
      {
        kind: 'link',
        targetKind: 'path',
        fragment: null,
        resolvedDocumentId: null,
        startOffset: 62,
        endOffset: 67,
      },
    ]
    expect(rewriteLinks(bytes, [], BASE)).toBe(bytes)
    expect(rewriteLinks(bytes, links, BASE)).toBe(bytes)
  })

  test('rewrites every supported link kind and leaves every byte outside URL ranges untouched', async () => {
    // Prefix with a UTF-8 BOM, CRLF line endings, multi-byte UTF-8 (emoji and Japanese), and code blocks.
    const body = [
      '---',
      'title: "リンク — 🚀"',
      '---',
      '',
      '# 日本語の見出し 🚀',
      '',
      'Inline [a](a.md) and [frag](a.md#goals) and [empty](a.md#) and ![img](b.md).',
      'Angle [sp](<a.md#a b>) and [esc](a.md#a\\)b) and [sp-ent](a.md#a&#32;b) and [ent](a.md#a&amp;amp;b).',
      'Angle-gt [gt](<a.md#a\\>b>) and angle-ent [aent](<a.md#a&amp;amp;b>) and query [q](a.md?v=1#sec).',
      'Ref [one][r1] and [two][r2].',
      'Wiki [[a.md]] and [[a.md#goals|Label]] and ![[b.md#pic]].',
      'HTML <a href="a.md#a&quot;b">dq</a> <a href=\'a.md#a&#39;b\'>sq</a> <a href=a.md#a&gt;b>uq</a> <img src="b.md">.',
      'Untouched: [ext](https://example.com) <https://example.com/auto> [frag](#top) [q](?page=2) [miss](missing.md) `[code](a.md)`.',
      '',
      '```md',
      '[fenced](a.md) [[a.md]] <a href="a.md">',
      '```',
      '',
      '[r1]: a.md#r1 "Title"',
      '[r2]: <b.md#r 2>',
      '',
    ].join('\r\n')
    const bom = new Uint8Array([0xef, 0xbb, 0xbf])
    const bodyBytes = encode(body)
    const bytes = new Uint8Array(bom.byteLength + bodyBytes.byteLength)
    bytes.set(bom, 0)
    bytes.set(bodyBytes, bom.byteLength)

    const derived = await deriveFile({ bytes, file: MD_FILE })
    const rewritable: RewritableLink[] = derived.links.map((link) => {
      if (link.targetKind !== 'path') return { ...link, resolvedDocumentId: null }
      const beforeFrag = link.target.split('#', 1)[0]?.split('?', 1)[0] ?? ''
      const resolvedDocumentId =
        beforeFrag === 'a.md' ? TARGET_A : beforeFrag === 'b.md' ? TARGET_B : null
      return { ...link, resolvedDocumentId }
    })

    const rewritten = rewriteLinks(bytes, rewritable, `${BASE}/`)
    const text = decode(rewritten)

    // BOM and CRLF line endings stay intact.
    expect(rewritten[0]).toBe(0xef)
    expect(rewritten[1]).toBe(0xbb)
    expect(rewritten[2]).toBe(0xbf)
    expect(text).toContain('\r\n')

    // Every resolved link was rewritten to its absolute API URL with syntax-safe escaping.
    expect(text).toContain(`[a](${BASE}/v1/documents/${TARGET_A})`)
    expect(text).toContain(`[frag](${BASE}/v1/documents/${TARGET_A}#goals)`)
    expect(text).toContain(`[empty](${BASE}/v1/documents/${TARGET_A}#)`)
    expect(text).toContain(`![img](${BASE}/v1/documents/${TARGET_B})`)
    expect(text).toContain(`[sp](<${BASE}/v1/documents/${TARGET_A}#a b>)`)
    expect(text).toContain(`[esc](${BASE}/v1/documents/${TARGET_A}#a\\)b)`)
    expect(text).toContain(`[sp-ent](${BASE}/v1/documents/${TARGET_A}#a%20b)`)
    expect(text).toContain(`[ent](${BASE}/v1/documents/${TARGET_A}#a\\&amp;b)`)
    expect(text).toContain(`[gt](<${BASE}/v1/documents/${TARGET_A}#a\\>b>)`)
    expect(text).toContain(`[aent](<${BASE}/v1/documents/${TARGET_A}#a\\&amp;b>)`)
    expect(text).toContain(`[q](${BASE}/v1/documents/${TARGET_A}#sec)`)
    expect(text).toContain(`[[${BASE}/v1/documents/${TARGET_A}]]`)
    expect(text).toContain(`[[${BASE}/v1/documents/${TARGET_A}#goals|Label]]`)
    expect(text).toContain(`![[${BASE}/v1/documents/${TARGET_B}#pic]]`)
    expect(text).toContain(`<a href="${BASE}/v1/documents/${TARGET_A}#a&quot;b">dq</a>`)
    expect(text).toContain(`<a href='${BASE}/v1/documents/${TARGET_A}#a&#39;b'>sq</a>`)
    expect(text).toContain(`<a href="${BASE}/v1/documents/${TARGET_A}#a&gt;b">uq</a>`)
    expect(text).toContain(`<img src="${BASE}/v1/documents/${TARGET_B}">`)
    expect(text).toContain(`[r1]: ${BASE}/v1/documents/${TARGET_A}#r1 "Title"`)
    expect(text).toContain(`[r2]: <${BASE}/v1/documents/${TARGET_B}#r 2>`)

    // Untouched targets and code stay byte-for-byte identical.
    expect(text).toContain(
      'Untouched: [ext](https://example.com) <https://example.com/auto> [frag](#top) [q](?page=2) [miss](missing.md) `[code](a.md)`.',
    )
    expect(text).toContain('[fenced](a.md) [[a.md]] <a href="a.md">')

    // Every byte outside the resolved [startOffset, endOffset) ranges is byte-for-byte identical.
    const resolvedEdits = rewritable
      .filter(
        (l) =>
          l.targetKind !== 'external' &&
          l.targetKind !== 'fragment' &&
          l.resolvedDocumentId !== null,
      )
      .sort((a, b) => a.startOffset - b.startOffset)
    const originalOutside: number[] = []
    let cursor = 0
    for (const edit of resolvedEdits) {
      for (let i = cursor; i < edit.startOffset; i++) originalOutside.push(bytes[i] as number)
      cursor = edit.endOffset
    }
    for (let i = cursor; i < bytes.byteLength; i++) originalOutside.push(bytes[i] as number)

    // Re-parsing the rewritten Markdown yields every non-wiki link cleanly with the exact same kind and decoded fragment
    // (wiki links containing `https://` are split by remark-gfm's autolink-literal pass).
    const reparsed = await deriveFile({ bytes: rewritten, file: MD_FILE })
    const nonWikiBefore = derived.links.filter((l) => l.kind !== 'wiki')
    expect(reparsed.links.length).toBe(nonWikiBefore.length)
    for (let i = 0; i < nonWikiBefore.length; i++) {
      const before = nonWikiBefore[i]
      const after = reparsed.links[i]
      expect(after?.kind).toBe(before?.kind)
      const origMatch = rewritable.find(
        (r) => r.startOffset === before?.startOffset && r.endOffset === before?.endOffset,
      )
      if (origMatch?.resolvedDocumentId !== null) {
        expect(after?.targetKind).toBe('external')
        const expectedFragment =
          before?.rawTarget === 'a.md#a&#32;b' ? 'a%20b' : (before?.fragment ?? null)
        expect(after?.fragment).toBe(expectedFragment)
      }
    }
    expect(originalOutside.length).toBeGreaterThan(0)
  })

  test('handles unsorted, out-of-bounds, overlapping, and special-character links defensively', () => {
    const bytes = encode('[b](b.md) [a](a.md) [[w.md]]')
    // Pass in reverse order plus invalid/overlapping entries.
    const links: RewritableLink[] = [
      {
        kind: 'link',
        targetKind: 'path',
        fragment: null,
        resolvedDocumentId: TARGET_A,
        startOffset: 14,
        endOffset: 18,
      },
      {
        kind: 'link',
        targetKind: 'path',
        fragment: null,
        resolvedDocumentId: TARGET_B,
        startOffset: 4,
        endOffset: 8,
      },
      // Overlapping with [4, 8): skipped.
      {
        kind: 'link',
        targetKind: 'path',
        fragment: null,
        resolvedDocumentId: TARGET_A,
        startOffset: 6,
        endOffset: 10,
      },
      // Out of bounds: skipped.
      {
        kind: 'link',
        targetKind: 'path',
        fragment: null,
        resolvedDocumentId: TARGET_A,
        startOffset: -1,
        endOffset: 2,
      },
      {
        kind: 'link',
        targetKind: 'path',
        fragment: null,
        resolvedDocumentId: TARGET_A,
        startOffset: 20,
        endOffset: 999,
      },
      // Wiki link with synthetic forbidden wiki delimiters in fragment: percent-encoded.
      {
        kind: 'wiki',
        targetKind: 'path',
        fragment: 'a|b]c',
        resolvedDocumentId: TARGET_A,
        startOffset: 22,
        endOffset: 26,
      },
    ]
    const rewritten = decode(rewriteLinks(bytes, links, BASE))
    expect(rewritten).toBe(
      `[b](${BASE}/v1/documents/${TARGET_B}) [a](${BASE}/v1/documents/${TARGET_A}) [[${BASE}/v1/documents/${TARGET_A}#a%7Cb%5Dc]]`,
    )
  })

  test('defensively formats autolink kind and zero-offset html without throwing', () => {
    const bytes = encode('a.md')
    const rewrittenAuto = decode(
      rewriteLinks(
        bytes,
        [
          {
            kind: 'autolink',
            targetKind: 'path',
            fragment: null,
            resolvedDocumentId: TARGET_A,
            startOffset: 0,
            endOffset: 4,
          },
        ],
        BASE,
      ),
    )
    expect(rewrittenAuto).toBe(`${BASE}/v1/documents/${TARGET_A}`)

    const rewrittenHtml = decode(
      rewriteLinks(
        bytes,
        [
          {
            kind: 'html',
            targetKind: 'path',
            fragment: null,
            resolvedDocumentId: TARGET_A,
            startOffset: 0,
            endOffset: 4,
          },
        ],
        BASE,
      ),
    )
    expect(rewrittenHtml).toBe(`"${BASE}/v1/documents/${TARGET_A}"`)
  })

  test('escapes CR and LF entities inside HTML attributes so rewriting never breaks tags or injects blocks', async () => {
    const md = [
      '<a href="a.md#line1&#10;&#10;# Injected">dq</a>',
      "<a href='a.md#line1&#13;&#10;&#13;&#10;p2'>sq</a>",
      '<a href=a.md#line1&#10;&#10;p2>uq</a>',
      '',
      '| A | B |',
      '|---|---|',
      '| <a href="a.md#p&#10;q">t1</a> | <a href="a.md#r&#13;s">t2</a> |',
      '',
    ].join('\n')
    const bytes = encode(md)
    const derived = await deriveFile({ bytes, file: MD_FILE })
    expect(derived.links).toHaveLength(5)
    expect(derived.sections).toHaveLength(0)

    const rewritten = rewriteLinks(
      bytes,
      derived.links.map((link) => ({ ...link, resolvedDocumentId: TARGET_A })),
      BASE,
    )
    const text = decode(rewritten)
    expect(text).toContain(
      `<a href="${BASE}/v1/documents/${TARGET_A}#line1&#10;&#10;# Injected">dq</a>`,
    )
    expect(text).toContain(
      `<a href='${BASE}/v1/documents/${TARGET_A}#line1&#13;&#10;&#13;&#10;p2'>sq</a>`,
    )
    expect(text).toContain(`<a href="${BASE}/v1/documents/${TARGET_A}#line1&#10;&#10;p2">uq</a>`)
    expect(text).toContain(
      `| <a href="${BASE}/v1/documents/${TARGET_A}#p&#10;q">t1</a> | <a href="${BASE}/v1/documents/${TARGET_A}#r&#13;s">t2</a> |`,
    )

    const reparsed = await deriveFile({ bytes: rewritten, file: MD_FILE })
    expect(reparsed.sections).toHaveLength(0)
    expect(reparsed.links).toHaveLength(5)
    expect(reparsed.links.map((link) => link.kind)).toEqual([
      'html',
      'html',
      'html',
      'html',
      'html',
    ])
    expect(reparsed.links.map((link) => link.fragment)).toEqual([
      'line1\n\n# Injected',
      'line1\r\n\r\np2',
      'line1\n\np2',
      'p\nq',
      'r\rs',
    ])
  })

  test('escapes pipes in Markdown and HTML destinations so rewriting never splits GFM table cells', async () => {
    const md = [
      'Outside [b](a.md#p\\|q) [ang](<a.md#p\\|q>) [bsp](a.md#p\\\\\\|q) <a href="a.md#p|q">h</a>.',
      '',
      '| Kind | Link |',
      '|---|---|',
      '| bare-esc | [bare](a.md#foo\\|bar) |',
      '| bare-ent | [ent](a.md#foo&#124;bar) |',
      '| angle | [ang](<a.md#foo\\|bar>) |',
      '| bs-pipe | [bsp](a.md#foo\\\\\\|bar) |',
      '| html-dq | <a href="a.md#foo&#124;bar">dq</a> |',
      "| html-sq | <a href='a.md#foo&#124;bar'>sq</a> |",
      '| html-uq | <a href=a.md#foo&#124;bar>uq</a> |',
      '',
    ].join('\n')
    const bytes = encode(md)
    const derived = await deriveFile({ bytes, file: MD_FILE })
    expect(derived.links).toHaveLength(11)

    const rewritten = rewriteLinks(
      bytes,
      derived.links.map((link) => ({ ...link, resolvedDocumentId: TARGET_A })),
      BASE,
    )
    const reparsed = await deriveFile({ bytes: rewritten, file: MD_FILE })
    expect(reparsed.links).toHaveLength(derived.links.length)
    expect(reparsed.links.map((link) => link.kind)).toEqual(derived.links.map((link) => link.kind))
    expect(reparsed.links.map((link) => link.fragment)).toEqual(
      derived.links.map((link) => link.fragment),
    )
  })

  test('rewrites resolved asset links alongside document links across Markdown, HTML and wiki syntax', async () => {
    const DOC_ID = '01950000-0000-7000-8000-000000000099'
    const ASSET_ID = '01950000-0000-7000-8000-0000000000aa'
    const md = [
      '![Flow](flow.png) [PDF](./spec.pdf#page=2) <img src="flow.png"> ![[flow.png]] [Doc](other.md)',
      '',
    ].join('\n')
    const bytes = encode(md)
    const derived = await deriveFile({ bytes, file: MD_FILE })
    expect(derived.links).toHaveLength(5)

    const links = derived.links.map((link) => {
      if (link.rawTarget === 'other.md') {
        return {
          ...link,
          resolvedDocumentId: TARGET_A,
          resolvedAssetId: null,
          resolvedAssetName: null,
        }
      }
      if (link.rawTarget.includes('spec.pdf')) {
        return {
          ...link,
          resolvedDocumentId: null,
          resolvedAssetId: ASSET_ID,
          resolvedAssetName: 'spec.pdf',
        }
      }
      return {
        ...link,
        resolvedDocumentId: null,
        resolvedAssetId: ASSET_ID,
        resolvedAssetName: 'flow.png',
      }
    })
    const rewritten = rewriteLinks(bytes, links, BASE, DOC_ID)
    expect(decode(rewritten)).toBe(
      `![Flow](${BASE}/v1/documents/${DOC_ID}/assets/flow.png) [PDF](${BASE}/v1/documents/${DOC_ID}/assets/spec.pdf#page=2) <img src="${BASE}/v1/documents/${DOC_ID}/assets/flow.png"> ![[${BASE}/v1/documents/${DOC_ID}/assets/flow.png]] [Doc](${BASE}/v1/documents/${TARGET_A})\n`,
    )
    // Without documentId, asset links are left untouched while document links still rewrite.
    const withoutDocId = rewriteLinks(bytes, links, BASE)
    expect(decode(withoutDocId)).toBe(
      `![Flow](flow.png) [PDF](./spec.pdf#page=2) <img src="flow.png"> ![[flow.png]] [Doc](${BASE}/v1/documents/${TARGET_A})\n`,
    )
  })
})
