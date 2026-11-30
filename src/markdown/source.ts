/**
 * A text read from the bytes of a stored file, with the place in the file of
 * each of its characters.
 *
 * The parser counts positions in UTF-16 units of the text it parses (D-04),
 * so an offset of the tree is an index into the text. A stored file is UTF-8
 * bytes, and what names a place in a file is a byte offset: a client fetches
 * bytes, and the rewriting of a link replaces bytes (R1.11). This is the one
 * translation from one to the other.
 */

export interface Point {
  /** From 1. */
  readonly line: number
  /** From 1, in UTF-16 units: a character outside the Basic Multilingual Plane counts as two, as an issue of a header does. */
  readonly column: number
}

export interface Source {
  /** The text, decoded from the bytes of the file. */
  readonly text: string
  /** The line of the file the text starts on. */
  readonly startLine: number
  /** The byte offset in the file of the character at `index`. */
  byteOffset(index: number): number
  /**
   * The line and the column of the character at `index`, counted as the
   * parser counts them: from 1, a line ending being LF, CRLF or a lone CR.
   * Asked only where the parser gives no point of its own, as for a wiki link.
   */
  pointAt(index: number): Point
}

/** Why the bytes of a file are not read as text: they are not UTF-8. */
export type Unreadable = { readonly problem: 'not-utf8' }

/**
 * How many units of the string a block of the text spans. The bytes of a
 * character are counted from the start of its block, so an answer costs
 * the reading of at most one block, whatever the text and whatever the
 * order of the questions.
 */
const BLOCK_UNITS = 256

const CR = 13
const LF = 10

/**
 * Reads the bytes of a file as text. Every byte is a character: a byte order
 * mark is kept as one, since dropping it would move every offset after it.
 * `startLine` is the line of the file the bytes start on, and `base` the
 * byte offset they start at.
 *
 * Where the lines and the blocks start is read once, on the first question,
 * in one pass over the text. The questions come in any order: the outline
 * names the end of a section, which lies after the start of the sections
 * inside it, and a document may hold a hundred thousand headings or links
 * on one line (found in the fuzz of R1.8; architecture.md, section 14).
 */
export function sourceFrom(
  bytes: Uint8Array,
  options: { readonly base?: number; readonly startLine?: number } = {},
): Source | Unreadable {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { problem: 'not-utf8' }
  }
  const base = options.base ?? 0
  let places: Places | undefined
  /**
   * The first character at or after the start of the block that `at` is in,
   * and the bytes before it. A character or a line ending that straddles the
   * start of the block belongs to the block before, and is not read again.
   */
  const blockAt = (at: number): { readonly start: number; readonly bytes: number } => {
    places ??= readPlaces(text)
    const block = Math.min(Math.floor(at / BLOCK_UNITS), places.blocks.length - 1)
    const boundary = block * BLOCK_UNITS
    const straddles =
      isLowSurrogate(text.charCodeAt(boundary)) ||
      (text.charCodeAt(boundary) === LF && text.charCodeAt(boundary - 1) === CR)
    return { start: straddles ? boundary + 1 : boundary, bytes: places.blocks[block] ?? 0 }
  }
  return {
    text,
    startLine: options.startLine ?? 1,
    byteOffset(at) {
      const block = blockAt(at)
      return base + block.bytes + utf8Length(text, block.start, at)
    },
    pointAt(at) {
      places ??= readPlaces(text)
      // The last line that starts at or before `at`.
      let low = 0
      let high = places.lines.length - 1
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if ((places.lines[middle] ?? 0) <= at) low = middle
        else high = middle - 1
      }
      return { line: low + 1, column: at - (places.lines[low] ?? 0) + 1 }
    },
  }
}

/** Where each line of the text starts, as the parser counts its lines (LF, CRLF and a lone CR each end one), and how many bytes stand before each block of it. */
interface Places {
  readonly lines: number[]
  /** `blocks[n]`: the bytes before the first character at or after index `n * BLOCK_UNITS`. A character or a line ending that straddles the boundary is counted with the block before it. */
  readonly blocks: number[]
}

function readPlaces(text: string): Places {
  const lines = [0]
  const blocks = [0]
  let byte = 0
  // The start of the block whose entry is still to be written.
  let boundary = BLOCK_UNITS
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at)
    const next = text.charCodeAt(at + 1)
    byte += utf8LengthOf(code, next)
    // The second half of a character outside the Basic Multilingual Plane, or of a CRLF, was counted with its first: the next character is the one after.
    if (isPair(code, next)) at += 1
    else if (code === CR) {
      if (next === LF) {
        at += 1
        byte += 1
      }
      lines.push(at + 1)
    } else if (code === LF) {
      lines.push(at + 1)
    }
    // A boundary may have been crossed, by a character or a line ending that began before it: one entry for each.
    while (at + 1 >= boundary) {
      blocks.push(byte)
      boundary += BLOCK_UNITS
    }
  }
  return { lines, blocks }
}

/** How many UTF-8 bytes the character at `code` takes, when the one after it is `next`. */
function utf8LengthOf(code: number, next: number): number {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (isPair(code, next)) return 4
  return 3
}

/** Whether two units of the string are the two halves of one character outside the Basic Multilingual Plane. */
function isPair(high: number, low: number): boolean {
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** How many UTF-8 bytes the characters of `text` from `from` to `to` take. */
function utf8Length(text: string, from: number, to: number): number {
  let bytes = 0
  for (let at = from; at < to; at += 1) {
    const code = text.charCodeAt(at)
    const next = at + 1 < to ? text.charCodeAt(at + 1) : 0
    if (isPair(code, next)) {
      bytes += 4
      at += 1
      continue
    }
    bytes += utf8LengthOf(code, 0)
  }
  return bytes
}
