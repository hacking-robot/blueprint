import { describe, expect, test } from 'bun:test'
import {
  findHeader,
  type HeaderBlock,
  headerText,
  MAX_HEADER_BYTES,
  withHeaderText,
} from '../../src/markdown/header/frontmatter'
import { parseMarkdown } from '../../src/markdown/parse'
import { encode } from '../helpers/header'

const BOM = '\uFEFF'

function located(text: string): HeaderBlock {
  const location = findHeader(encode(text))
  if ('problem' in location) throw new Error(`no header: ${location.problem}`)
  return location.block
}

function problem(text: string): string {
  const location = findHeader(encode(text))
  return 'problem' in location ? location.problem : 'none'
}

describe('finding the header of a Markdown file', () => {
  test('lies between a first line --- and a line ---, and the body starts after that line', () => {
    const text = '---\ntitle: a\n---\n\nbody\n'
    const block = located(text)
    expect(block).toEqual({
      start: 0,
      contentStart: 4,
      contentEnd: 13,
      bodyStart: 17,
      lineEnding: '\n',
    })
    expect(text.slice(block.contentStart, block.contentEnd)).toBe('title: a\n')
    expect(text.slice(block.bodyStart)).toBe('\nbody\n')
  })

  test('reads the text between the fences as it is written, endings included', () => {
    const text = '---\ntitle: a\nowners: [x]\n---\n'
    expect(headerText(encode(text), located(text))).toEqual({ text: 'title: a\nowners: [x]\n' })
  })

  test('accepts CRLF line endings, and names them for lines written later', () => {
    const text = '---\r\ntitle: a\r\n---\r\n\r\nbody\r\n'
    const block = located(text)
    expect(block.lineEnding).toBe('\r\n')
    expect(text.slice(0, block.start)).toBe('')
    expect(text.slice(block.start, block.contentStart)).toBe('---\r\n')
    expect(text.slice(block.contentStart, block.contentEnd)).toBe('title: a\r\n')
    expect(text.slice(block.contentEnd, block.bodyStart)).toBe('---\r\n')
    expect(text.slice(block.bodyStart)).toBe('\r\nbody\r\n')
  })

  test('leaves a byte order mark alone, before the opening fence', () => {
    // Offsets are in bytes, and the mark takes three of them.
    const bytes = encode(`${BOM}---\r\ntitle: a\r\n---\r\nbody`)
    const block = located(`${BOM}---\r\ntitle: a\r\n---\r\nbody`)
    const piece = (from: number, to: number): string => decodeBytes(bytes.subarray(from, to))
    expect(block.start).toBe(3)
    expect(piece(0, block.start)).toBe(BOM)
    expect(piece(block.start, block.contentStart)).toBe('---\r\n')
    expect(piece(block.contentStart, block.contentEnd)).toBe('title: a\r\n')
    expect(piece(block.contentEnd, block.bodyStart)).toBe('---\r\n')
    expect(piece(block.bodyStart, bytes.length)).toBe('body')
    expect(headerText(bytes, block)).toEqual({ text: 'title: a\r\n' })
  })

  test('reads an empty header', () => {
    const block = located('---\n---\n\nbody\n')
    expect(block.contentStart).toBe(4)
    expect(block.contentEnd).toBe(4)
    expect(headerText(encode('---\n---\n'), block)).toEqual({ text: '' })
  })

  test('accepts spaces and tabs after either fence, and no line ending at the end of the file', () => {
    const text = '--- \t\ntitle: a\n---  \t'
    const block = located(text)
    expect(text.slice(0, block.contentStart)).toBe('--- \t\n')
    expect(text.slice(block.contentStart, block.contentEnd)).toBe('title: a\n')
    expect(text.slice(block.contentEnd, block.bodyStart)).toBe('---  \t')
    expect(text.slice(block.bodyStart)).toBe('')
    expect('---\ntitle: a\n---'.slice(located('---\ntitle: a\n---').bodyStart)).toBe('')
  })

  test('takes the first line that is only ---, so four dashes are part of the header', () => {
    const text = '---\ntitle: a\n----\nmore: 1\n---\nbody'
    const block = located(text)
    expect(headerText(encode(text), block)).toEqual({ text: 'title: a\n----\nmore: 1\n' })
    expect(text.slice(block.bodyStart)).toBe('body')
  })
})

describe('a file without a header', () => {
  const missing: [string, string][] = [
    ['an empty file', ''],
    ['text before the fence', '# Title\n\n---\nnot a header\n'],
    ['a blank line before the fence', '\n---\ntitle: a\n---\n'],
    ['an indented opening fence', ' ---\ntitle: a\n---\n'],
    ['four dashes', '----\ntitle: a\n----\n'],
    ['text on the opening line', '--- title\n---\n'],
    ['a lone opening fence', '---'],
    ['two fences on one line', '------'],
  ]
  for (const [name, text] of missing) {
    test(`has none with ${name}`, () => {
      expect(problem(text)).toBe('missing')
    })
  }

  const unclosed: [string, string][] = [
    ['no closing fence', '---\ntitle: a\n\nbody\n'],
    ['an indented closing fence', '---\ntitle: a\n ---\n'],
    ['a closing line with text after the dashes', '---\ntitle: a\n--- x\n'],
  ]
  for (const [name, text] of unclosed) {
    test(`is not closed with ${name}`, () => {
      expect(problem(text)).toBe('unclosed')
    })
  }

  test('is refused when its first line ends with a lone carriage return, which is neither LF nor CRLF', () => {
    expect(problem('---\rtitle: a\r---\r')).toBe('lone-cr')
  })

  test('is refused when it is larger than 64 KiB', () => {
    const filler = `summary: "${'a'.repeat(70)}"\n`
    const size = `---\n${filler}---\n`.length
    const atLimit = `---\n${filler.repeat(Math.floor((MAX_HEADER_BYTES - 5) / filler.length))}---\n`
    expect(atLimit.length).toBeLessThanOrEqual(MAX_HEADER_BYTES)
    expect(problem(atLimit)).toBe('none')
    expect(
      problem(atLimit.replace('---\n', `---\n${'b: '.repeat((MAX_HEADER_BYTES - size) / 3)}\n`)),
    ).toBe('too-large')
  })
})

describe('the text of a header', () => {
  test('is refused when it is not UTF-8, naming the first line that cannot be read', () => {
    const latin1 = new Uint8Array([
      ...encode('---\ntitle: a\nsummary: "caf'),
      0xe9,
      ...encode('"\n---\n'),
    ])
    const location = findHeader(latin1)
    if ('problem' in location) throw new Error(location.problem)
    expect(headerText(latin1, location.block)).toEqual({ problem: 'not-utf8', line: 2 })
  })

  test('is refused when a character is cut in two, naming its line', () => {
    const cut = new Uint8Array([
      ...encode('---\ntitle: a\nsummary: "café').slice(0, -1),
      ...encode('\n---\n'),
    ])
    const location = findHeader(cut)
    if ('problem' in location) throw new Error(location.problem)
    expect(headerText(cut, location.block)).toEqual({ problem: 'not-utf8', line: 2 })
  })

  test('is refused when one of its lines ends with a lone carriage return, naming the line', () => {
    // The opening line is refused by the scan; a later one is found here, since the scan takes any line ending for a line ending.
    const text = '---\ntitle: a\nowners: [x]\r---\n'
    const block = located(text)
    expect(headerText(encode(text), block)).toEqual({ problem: 'lone-cr', line: 2 })
    expect(
      headerText(
        encode('---\r\ntitle: a\r\nowners: [x]\r\n---\n'),
        located('---\r\ntitle: a\r\nowners: [x]\r\n---\n'),
      ),
    ).toEqual({
      text: 'title: a\r\nowners: [x]\r\n',
    })
  })
})

describe('writing a new text into the header', () => {
  test('keeps every byte outside the text of the header, a byte order mark included', () => {
    const text = `${BOM}---\r\ntitle: a\r\n---\r\n\r\nbody\r\n`
    const bytes = encode(text)
    const block = located(text)
    const written = withHeaderText(bytes, block, 'title: b\r\n')
    expect(decodeBytes(written)).toBe(`${BOM}---\r\ntitle: b\r\n---\r\n\r\nbody\r\n`)
    expect(written.subarray(0, block.contentStart)).toEqual(bytes.subarray(0, block.contentStart))
    expect(written.subarray(written.length - (bytes.length - block.contentEnd))).toEqual(
      bytes.subarray(block.contentEnd),
    )
  })

  test('writes into an empty header', () => {
    const text = '---\n---\n\nbody\n'
    expect(decodeBytes(withHeaderText(encode(text), located(text), 'title: a\n'))).toBe(
      '---\ntitle: a\n---\n\nbody\n',
    )
  })

  test('passes bytes on that are not text at all', () => {
    const header = encode('---\ntitle: a\n---\n')
    const garbage = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0x0a, 0xc3])
    const bytes = new Uint8Array([...header, ...garbage])
    const block = located('---\ntitle: a\n---\n')
    const written = withHeaderText(bytes, block, 'title: b\n')
    expect(written.subarray(written.length - garbage.length)).toEqual(garbage)
  })
})

describe('the scan and the Markdown parser', () => {
  // The parser's own rules for frontmatter (micromark-extension-frontmatter), which the scan follows in the bytes.
  const agreeing: [string, string][] = [
    ['LF endings', '---\ntitle: a\n---\n\nbody\n'],
    ['CRLF endings', '---\r\ntitle: a\r\n---\r\n\r\nbody\r\n'],
    ['a byte order mark', `${BOM}---\ntitle: a\n---\n\nbody\n`],
    ['a byte order mark and CRLF', `${BOM}---\r\ntitle: a\r\n---\r\n\r\nbody\r\n`],
    ['an empty header', '---\n---\n\nbody\n'],
    ['spaces after the closing fence', '---\ntitle: a\n--- \t\n\nbody\n'],
    ['no line ending at the end', '---\ntitle: a\n---'],
    ['a line of four dashes in the header', '---\ntitle: a\n----\nmore: 1\n---\nbody'],
    ['a character outside the BMP', '---\ntitle: "😀 x"\nowners: [a]\n---\n\nbody\n'],
    ['a document start marker in the header', '---\ntitle: a\n...\n---\nbody'],
    ['no header', '# Title\n\n---\nnot a header\n'],
    ['no closing fence', '---\ntitle: a\n\nbody\n'],
    ['an indented closing fence', '---\ntitle: a\n ---\n'],
    ['a blank line first', '\n---\ntitle: a\n---\n'],
    ['text on the opening line', '--- title\n---\n'],
    ['an empty file', ''],
  ]

  for (const [name, text] of agreeing) {
    test(`agree on where the header is with ${name}`, () => {
      const tree = parseMarkdown(text)
      const first = tree.children[0]
      const location = findHeader(encode(text))
      if (first === undefined || first.type !== 'yaml') {
        expect(location).toHaveProperty('problem')
        return
      }
      if ('problem' in location) throw new Error(`the scan found no header: ${location.problem}`)
      // The node of the parser holds the text without the line ending that closes its last line.
      const read = headerText(encode(text), location.block)
      expect('text' in read ? read.text.replace(/\r?\n$/, '') : read).toEqual(first.value)
      // The parser skips the byte order mark and counts from there.
      const shift = text.startsWith(BOM) ? 1 : 0
      const next = tree.children[1]?.position?.start.offset
      const bodyStartsAt = (next ?? text.length) + shift
      expect(text.slice(location.block.bodyStart, bodyStartsAt)).toMatch(/^[\s]*$/)
    })
  }

  test('differ on a lone carriage return, which the parser takes for a line ending and prd.md does not allow', () => {
    const text = '---\rtitle: a\r---\r\rbody\r'
    expect(parseMarkdown(text).children[0]).toMatchObject({ type: 'yaml', value: 'title: a' })
    expect(problem(text)).toBe('lone-cr')
  })
})

/** The bytes as text, with a byte order mark kept, which a decoder drops by default. */
function decodeBytes(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
}
