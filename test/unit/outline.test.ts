import { describe, expect, test } from 'bun:test'
import { anchorOf, headingSlugger } from '../../src/markdown/anchors'
import { outlineIn } from '../../src/markdown/outline'
import { parseDocument } from '../../src/markdown/parse'

/** The outline of a text: each heading as `depth:text#slug@start..end`, with the headings above it. */
function outline(text: string): string[] {
  return outlineIn(parseDocument(text).tree, text.length).map(
    (heading) =>
      `${heading.depth}:${heading.text}#${heading.slug}@${heading.start}..${heading.end}[${heading.ancestors.join(',')}]`,
  )
}

/** What each section of a text covers, by the first characters of its bytes. */
const covers = (text: string): string[] =>
  outlineIn(parseDocument(text).tree, text.length).map((heading) =>
    JSON.stringify(text.slice(heading.start, Math.min(heading.end, heading.start + 9))),
  )

describe('the anchor of a heading', () => {
  test('is the text in lower case without punctuation, each space a hyphen', () => {
    expect(anchorOf('Goals and Non-goals')).toBe('goals-and-non-goals')
    expect(anchorOf('What is `MDocument`? (R1.8)')).toBe('what-is-mdocument-r18')
    expect(anchorOf('İstanbul, straße and 文件')).toBe('i̇stanbul-straße-and-文件')
  })

  test('trims nothing and makes no two spaces one, as GitHub does: the hyphen of a space stays beside a character that was dropped', () => {
    // The first five anchors were read on GitHub itself on 2026-11-30, in two public READMEs. A variation selector is a mark, and stays.
    expect(anchorOf('🚀 Project Structure')).toBe('-project-structure')
    expect(anchorOf('Installation 🚀')).toBe('installation-')
    expect(anchorOf('Prebuilt APK (Recommended) 📦')).toBe('prebuilt-apk-recommended-')
    expect(anchorOf('Setting Up the Soulseek Indexer:')).toBe('setting-up-the-soulseek-indexer')
    expect(anchorOf('YouTube Bot Detection ⚠️')).toBe('youtube-bot-detection-\ufe0f')
    expect(anchorOf('  Padded  ')).toBe('--padded--')
    expect(anchorOf('Getting  started')).toBe('getting--started')
  })

  test('keeps the letters of every language, the digits, the marks, the underscore and the hyphen', () => {
    expect(anchorOf('naïve début ünïcödé 日本語')).toBe('naïve-début-ünïcödé-日本語')
    expect(anchorOf('under_score and hy-phen 123')).toBe('under_score-and-hy-phen-123')
  })

  test('gives a heading that repeats an earlier one a number after it', () => {
    const slugOf = headingSlugger()
    expect([
      slugOf('Goals'),
      slugOf('Other'),
      slugOf('Goals'),
      slugOf('goals'),
      slugOf('Goals'),
    ]).toEqual(['goals', 'other', 'goals-1', 'goals-2', 'goals-3'])
  })
})

describe('the outline of a document', () => {
  test('has a heading for each level, from 1 to 6, and nothing for the seventh', () => {
    // The offsets are taken from the text itself: where each heading line stands. Each heading here is deeper than the one before, so no section ends before the end of the document.
    const lines = ['# One', '## Two', '### Three', '#### Four', '##### Five', '###### Six']
    const text = `${lines[0]}\n\nText that is no heading\n\n${lines.slice(1).join('\n\n')}\n\n####### Seven\n`
    const starts = lines.map((line) => text.indexOf(line))
    expect(outline(text)).toEqual([
      `1:One#one@${starts[0]}..${text.length}[]`,
      `2:Two#two@${starts[1]}..${text.length}[0]`,
      `3:Three#three@${starts[2]}..${text.length}[0,1]`,
      `4:Four#four@${starts[3]}..${text.length}[0,1,2]`,
      `5:Five#five@${starts[4]}..${text.length}[0,1,2,3]`,
      `6:Six#six@${starts[5]}..${text.length}[0,1,2,3,4]`,
    ])
  })

  test('finds the forms Markdown has for a heading', () => {
    const text =
      'Title\n=====\n\nSubtitle\n---\n\n## Closing hashes ##\n\n   ### Indented by three\n\n> ## In a quotation\n\n- ### In a list item\n\nA *emphasis*, `code` and [a link](/x) in a heading\n-----\n'
    expect(outline(text).map((line) => line.slice(0, line.indexOf('@')))).toEqual([
      '1:Title#title',
      '2:Subtitle#subtitle',
      '2:Closing hashes#closing-hashes',
      '3:Indented by three#indented-by-three',
      '2:In a quotation#in-a-quotation',
      '3:In a list item#in-a-list-item',
      '2:A emphasis, code and a link in a heading#a-emphasis-code-and-a-link-in-a-heading',
    ])
  })

  test('takes nothing inside code for a heading, nor a hash that opens none', () => {
    const text =
      '#Not a heading\n\n```\n# in a fence\n```\n\n    # indented code\n\n\\# Escaped\n\nA `# code` and # loose text\n\n# Real\n'
    expect(outline(text)).toEqual([`1:Real#real@${text.indexOf('# Real')}..${text.length}[]`])
  })

  test('a section ends where the next heading of its level or above begins', () => {
    expect(
      covers('# A\n\ntext\n\n## B\n\ntext\n\n### C\n\ntext\n\n## D\n\ntext\n\n# E\n\ntext\n'),
    ).toEqual([
      JSON.stringify('# A\n\ntext'),
      JSON.stringify('## B\n\ntex'),
      JSON.stringify('### C\n\nte'),
      JSON.stringify('## D\n\ntex'),
      JSON.stringify('# E\n\ntext'),
    ])
  })

  test('the last section runs to the end of the document', () => {
    const text = '# Only\n\nSome text.\n\nMore of it.\n'
    const [heading] = outlineIn(parseDocument(text).tree, text.length)
    expect(heading?.end).toBe(text.length)
  })

  test('has no section for a document without a heading', () => {
    expect(outline('Just text.\n\nAnd more.\n')).toEqual([])
    expect(outline('')).toEqual([])
  })

  test('gives each heading the anchor of the text as GitHub reads it, not of the text in one line', () => {
    // An image leaves its alternative text out and its space in, so the anchor begins with a hyphen, and an emoji at the end leaves the hyphen of the space before it: both read on GitHub itself on 2026-11-30, with the number of the repeat. A line break inside a heading is no space, by the rule of the reference slugger.
    const text = [
      '#### ![logo](../resources/course_logo.png) [NLP Course For You](https://example.org)',
      '',
      '#### ![logo](../resources/course_logo.png) [NLP Course For You](https://example.org)',
      '',
      'Goals 😀',
      '===',
      '',
      'Two',
      'lines',
      '-----',
      '',
    ].join('\n')
    expect(
      outlineIn(parseDocument(text).tree, text.length).map((heading) => [
        heading.text,
        heading.slug,
      ]),
    ).toEqual([
      ['NLP Course For You', '-nlp-course-for-you'],
      ['NLP Course For You', '-nlp-course-for-you-1'],
      ['Goals 😀', 'goals-'],
      ['Two lines', 'twolines'],
    ])
  })
})
