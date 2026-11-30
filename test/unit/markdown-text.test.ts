import { describe, expect, test } from 'bun:test'
import type { Heading } from 'mdast'
import { parseDocument } from '../../src/markdown/parse'
import { anchorText, headingText, inlineText, textBlocksIn } from '../../src/markdown/text'

/**
 * The text of a document as a reader sees it (architecture.md, section 6.3):
 * what a chunk holds, what the outline holds for a heading.
 */

/** The text of the first block of a document, as `textBlocksIn` gives it. */
function firstBlock(text: string): string {
  return textBlocksIn(parseDocument(text).tree)[0]?.text ?? ''
}

/** The text of the first heading of a document. */
function firstHeading(text: string): string {
  const heading = parseDocument(text).tree.children[0]
  return heading?.type === 'heading' ? headingText(heading) : '(no heading)'
}

/** The blocks of a document: where each starts in the text (by the first characters standing there), and its text. */
function blocks(text: string): string[] {
  return textBlocksIn(parseDocument(text).tree).map(
    (block) =>
      `${JSON.stringify(text.slice(block.start, block.start + 6))} ${JSON.stringify(block.text)}`,
  )
}

describe('the text of a paragraph', () => {
  test('keeps the words and drops the markup: a link, emphasis, code, an image, a deletion, a link by reference', () => {
    expect(
      firstBlock(
        'A [link](/x "t") and *emphasis* and **strong** and `code` and ![alt text](i.png) and ~~gone~~ and [by reference][r].\n\n[r]: /r\n',
      ),
    ).toBe('A link and emphasis and strong and code and alt text and gone and by reference.')
  })

  test('drops raw HTML and the mark of a footnote, and keeps the text around them', () => {
    expect(
      firstBlock('See <a href="/x">the docs</a> for more. A note[^1] here.\n\n[^1]: The note.\n'),
    ).toBe('See the docs for more. A note here.')
  })

  test('reads character references and escapes as a reader does', () => {
    expect(firstBlock('Fish &amp; chips, 1 &lt; 2, a\\*literal\\* star.')).toBe(
      'Fish & chips, 1 < 2, a*literal* star.',
    )
  })

  test('a soft line break is a space, and a hard one a line break', () => {
    expect(firstBlock('Line one\nline two\n\nnot in the paragraph')).toBe('Line one line two')
    expect(firstBlock('Line one  \nline two\n\nnext')).toBe('Line one\nline two')
    expect(firstBlock('Line one\\\nline two\n\nnext')).toBe('Line one\nline two')
  })

  test('a br or an hr tag inside a paragraph is a line break, whatever its case and its attributes', () => {
    expect(firstBlock('Line one<br>line two\n\nnext')).toBe('Line one\nline two')
    expect(firstBlock('Line one<BR CLASS="x"/>line two\n\nnext')).toBe('Line one\nline two')
    expect(firstBlock('Before<hr>after\n\nnext')).toBe('Before\nafter')
    // In a cell of a table, where a line break is a space.
    expect(textBlocksIn(parseDocument('| a |\n|---|\n| one<br>two |\n').tree)[0]?.text).toBe(
      'a\none two',
    )
    // Any other raw HTML between two words joins them, as a browser shows them; a comment with a space on each side keeps them.
    expect(firstBlock('a<b>b</b>c and a <!-- comment -->c.')).toBe('abc and a c.')
  })

  test('is one trimmed line, however the source is spaced', () => {
    expect(firstBlock('   Padded   text   here.   ')).toBe('Padded text here.')
  })

  test('an image by reference gives its alternative text, and a reference that is never defined stays as it is written', () => {
    const { tree } = parseDocument('![ref][r] ![nope][nope]\n\n[r]: r.png\n')
    expect(inlineText(tree.children[0] as never)).toBe('ref ![nope][nope]')
  })

  test('a node that holds nothing gives nothing', () => {
    const { tree } = parseDocument('***\n\n<x>\n')
    expect(tree.children.map((node) => inlineText(node))).toEqual(['', ''])
  })
})

describe('the text of a heading', () => {
  test('is in one line: code and the text of a link kept, an image and raw HTML left out', () => {
    expect(firstHeading('# A `code` *em* [link](/x) ![img](i.png) <b>html</b>\n')).toBe(
      'A code em link html',
    )
  })

  test('collapses the whitespace of the source', () => {
    expect(firstHeading('#  Spaced   out\t heading  ')).toBe('Spaced out heading')
  })

  test('reads a line break tag as a space', () => {
    expect(firstHeading('# A<br>B\n')).toBe('A B')
  })

  test('is read for its anchor as it stands: every space kept, an image and raw HTML nothing', () => {
    const heading = parseDocument('# A `code` *em* [link](/x) ![img](i.png) <b>html</b>\n').tree
      .children[0]
    expect(heading !== undefined && anchorText(heading as Heading)).toBe('A code em link  html')
  })
})

describe('the blocks of a document that carry text', () => {
  test('a paragraph a block, a code block one, and a table one with a line a row', () => {
    const text =
      'First.\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| [x](/t) `c` | **d** |\n\nLast.\n'
    expect(blocks(text)).toEqual([
      `${JSON.stringify(text.slice(0, 6))} "First."`,
      `${JSON.stringify(text.slice(text.indexOf('```ts'), text.indexOf('```ts') + 6))} "const a = 1;"`,
      `${JSON.stringify(text.slice(text.indexOf('| a |'), text.indexOf('| a |') + 6))} "a | b\\nx c | d"`,
      `${JSON.stringify(text.slice(text.indexOf('Last.'), text.indexOf('Last.') + 6))} "Last."`,
    ])
  })

  test('a code block keeps its lines and its indentation, with CRLF read as LF', () => {
    expect(firstBlock('```\r\n  indented line\r\n\r\n    more\r\n```\r\n')).toBe(
      '  indented line\n\n    more',
    )
    expect(firstBlock('    indented code\n    second line\n')).toBe('indented code\nsecond line')
  })

  test('the paragraphs of list items and of a quotation are blocks, in the order of the text, each where its text starts', () => {
    // The paragraph of a list item starts after its marker, and the paragraph of a quotation after its `>`.
    const text = '- one\n- two\n  - nested\n\n> quoted\n> lines\n'
    expect(blocks(text)).toEqual([
      `${JSON.stringify(text.slice(text.indexOf('one'), text.indexOf('one') + 6))} "one"`,
      `${JSON.stringify(text.slice(text.indexOf('two'), text.indexOf('two') + 6))} "two"`,
      `${JSON.stringify(text.slice(text.indexOf('nested'), text.indexOf('nested') + 6))} "nested"`,
      `${JSON.stringify(text.slice(text.indexOf('quoted'), text.indexOf('quoted') + 6))} "quoted lines"`,
    ])
  })

  test('carry nothing from a heading, from the frontmatter, from raw HTML or from a definition', () => {
    expect(
      blocks(
        '---\ntitle: a\n---\n\n# Heading text\n\n<div>block html</div>\n\nInline <b>html</b>.\n\n[r]: /ref\n',
      ),
    ).toEqual([expect.stringContaining('"Inline html."')])
  })

  test('leave out a block whose text is empty', () => {
    expect(blocks('![](i.png)\n\n<!-- a comment -->\n\n&nbsp;\n')).toEqual([])
  })

  test('a null character of the file is the replacement character, which the store keeps', () => {
    expect(firstBlock('a\u0000b')).toBe('a\uFFFDb')
  })
})
