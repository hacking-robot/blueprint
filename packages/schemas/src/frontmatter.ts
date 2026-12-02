/**
 * Where the header is in a Markdown file (prd.md, section 7.6).
 *
 * A header starts at the first byte of the file, after a byte order mark if
 * there is one, with a line `---`, and it ends with a line `---`. Line endings
 * are LF or CRLF.
 *
 * These are the rules the Markdown parser follows for frontmatter, applied here
 * to the bytes themselves. The parser's own positions are not used, because they
 * are one short when the file starts with a byte order mark, and they move when
 * the header holds a character outside the Basic Multilingual Plane. Working on
 * the bytes has a second advantage: the body is never decoded, so it is passed
 * on exactly as it came, whatever it holds.
 */

/** The line endings a header may use (prd.md, section 7.6). */
export type LineEnding = '\n' | '\r\n'

export interface HeaderBlock {
  /** Offset of the opening `---`. A byte order mark, when there is one, is before it and is left alone. */
  readonly start: number
  /** Offset just after the line ending of the opening fence: where the text of the header begins. */
  readonly contentStart: number
  /** Offset of the closing `---`: where the text of the header ends. */
  readonly contentEnd: number
  /** Offset just after the closing fence and the spaces that follow it: where the body begins. */
  readonly bodyStart: number
  /** The line ending of the opening fence. Lines written into the header use the same. */
  readonly lineEnding: LineEnding
}

/** Why the scan finds no header in a file. (A header that is found but cannot be read as UTF-8 is another matter: `headerText` says so.) */
export type HeaderProblem =
  /** Nothing that looks like a header: the file does not start with a line `---`. */
  | 'missing'
  /** The file starts with `---` and no later line is `---`. */
  | 'unclosed'
  /** The header is larger than 64 KiB. */
  | 'too-large'
  /** The opening line ends with a lone carriage return. Line endings must be LF or CRLF. */
  | 'lone-cr'

export type HeaderLocation = { readonly block: HeaderBlock } | { readonly problem: HeaderProblem }

/** The largest header accepted (prd.md, section 7.6). It bounds what the YAML reader and the schema ever see. */
export const MAX_HEADER_BYTES = 64 * 1024

const DASH = 0x2d
const SPACE = 0x20
const TAB = 0x09
const LF = 0x0a
const CR = 0x0d
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf]

/**
 * Where the text of a file begins: after a byte order mark, when the file
 * starts with one. The parser skips the mark without counting it, so a text
 * is given to it without the mark, or never.
 */
export function textStartOf(bytes: Uint8Array): number {
  return startsWith(bytes, BYTE_ORDER_MARK, 0) ? BYTE_ORDER_MARK.length : 0
}

/** Finds the header of a file, or says why it has none. */
export function findHeader(bytes: Uint8Array): HeaderLocation {
  const start = textStartOf(bytes)
  if (!startsWith(bytes, [DASH, DASH, DASH], start)) return { problem: 'missing' }

  let index = start + 3
  while (bytes[index] === SPACE || bytes[index] === TAB) index += 1

  let lineEnding: LineEnding
  if (bytes[index] === LF) {
    lineEnding = '\n'
    index += 1
  } else if (bytes[index] === CR && bytes[index + 1] === LF) {
    lineEnding = '\r\n'
    index += 2
  } else if (bytes[index] === CR) {
    return { problem: 'lone-cr' }
  } else {
    // Something else on the opening line, or the end of the file: `--- text` and a lone `---` are not a header.
    return { problem: 'missing' }
  }

  const contentStart = index
  while (index < bytes.length) {
    const lineEnd = endOfLine(bytes, index)
    if (isFence(bytes, index, lineEnd)) {
      const bodyStart = lineEnd < bytes.length ? afterLineEnding(bytes, lineEnd) : lineEnd
      if (bodyStart - start > MAX_HEADER_BYTES) return { problem: 'too-large' }
      return { block: { start, contentStart, contentEnd: index, bodyStart, lineEnding } }
    }
    if (lineEnd >= bytes.length) break
    index = afterLineEnding(bytes, lineEnd)
  }
  return { problem: 'unclosed' }
}

/**
 * The text between the two fences, or the first line of it that cannot be read:
 * one that is not UTF-8, or one that ends with a lone carriage return (the
 * reader of YAML takes such a return for no line ending at all, and would
 * report the lines after it as errors of its own).
 *
 * Each line is read on its own, with its line ending. The decoder does not say
 * where it failed, and this is what names the line; a character is never split
 * by a line ending, so nothing is lost by reading line by line.
 */
export function headerText(
  bytes: Uint8Array,
  block: HeaderBlock,
): { readonly text: string } | { readonly problem: 'not-utf8' | 'lone-cr'; readonly line: number } {
  const content = bytes.subarray(block.contentStart, block.contentEnd)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const lines: string[] = []
  // The last line of the text ends with a line ending too: the one before the closing fence.
  for (let index = 0, line = 1; index < content.length; line += 1) {
    const lineEnd = endOfLine(content, index)
    if (content[lineEnd] === CR && content[lineEnd + 1] !== LF) return { problem: 'lone-cr', line }
    const next = afterLineEnding(content, lineEnd)
    try {
      lines.push(decoder.decode(content.subarray(index, next)))
    } catch {
      return { problem: 'not-utf8', line }
    }
    index = next
  }
  return { text: lines.join('') }
}

/**
 * The file with a new text in its header. Everything outside the text of the
 * header is the same bytes as before: the opening fence and anything before
 * it, the closing fence, and the whole body.
 */
export function withHeaderText(bytes: Uint8Array, block: HeaderBlock, text: string): Uint8Array {
  const head = bytes.subarray(0, block.contentStart)
  const body = bytes.subarray(block.contentEnd)
  const middle = new TextEncoder().encode(text)
  const result = new Uint8Array(head.length + middle.length + body.length)
  result.set(head, 0)
  result.set(middle, head.length)
  result.set(body, head.length + middle.length)
  return result
}

/** A line `---`, with nothing after the dashes but spaces and tabs. */
function isFence(bytes: Uint8Array, from: number, to: number): boolean {
  if (to - from < 3 || !startsWith(bytes, [DASH, DASH, DASH], from)) return false
  for (let index = from + 3; index < to; index++) {
    if (bytes[index] !== SPACE && bytes[index] !== TAB) return false
  }
  return true
}

function startsWith(bytes: Uint8Array, expected: readonly number[], at: number): boolean {
  for (let offset = 0; offset < expected.length; offset++) {
    if (bytes[at + offset] !== expected[offset]) return false
  }
  return true
}

/** The offset of the line ending that follows `from`, or the end of the file. */
function endOfLine(bytes: Uint8Array, from: number): number {
  let index = from
  while (index < bytes.length && bytes[index] !== LF && bytes[index] !== CR) index += 1
  return index
}

/** The offset just after a line ending that starts at `at`. */
function afterLineEnding(bytes: Uint8Array, at: number): number {
  return bytes[at] === CR && bytes[at + 1] === LF ? at + 2 : at + 1
}
