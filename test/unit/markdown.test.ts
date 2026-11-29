import { describe, expect, test } from 'bun:test'
import { firstParagraph, parseMarkdown } from '../../src/markdown/parse'

describe('the Markdown parser', () => {
  test('gives the header as the first node of a document that has one', () => {
    const tree = parseMarkdown('---\ntitle: a\n---\n\n# Heading\n\nText\n')
    expect(tree.children.map((node) => node.type)).toEqual(['yaml', 'heading', 'paragraph'])
    expect(tree.children[0]).toMatchObject({ type: 'yaml', value: 'title: a' })
  })

  test('parses GitHub-flavoured Markdown, so that a table is one block and not text', () => {
    const tree = parseMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n')
    expect(tree.children.map((node) => node.type)).toEqual(['table'])
  })
})

describe('the first paragraph of a text', () => {
  test('is the first block of prose at the top level, as plain text', () => {
    const body = [
      '# Title',
      '',
      '> An epigraph.',
      '',
      '- a list item',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '```',
      'code',
      '```',
      '',
      '<!-- a comment -->',
      '',
      '## Section',
      '',
      'The **first** paragraph, with [a link](https://example.org "a title") and `code`.',
      '',
      'The second paragraph.',
    ].join('\n')
    expect(firstParagraph(body, false, 500)).toBe('The first paragraph, with a link and code.')
  })

  test('joins the lines of a paragraph that is wrapped, and trims it', () => {
    expect(firstParagraph('Line one\nline two\n\nNext', false, 500)).toBe('Line one line two')
    expect(firstParagraph('  Padded  ', false, 500)).toBe('Padded')
  })

  test('is cut to the limit it is given, by characters and not by units of the string', () => {
    const long = `${'ab '.repeat(100)}\n\nNext`
    expect(firstParagraph(long, false, 7)).toBe('ab ab a')
    expect(firstParagraph('😀😀😀😀😀', false, 3)).toBe('😀😀😀')
  })

  test('is nothing when the text has no paragraph', () => {
    expect(firstParagraph('', false, 500)).toBeUndefined()
    expect(firstParagraph('# Only a heading\n', false, 500)).toBeUndefined()
    expect(firstParagraph('```\ncode\n```', false, 500)).toBeUndefined()
    expect(firstParagraph('[ref]: https://example.org\n', false, 500)).toBeUndefined()
    expect(firstParagraph('<!-- an HTML comment -->', false, 500)).toBeUndefined()
  })

  test('is left out near the end of a text that is cut, where the missing line could change it', () => {
    // The line that follows could be the underline that makes this a heading, or a continuation of the paragraph.
    expect(firstParagraph('A paragraph', true, 500)).toBeUndefined()
    expect(firstParagraph('A paragraph\n', true, 500)).toBeUndefined()
    expect(firstParagraph('A paragraph\nLine two\n', true, 500)).toBeUndefined()
  })

  test('stands once the line after it is in the text, since no later line can reach it', () => {
    // A blank line closes it, and so does the start of any other block.
    expect(firstParagraph('A paragraph\n\n', true, 500)).toBe('A paragraph')
    expect(firstParagraph('A paragraph\n\nx\n', true, 500)).toBe('A paragraph')
    expect(firstParagraph('A paragraph\n- an item\n', true, 500)).toBe('A paragraph')
  })

  test('reads a link whose definition is in the text as its text, and one whose definition is elsewhere as it is written', () => {
    expect(
      firstParagraph('See [the spec][spec].\n\n[spec]: https://example.org\n', false, 500),
    ).toBe('See the spec.')
    expect(firstParagraph('See [the spec][spec].\n\nNext\n', true, 500)).toBe(
      'See [the spec][spec].',
    )
  })

  test('is read to the end of a text that is whole, however close to its end it lies', () => {
    expect(firstParagraph('Only a paragraph', false, 500)).toBe('Only a paragraph')
    expect(firstParagraph('# Title\n\nLast line', false, 500)).toBe('Last line')
  })
})
