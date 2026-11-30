import { describe, expect, test } from 'bun:test'
import { parseDocument } from '../../src/markdown/parse'
import {
  attributesIn,
  classifyTarget,
  decodeEntities,
  type ExtractedLink,
  linksIn,
} from '../../src/markdown/references'
import { sourceFrom } from '../../src/markdown/source'

/**
 * Every reference of a document with its position (FR-K2; R1.8). Each test
 * slices the text between the offsets a reference gives and holds it to the
 * target as it is written, which is what the rewriting of a link relies on
 * (R1.11).
 */

const encode = (text: string) => new TextEncoder().encode(text)

/** The references of a text, as the module reads them, with the text they were read from. */
function linksOf(text: string, startLine = 1): (ExtractedLink & { readonly written: string })[] {
  const source = sourceFrom(encode(text), { startLine })
  if ('problem' in source) throw new Error('not UTF-8')
  return linksIn(parseDocument(source.text), source).map((link) => ({
    ...link,
    written: source.text.slice(link.start, link.end),
  }))
}

/** The references of a text as `[kind target]`, without their positions. */
const found = (text: string): string[] =>
  linksOf(text).map((link) => `[${link.kind} ${link.rawTarget}]`)

describe('finding a target wherever Markdown hides one', () => {
  test('an inline link, with a title in each of the three forms, and without one', () => {
    expect(found('[a](/x "t") [b](/y \'t\') [c](/z (t)) [d](/w)')).toEqual([
      '[link /x]',
      '[link /y]',
      '[link /z]',
      '[link /w]',
    ])
  })

  test('a destination in angle brackets, with spaces in it; and one with parentheses of its own', () => {
    expect(found('[a](</x y/z>) [b](/p(a)) [c](/q(a(b))c)')).toEqual([
      '[link /x y/z]',
      '[link /p(a)]',
      '[link /q(a(b))c]',
    ])
  })

  test('keeps the target as it is written, and reads it as the parser does', () => {
    const links = linksOf('[a](/x?a=1&amp;b=2) [b](/x\\(y\\)) [c](/x%20y/é.dart)')
    expect(links.map((link) => [link.rawTarget, link.written, link.target])).toEqual([
      ['/x?a=1&amp;b=2', '/x?a=1&amp;b=2', '/x?a=1&b=2'],
      ['/x\\(y\\)', '/x\\(y\\)', '/x(y)'],
      ['/x%20y/é.dart', '/x%20y/é.dart', '/x%20y/é.dart'],
    ])
  })

  test('an image, with its alternative text holding markup, and one by reference', () => {
    expect(found('![alt *em* `code`](i.png "title")\n\n![ref][r]\n\n[r]: r.png')).toEqual([
      '[image i.png]',
      '[definition r.png]',
    ])
  })

  test('a definition, and no second row for the links that use it', () => {
    expect(
      found(
        'See [the spec][spec], [it][], and [spec].\n\n[spec]: https://example.org "The spec"\n',
      ),
    ).toEqual(['[definition https://example.org]'])
  })

  test('a definition that nothing uses is a reference too', () => {
    expect(found('[unused]: /u.md\n')).toEqual(['[definition /u.md]'])
  })

  test('a reference that is never defined is not a link: there is no target written', () => {
    expect(found('[a][nope] ![b][nope] [shortcut]')).toEqual([])
  })

  test('a link written with an empty target stands between its parentheses', () => {
    const links = linksOf('ab [x]() cd')
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ kind: 'link', rawTarget: '', target: '', start: 7, end: 7 })
    expect(links[0]?.written).toBe('')
  })

  test('in a heading, a table cell, a list item and a quotation, each at its place in the whole text', () => {
    const text =
      '# Heading with [d](/h)\n\n> quote [a](/q) text\n\n- item [b](/i)\n\n| h |\n|---|\n| [c](/t) |\n\nSetext [e](/s)\n=========\n'
    const links = linksOf(text)
    expect(links.map((link) => [link.rawTarget, link.line, link.column, link.written])).toEqual([
      ['/h', 1, 20, '/h'],
      ['/q', 3, 13, '/q'],
      ['/i', 5, 12, '/i'],
      ['/t', 9, 7, '/t'],
      ['/s', 11, 12, '/s'],
    ])
  })

  test('inside the label of another link, where the inner target comes first', () => {
    expect(found('[![img](i.png)](outer.md) [a [b] c](/x) [`]`](/code)')).toEqual([
      '[image i.png]',
      '[link outer.md]',
      '[link /x]',
      '[link /code]',
    ])
  })
})

describe('nowhere else', () => {
  test('inside fenced code, with backticks or with tildes, however many', () => {
    expect(
      found('```\n[a](/one)\n```\n\n~~~~\n[b](/two)\n~~~~\n\n```md\n<x>\n[c](/three)\n'),
    ).toEqual([])
  })

  test('inside indented code, and inside inline code', () => {
    expect(found('    [a](/indented)\n\nA `[b](/inline)` in prose.')).toEqual([])
  })
})

describe('autolinks', () => {
  test('in angle brackets: the address is the target, without the brackets; an address of email gains mailto:', () => {
    const links = linksOf('<https://auto.link/x> and <mail@example.org>')
    expect(links.map((link) => [link.kind, link.rawTarget, link.target, link.written])).toEqual([
      ['autolink', 'https://auto.link/x', 'https://auto.link/x', 'https://auto.link/x'],
      ['autolink', 'mail@example.org', 'mailto:mail@example.org', 'mail@example.org'],
    ])
  })

  test('written bare, as GitHub-flavoured Markdown makes them: the text is the target, with the scheme a browser assumes', () => {
    const links = linksOf('See www.example.org/x, https://bare.example.org and mail@example.org.')
    expect(links.map((link) => [link.kind, link.rawTarget, link.target])).toEqual([
      ['autolink', 'www.example.org/x', 'http://www.example.org/x'],
      ['autolink', 'https://bare.example.org', 'https://bare.example.org'],
      ['autolink', 'mail@example.org', 'mailto:mail@example.org'],
    ])
  })

  test('none inside code', () => {
    expect(found('```\nwww.example.org <https://x.org>\n```\n\n`www.example.org`')).toEqual([])
  })
})

describe('raw HTML', () => {
  test('the href of a link and the src of an image, each where its value stands', () => {
    const text = `<a href="/from-html?a=1&amp;b=2" class="x">text</a> and <img src='single.png' alt="a">\n\n<div>\n  <p href="/block">block</p>\n  <img src="b.png">\n</div>\n`
    const links = linksOf(text)
    expect(links.map((link) => [link.kind, link.rawTarget, link.target, link.written])).toEqual([
      ['html', '/from-html?a=1&amp;b=2', '/from-html?a=1&b=2', '/from-html?a=1&amp;b=2'],
      ['html', 'single.png', 'single.png', 'single.png'],
      ['html', '/block', '/block', '/block'],
      ['html', 'b.png', 'b.png', 'b.png'],
    ])
  })

  test('the value of the attribute, without its quotes, in a tag written over several lines', () => {
    const text = 'x <a\n  class="x"\n  href =\n  "/spaced">y</a>'
    const links = linksOf(text)
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ rawTarget: '/spaced', written: '/spaced', line: 4, column: 4 })
  })

  test('is not read where the parser itself reads none: a tag whose closing bracket stands on a line of its own is text to it', () => {
    // The limit of the parser's grammar for a tag inside a paragraph (architecture.md, section 6.3).
    expect(found('x <a href="/e"\n>y</a>')).toEqual([])
  })

  test('a value without quotes, and an attribute written in capitals', () => {
    expect(found('<img src=plain.png><A HREF="/upper">x</A><link href=\'s.css\'>')).toEqual([
      '[html plain.png]',
      '[html /upper]',
      '[html s.css]',
    ])
  })

  test('is not read in a comment, in the content of a script or a style element, or in text that is no tag', () => {
    expect(
      found(
        '<!-- <a href="commented"> -->\n\n<script src="s.js">\nvar a = "<a href=\'x\'>";\n</script>\n\n<style>\na[href="y"] {}\n</style>\n\n<p>a < b and 3<x</p>\n',
      ),
    ).toEqual(['[html s.js]'])
  })

  test('in a script element that another tag closes only later', () => {
    expect(
      found(
        '<script type="text/template"><a href="/not-read"></script>\n\n<a href="/read">x</a>\n',
      ),
    ).toEqual(['[html /read]'])
  })

  test('in no script or style element written in capitals, since HTML reads the name of a tag without regard to its case', () => {
    expect(
      found(
        '<SCRIPT>\nvar a = "<a href=\'/not-read\'>";\n</SCRIPT>\n\n<Style Type="text/css">\na[href="/not-read-either"] {}\n</STYLE>\n\n<SCRIPT SRC="/read.js"></SCRIPT>\n',
      ),
    ).toEqual(['[html /read.js]'])
  })

  test('none inside code fences', () => {
    expect(found('```\n<a href="/in-code">\n```\n')).toEqual([])
  })
})

describe('wiki links', () => {
  test('in each of the forms a wiki writes, the label left out of the target', () => {
    const text =
      'See [[Page]] and [[Folder/Page#Heading|the label]] and [[#Local]] and ![[image.png]].'
    const links = linksOf(text)
    expect(links.map((link) => [link.kind, link.rawTarget, link.written])).toEqual([
      ['wiki', 'Page', 'Page'],
      ['wiki', 'Folder/Page#Heading', 'Folder/Page#Heading'],
      ['wiki', '#Local', '#Local'],
      ['wiki', 'image.png', 'image.png'],
    ])
    // The line and the column of `Page`, after `See [[`.
    expect(links[0]).toMatchObject({ line: 1, column: 7 })
  })

  test('a pair of empty brackets is not a link, and none stands inside code', () => {
    expect(found('[[]] and a `[[]]` and\n\n```\n[[in-code]]\n```\n')).toEqual([])
  })

  test('the target is taken as it is written, where the parser decodes the text around it', () => {
    const links = linksOf('a &amp; [[a&amp;b]]')
    expect(links.map((link) => link.rawTarget)).toEqual(['a&amp;b'])
  })
})

describe('the place of a target', () => {
  test('is given in UTF-16 units of the text, and counted from the line the text starts on', () => {
    // The second line of the text holds an emoji (two units) before the link.
    const text = 'first line\n😀 [a](/x) é\n'
    const links = linksOf(text, 40)
    expect(links[0]).toMatchObject({ line: 41, column: 8, start: 18, end: 20 })
    expect(text.slice(18, 20)).toBe('/x')
  })

  test('with CRLF line endings, and a line that ends in a lone carriage return', () => {
    const links = linksOf('a\r\n[a](/crlf) b\r[a](/cr) c\n')
    expect(links.map((link) => [link.rawTarget, link.line, link.column])).toEqual([
      ['/crlf', 2, 5],
      ['/cr', 3, 5],
    ])
  })

  test('come in the order in which they stand in the text', () => {
    const links = linksOf('[b](/2) ![a](/1)\n\n[c](/3)')
    expect(links.map((link) => link.start)).toEqual(
      [...links.map((link) => link.start)].sort((a, b) => a - b),
    )
  })
})

describe('what a target names', () => {
  test.each([
    ['https://example.org/a?b=1#c', 'external', 'c'],
    ['HTTPS://EXAMPLE.ORG', 'external', null],
    ['mailto:a@b.org', 'external', null],
    ['ftp://files/x', 'external', null],
    ['javascript:alert(1)', 'external', null],
    ['//example.org/x', 'external', null],
    ['#goals', 'fragment', 'goals'],
    ['#', 'fragment', ''],
    ['', 'fragment', null],
    ['?page=2', 'fragment', null],
    ['?page=2#top', 'fragment', 'top'],
    ['./?page=2', 'path', null],
    ['01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a', 'id', null],
    ['01A228B1-6888-7E41-9A6B-8F2D4C1E9B7A#top', 'id', 'top'],
    ['/applications/checkout/prd/x.md', 'path', null],
    ['../other/doc.md#section', 'path', 'section'],
    ['./x.md', 'path', null],
    ['x.md?a=1#b', 'path', 'b'],
    ['architecture.md', 'path', null],
    ['a#b#c', 'path', 'b#c'],
  ] as const)('%s is %s with the fragment %s', (target, kind, fragment) => {
    expect(classifyTarget(target)).toEqual({ targetKind: kind, fragment })
  })
})

describe('reading the tags of raw HTML', () => {
  test.each([
    '<a href="/x">',
    '<a href="/x"',
    '<a href="/x',
    '<!-- never closed <a href="/x">',
    '<!-- <a href="/x"> -->',
    '<![CDATA[ <a href="/x"> ]]>',
    '<?php echo "<a href=\'/x\'>"; ?>',
    '<!DOCTYPE html><a href="/x">',
    '<script>never closed <a href="/x">',
    '<style>a[href="/x"]',
    '<a "href=/x">',
    '<a == href="/x">',
    '<a href=="/x">',
    '<a href',
    '<a href=',
    '<a href="',
    "<a href='",
    '<<<<a href="/x">',
    '<a\thref\t=\t"/x">',
    '<A HREF="/x">',
    '<img src=x.png >',
    '<img src=x.png/>',
    '<',
    '<>',
    '< a href="/x">',
    '',
  ])('%j', (html) => {
    const attributes = attributesIn(html)
    for (const attribute of attributes) {
      expect(html.slice(attribute.start, attribute.end)).toBeDefined()
      expect(attribute.start).toBeLessThanOrEqual(attribute.end)
      expect(attribute.end).toBeLessThanOrEqual(html.length)
    }
  })

  test('gives each value where it stands, quoted or not, and reads no tag inside the value of another attribute', () => {
    const html = `<a href="/a" data-x="<img src='/decoy'>"><img src=b.png /><link href='/c.css'>`
    const attributes = attributesIn(html)
    expect(
      attributes.map((attribute) => [attribute.value, html.slice(attribute.start, attribute.end)]),
    ).toEqual([
      ['/a', '/a'],
      ['b.png', 'b.png'],
      ['/c.css', '/c.css'],
    ])
  })
})

describe('the entities of HTML', () => {
  test('the five of XML and the numeric ones are decoded; anything else stays', () => {
    expect(
      decodeEntities('a&amp;b&lt;c&gt;d&quot;e&apos;f&#x41;&#66;&AMP;&LT;&nope;&#xZZ;&#0;&#xD800;'),
    ).toBe('a&b<c>d"e\'fAB&<&nope;&#xZZ;&#0;&#xD800;')
  })
})
