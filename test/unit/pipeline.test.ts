import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Nodes } from 'mdast'
import { visit } from 'unist-util-visit'
import { MAX_HEADING_PATH_LENGTH } from '../../src/domain/derived'
import { type DocumentFile, fileOf } from '../../src/domain/documents'
import { CHUNK_TOKENS, tokensIn } from '../../src/indexing/chunker'
import { deriveFile } from '../../src/indexing/pipeline'
import { findHeader, textStartOf } from '../../src/markdown/header/frontmatter'
import { parseDocument } from '../../src/markdown/parse'

/**
 * The pipeline (R1.8; architecture.md, section 6.3): what one revision of a
 * file gives the search index, with every offset a byte offset into the
 * file that was given. Each test cuts the bytes between the offsets a row
 * gives and holds them to what the file says there.
 */

const encode = (text: string) => new TextEncoder().encode(text)
/** The default decoder drops a byte order mark at the start, which would move everything after it: the mark is kept. */
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
/** What kind of file a path names; a path of a type no document may have is a fault of the test. */
function file(path: string): DocumentFile {
  const found = fileOf(path)
  if (found === undefined) throw new Error(`no file of that type: ${path}`)
  return found
}
const MARKDOWN = file('applications/checkout/prd/doc.md')
const TEXT = file('applications/checkout/runbooks/doc.txt')
const PDF = file('applications/checkout/runbooks/doc.pdf')

/** Where a piece of ASCII text stands in a file, in bytes. */
function at(bytes: Uint8Array, marker: string, from = 0): number {
  const found = decode(bytes.subarray(from)).indexOf(marker)
  if (found === -1) throw new Error(`no ${JSON.stringify(marker)} in the file`)
  return from + encode(decode(bytes.subarray(from)).slice(0, found)).length
}

const HEADER =
  '---\nid: 01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a\ntitle: "A document 😀"\nowners: [x]\n---\n'

/** A Markdown file with everything the pipeline reads, over LF or over CRLF. */
function crafted(lineEnding = '\n', withBom = false): Uint8Array {
  const body = [
    '',
    'Intro **paragraph** with a [relative link](../other/doc.md#section "title") and an ![image *alt*](diagram.png).',
    '',
    '```md',
    '[not a link](in-code.md)',
    '```',
    '',
    '## Goals 😀',
    '',
    '- item one [link](/applications/checkout/prd/x.md)',
    '- item two',
    '  - nested',
    '',
    '| a | b |',
    '|---|---|',
    '| `c` | **d** |',
    '',
    '### Non-goals',
    '',
    'A [reference][ref] and <https://auto.link/x> and www.example.org.',
    '',
    '[ref]: /defined/path.md " Defined title "',
    '',
    '<a href="/from-html?a=1&amp;b=2" class="x">text</a>',
    '',
    '## Goals',
    '',
    'Second goals.',
    '',
  ].join(lineEnding)
  const text = `${HEADER}${body}`
  return withBom ? new Uint8Array([...[0xef, 0xbb, 0xbf], ...encode(text)]) : encode(text)
}

describe('a Markdown file', () => {
  test('gives its outline, each section where its heading stands in the file', async () => {
    const bytes = crafted()
    const { sections } = await deriveFile({ bytes, file: MARKDOWN })
    // The anchor of a heading that ends with an emoji keeps the hyphen of the space before it, as on GitHub; so the second `Goals` is the first of its name.
    expect(
      sections.map((section) => [section.ord, section.depth, section.headingText, section.slug]),
    ).toEqual([
      [1, 2, 'Goals 😀', 'goals-'],
      [2, 3, 'Non-goals', 'non-goals'],
      [3, 2, 'Goals', 'goals'],
    ])
    const goals = at(bytes, '## Goals 😀')
    const nonGoals = at(bytes, '### Non-goals')
    const secondGoals = at(bytes, '## Goals', goals + 1)
    expect(sections.map((section) => [section.startOffset, section.endOffset])).toEqual([
      [goals, secondGoals],
      [nonGoals, secondGoals],
      [secondGoals, bytes.length],
    ])
    for (const section of sections) {
      expect(decode(bytes.subarray(section.startOffset, section.startOffset + 10))).toMatch(
        /^#{1,6} /,
      )
    }
  })

  test('gives its references, each where its target stands in the file, on its line and column', async () => {
    const bytes = crafted()
    const { links } = await deriveFile({ bytes, file: MARKDOWN })
    expect(
      links.map((link) => [link.kind, link.rawTarget, link.target, link.targetKind, link.fragment]),
    ).toEqual([
      ['link', '../other/doc.md#section', '../other/doc.md#section', 'path', 'section'],
      ['image', 'diagram.png', 'diagram.png', 'path', null],
      ['link', '/applications/checkout/prd/x.md', '/applications/checkout/prd/x.md', 'path', null],
      ['autolink', 'https://auto.link/x', 'https://auto.link/x', 'external', null],
      ['autolink', 'www.example.org', 'http://www.example.org', 'external', null],
      ['definition', '/defined/path.md', '/defined/path.md', 'path', null],
      ['html', '/from-html?a=1&amp;b=2', '/from-html?a=1&b=2', 'path', null],
    ])
    for (const link of links) {
      expect(decode(bytes.subarray(link.startOffset, link.endOffset)), link.rawTarget).toBe(
        link.rawTarget,
      )
      const line = decode(bytes).split('\n')[link.line - 1] ?? ''
      expect(
        line.slice(link.column - 1, link.column - 1 + link.rawTarget.length),
        link.rawTarget,
      ).toBe(link.rawTarget)
    }
    // The first line of the body is the sixth line of the file: five lines of header.
    expect(links[0]?.line).toBe(7)
  })

  test('gives its chunks: the text under each heading, with the headings above it, and the text before the first heading', async () => {
    const { chunks } = await deriveFile({ bytes: crafted(), file: MARKDOWN })
    expect(
      chunks.map((chunk) => [chunk.sectionOrd, chunk.headingPath, chunk.text, chunk.source]),
    ).toEqual([
      [
        null,
        '',
        'Intro paragraph with a relative link and an image alt.\n\n[not a link](in-code.md)',
        'document',
      ],
      [1, 'Goals 😀', 'item one link\n\nitem two\n\nnested\n\na | b\nc | d', 'document'],
      [
        2,
        'Goals 😀 › Non-goals',
        'A reference and https://auto.link/x and www.example.org.\n\ntext',
        'document',
      ],
      [3, 'Goals', 'Second goals.', 'document'],
    ])
    for (const chunk of chunks) expect(chunk.tokenCount).toBe(tokensIn(chunk.text))
  })

  test('measures its offsets in bytes and in the file, with a byte order mark, CRLF line endings and a character outside the plane before them', async () => {
    // The header ends its lines in LF and the body in CRLF, as a file saved on two systems may.
    const bytes = crafted('\r\n', true)
    const derived = await deriveFile({ bytes, file: MARKDOWN })
    expect(derived.sections[0]?.startOffset).toBe(at(bytes, '## Goals'))
    expect(derived.links[0]?.startOffset).toBe(at(bytes, '../other/doc.md'))
    // The lines of the file end in LF or in CRLF; the line and the column still cut the file to the target, with a mark at the start and an emoji before some of them.
    for (const link of derived.links) {
      const line = decode(bytes).split(/\r?\n/)[link.line - 1] ?? ''
      expect(
        line.slice(link.column - 1, link.column - 1 + link.rawTarget.length),
        link.rawTarget,
      ).toBe(link.rawTarget)
    }
    for (const link of derived.links) {
      expect(decode(bytes.subarray(link.startOffset, link.endOffset))).toBe(link.rawTarget)
    }
    // The alternative text of an image keeps its markup out; a code block keeps its lines, with CRLF read as LF.
    expect(derived.chunks[0]?.text).toContain('\n\n')
    expect(derived.chunks.every((chunk) => !chunk.text.includes('\r'))).toBe(true)
  })

  test('a heading with no text of its own gives no chunk, and a document with no text gives none', async () => {
    const { chunks } = await deriveFile({
      bytes: encode(`${HEADER}# Title\n\n## Section\n\n### Deeper\n\ntext\n`),
      file: MARKDOWN,
    })
    expect(chunks.map((chunk) => chunk.headingPath)).toEqual(['Title › Section › Deeper'])
    const silent = await deriveFile({
      bytes: encode(`${HEADER}# Title\n\n## Section\n`),
      file: MARKDOWN,
    })
    expect(silent.chunks).toEqual([])
    expect(silent.sections).toHaveLength(2)
  })

  test('splits a section that is over the budget into pieces that carry the same headings, none over the budget', async () => {
    const paragraphs = Array.from(
      { length: 120 },
      (_, at) =>
        `Paragraph ${at}: a line of prose that says what the service does with a payment number ${at} that arrives late.\n\n`,
    ).join('')
    const { chunks, sections } = await deriveFile({
      bytes: encode(`${HEADER}## Long\n\n${paragraphs}## After\n\nThe end.\n`),
      file: MARKDOWN,
    })
    expect(sections).toHaveLength(2)
    expect(chunks.length).toBeGreaterThan(5)
    expect(
      chunks.slice(0, -1).every((chunk) => chunk.sectionOrd === 1 && chunk.headingPath === 'Long'),
    ).toBe(true)
    // A heading of the same level is not under the one before it.
    expect(chunks.at(-1)).toMatchObject({ sectionOrd: 2, headingPath: 'After' })
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(CHUNK_TOKENS)
    expect(new Set(chunks.slice(0, -1).flatMap((chunk) => chunk.text.split('\n')))).toEqual(
      // The blank line between two paragraphs is in the text of a chunk too; it names nothing.
      new Set([...paragraphs.split('\n').filter((line) => line !== ''), '']),
    )
  })

  test('keeps a heading path to its limit', async () => {
    const { chunks } = await deriveFile({
      bytes: encode(`${HEADER}## ${'a'.repeat(300)}\n\n### ${'b'.repeat(300)}\n\ntext\n`),
      file: MARKDOWN,
    })
    expect(chunks[0]?.headingPath.length).toBe(MAX_HEADING_PATH_LENGTH)
    expect(chunks[0]?.headingPath.endsWith('b'.repeat(300))).toBe(true)
  })

  test('keeps a heading path to its limit without cutting inside a character outside the plane', async () => {
    const { chunks } = await deriveFile({
      bytes: encode(`${HEADER}## ${'😀'.repeat(200)}\n\n### ${'b'.repeat(300)}\n\ntext\n`),
      file: MARKDOWN,
    })
    // The emoji the cut fell inside is left out whole, so the path is one unit shorter.
    expect(chunks[0]?.headingPath).toBe(`… › ${'😀'.repeat(102)} › ${'b'.repeat(300)}`)
  })

  test('gives no null character to the store, wherever the file holds one', async () => {
    const bytes = encode(
      `${HEADER}# A heading\u0000 here\n\nText with a \u0000 null.\n\n\`\`\`\ncode \u0000 here\n\`\`\`\n\nSee [[other.md#part\u0000two]] and <a href="/x\u0000y#an\u0000chor">in HTML</a> and [a path](other%00.md).\n\n<div href="/x\u0000y">\n\n![alt](i\u0000.png)\n`,
    )
    const derived = await deriveFile({ bytes, file: MARKDOWN })
    const written = JSON.stringify([derived.sections, derived.links, derived.chunks])
    expect(written).not.toContain('\\u0000')
    expect(written).toContain('\uFFFD')
    // The fragment of a wiki link and of an attribute of raw HTML is cut from the target as the file writes it, where the null character still is.
    expect(derived.links.map((link) => [link.kind, link.target, link.fragment])).toEqual([
      ['wiki', 'other.md#part\uFFFDtwo', 'part\uFFFDtwo'],
      ['html', '/x\uFFFDy#an\uFFFDchor', 'an\uFFFDchor'],
      ['link', 'other%00.md', null],
      ['html', '/x\uFFFDy', null],
      ['image', 'i\uFFFD.png', null],
    ])
    // A null character written as `%00` is not decoded here: the target is as the parser reads it.
    expect(derived.links[2]?.targetKind).toBe('path')
  })

  test('whose bytes are not UTF-8 is not read at all: its offsets could not be trusted', async () => {
    const bytes = encode(`${HEADER}# Title\n\nText.\n`)
    bytes[bytes.length - 2] = 0xff
    const derived = await deriveFile({ bytes, file: MARKDOWN })
    expect(derived).toEqual({ sections: [], links: [], chunks: [], unreadable: 'not-utf8' })
  })

  test('without a header is read whole, since nothing else could be meant', async () => {
    const derived = await deriveFile({ bytes: encode('# Title\n\ntext\n'), file: MARKDOWN })
    expect(derived.sections.map((section) => section.headingText)).toEqual(['Title'])
    expect(derived.chunks.map((chunk) => chunk.text)).toEqual(['text'])
  })

  test('without a header, and with a byte order mark, is read whole with the offsets of the file', async () => {
    const text = '# Title 😀\n\ntext [and](b.md) a link.\n'
    const bytes = new Uint8Array([...[0xef, 0xbb, 0xbf], ...encode(text)])
    const derived = await deriveFile({ bytes, file: MARKDOWN })
    // The parser skips the mark without counting it, so the text it is given starts after the mark.
    expect(derived.sections[0]?.startOffset).toBe(at(bytes, '# Title'))
    expect(derived.links[0]).toMatchObject({
      rawTarget: 'b.md',
      startOffset: at(bytes, 'b.md'),
      endOffset: at(bytes, 'b.md') + 4,
    })
  })

  test('whose body begins with a line of dashes keeps what stands down to the next one: the body is not read as a second header', async () => {
    const body =
      '---\nIntro paragraph, with [a link](other.md) and www.example.org.\n\nSecond paragraph.\n\n---\n\n## Section\n\ntext\n'
    const bytes = encode(`${HEADER}${body}`)
    const derived = await deriveFile({ bytes, file: MARKDOWN })
    expect(derived.chunks.map((chunk) => [chunk.sectionOrd, chunk.text])).toEqual([
      [null, 'Intro paragraph, with a link and www.example.org.\n\nSecond paragraph.'],
      [1, 'text'],
    ])
    expect(derived.links.map((link) => [link.kind, link.rawTarget])).toEqual([
      ['link', 'other.md'],
      ['autolink', 'www.example.org'],
    ])
    expect(derived.sections.map((section) => section.headingText)).toEqual(['Section'])

    // A title underlined with dashes closes the same text for a reader as a heading of its own.
    const setext = encode(`${HEADER}---\nIntroduction\n---\n\nText of the introduction.\n`)
    const read = await deriveFile({ bytes: setext, file: MARKDOWN })
    expect(read.sections.map((section) => [section.depth, section.headingText])).toEqual([
      [2, 'Introduction'],
    ])
    expect(read.chunks.map((chunk) => chunk.text)).toEqual(['Text of the introduction.'])
  })
})

describe('a file that is not Markdown', () => {
  test('of a text type is read as text: chunks without headings, and no outline and no links', async () => {
    const text = Array.from(
      { length: 300 },
      (_, line) => `id,name,amount\n${line},row ${line},12.50`,
    ).join('\n')
    for (const name of ['a/b/c/d.txt', 'a/b/c/d.csv', 'a/b/c/d.json', 'a/b/c/d.yaml']) {
      const derived = await deriveFile({
        bytes: encode(text),
        file: file(name),
      })
      expect(derived.sections).toEqual([])
      expect(derived.links).toEqual([])
      expect(derived.chunks.length).toBeGreaterThan(1)
      expect(
        derived.chunks.every((chunk) => chunk.sectionOrd === null && chunk.headingPath === ''),
      ).toBe(true)
      for (const chunk of derived.chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(CHUNK_TOKENS)
    }
  })

  test('of a text type with a null character keeps the replacement character', async () => {
    const derived = await deriveFile({
      bytes: new Uint8Array([...encode('a'), 0, ...encode('b')]),
      file: TEXT,
    })
    expect(derived.chunks.map((chunk) => chunk.text)).toEqual(['a\uFFFDb'])
  })

  test('that is not text gives nothing: the document is indexed by its title and summary', async () => {
    const derived = await deriveFile({
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0x00]),
      file: PDF,
    })
    expect(derived).toEqual({ sections: [], links: [], chunks: [] })
  })

  test('that is empty gives nothing', async () => {
    expect(await deriveFile({ bytes: new Uint8Array(), file: TEXT })).toEqual({
      sections: [],
      links: [],
      chunks: [],
    })
    expect(await deriveFile({ bytes: new Uint8Array(), file: MARKDOWN })).toEqual({
      sections: [],
      links: [],
      chunks: [],
    })
  })
})

describe("the repository's own documents", () => {
  const root = join(import.meta.dir, '../..')
  const pages = [
    'README.md',
    ...readdirSync(join(root, 'docs'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `docs/${name}`),
    ...readdirSync(join(root, 'docs/guide')).map((name) => `docs/guide/${name}`),
  ]

  test.each(pages)(
    '%s is read without a fault, and what it gives agrees with its bytes and its tree',
    async (page) => {
      const bytes = readFileSync(join(root, page))
      const derived = await deriveFile({ bytes, file: MARKDOWN })
      expect(derived.unreadable).toBeUndefined()
      const cut = (from: number, to: number) => decode(bytes.subarray(from, to))
      // Every section starts at a line of the file that opens a heading, and ends no later than the file. The offsets are read in the bytes, where a character may take more than one.
      for (const section of derived.sections) {
        expect(cut(section.startOffset, section.startOffset + 8)).toMatch(
          /^ {0,3}#{1,6} |^[^\n]+\n(=|-){3,}/,
        )
        expect(section.endOffset).toBeGreaterThan(section.startOffset)
        expect(section.endOffset).toBeLessThanOrEqual(bytes.length)
      }
      // Every target stands in the file where its row says.
      for (const link of derived.links) {
        expect(cut(link.startOffset, link.endOffset), `${page}: ${link.rawTarget}`).toBe(
          link.rawTarget,
        )
      }
      // Every chunk is within the budget, and names a section of the outline.
      const ords = new Set(derived.sections.map((section) => section.ord))
      for (const chunk of derived.chunks) {
        expect(chunk.tokenCount).toBeLessThanOrEqual(CHUNK_TOKENS)
        if (chunk.sectionOrd !== null) expect(ords.has(chunk.sectionOrd)).toBe(true)
      }
      // Every link, image and definition of the tree is found, with the target the parser read.
      const located = findHeader(bytes)
      // The text the pipeline parses, and read as it reads it: the body after the header, with no frontmatter in it.
      const { tree } = parseDocument(
        decode(bytes.subarray('block' in located ? located.block.bodyStart : textStartOf(bytes))),
        { frontmatter: !('block' in located) },
      )
      const inTree: string[] = []
      visit(tree, (node: Nodes) => {
        if (
          (node.type === 'link' || node.type === 'image' || node.type === 'definition') &&
          node.url !== ''
        ) {
          inTree.push(node.url)
        }
      })
      expect(derived.links.map((link) => link.target)).toEqual(expect.arrayContaining(inTree))
    },
  )
})
