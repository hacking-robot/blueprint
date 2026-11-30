import { describe, expect, test } from 'bun:test'
import { type Source, sourceFrom } from '../../src/markdown/source'

/**
 * A text read from the bytes of a file, with the place of each of its
 * characters in the file (R1.8). The parser counts UTF-16 units of the text
 * it parses; the offsets the store keeps are bytes of the file.
 */

const encode = (text: string) => new TextEncoder().encode(text)

/** Text read as a source: anything else is a fault of the test. */
function source(text: string, options: { base?: number; startLine?: number } = {}): Source {
  const read = sourceFrom(encode(text), options)
  if ('problem' in read) throw new Error(read.problem)
  return read
}

describe('reading the bytes of a file as text', () => {
  test('gives the byte offset in the file of the character at an index', () => {
    const text = source('ab€😀é')
    expect(text.text).toBe('ab€😀é')
    // a, b: one byte each; €: three; 😀: four, over two units; é: two.
    expect([0, 1, 2, 3, 5].map((index) => text.byteOffset(index))).toEqual([0, 1, 2, 5, 9])
    expect(text.byteOffset(text.text.length)).toBe(11)
  })

  test('answers as well when asked out of order, or twice', () => {
    const text = source('a€b😀c')
    expect(text.byteOffset(5)).toBe(9)
    expect(text.byteOffset(1)).toBe(1)
    expect(text.byteOffset(3)).toBe(5)
    expect(text.byteOffset(3)).toBe(5)
    expect(text.byteOffset(0)).toBe(0)
  })

  test('counts from a base, and knows the line the text starts on', () => {
    const text = source('x€y', { base: 100, startLine: 7 })
    expect(text.startLine).toBe(7)
    expect(text.byteOffset(2)).toBe(104)
  })

  test('keeps a byte order mark as a character, since dropping it would move every offset', () => {
    const text = source('\uFEFFa')
    expect(text.text).toBe('\uFEFFa')
    expect(text.byteOffset(1)).toBe(3)
  })

  test('says so when the bytes are not UTF-8, and gives nothing else', () => {
    expect(sourceFrom(new Uint8Array([0x61, 0xff, 0x62]))).toEqual({ problem: 'not-utf8' })
    expect(sourceFrom(new Uint8Array([0xe2, 0x82]))).toEqual({ problem: 'not-utf8' })
    expect(sourceFrom(new Uint8Array([0xed, 0xa0, 0x80]))).toEqual({ problem: 'not-utf8' })
  })

  test('reads an empty file as empty text', () => {
    const text = source('')
    expect(text.text).toBe('')
    expect(text.byteOffset(0)).toBe(0)
  })
})

describe('the blocks the bytes are counted from', () => {
  // A block spans 256 units of the string. Found by the fuzz of R1.8: a character or a line ending that straddles the start of a block moved every offset after it.
  test('a character outside the Basic Multilingual Plane that straddles the start of a block is counted with the block before it', () => {
    const text = source(`${'a'.repeat(255)}😀${'b'.repeat(300)}é`)
    expect(text.byteOffset(255)).toBe(255)
    // The emoji: four bytes.
    expect(text.byteOffset(257)).toBe(259)
    expect(text.byteOffset(300)).toBe(302)
    expect(text.byteOffset(556)).toBe(558)
    // The `é`: two bytes.
    expect(text.byteOffset(557)).toBe(559)
    expect(text.byteOffset(558)).toBe(561)
    expect(text.pointAt(257)).toEqual({ line: 1, column: 258 })
  })

  test('a CRLF that straddles the start of a block ends the line before it, and counts two bytes', () => {
    const text = source(`${'a'.repeat(255)}\r\n${'b'.repeat(300)}`)
    expect(text.byteOffset(257)).toBe(257)
    expect(text.byteOffset(300)).toBe(300)
    // The second half of the line ending is still on the line it ends.
    expect(text.pointAt(256)).toEqual({ line: 1, column: 257 })
    expect(text.pointAt(257)).toEqual({ line: 2, column: 1 })
    expect(text.pointAt(258)).toEqual({ line: 2, column: 2 })
  })

  test('the last block may be shorter, and one past the last character has an offset too', () => {
    const text = source(`${'€'.repeat(300)}`, { base: 10 })
    expect(text.byteOffset(0)).toBe(10)
    expect(text.byteOffset(299)).toBe(10 + 3 * 299)
    expect(text.byteOffset(300)).toBe(10 + 900)
  })
})

describe('the place of a character in the text', () => {
  test('is its line and its column, a line ending being LF, CRLF or a lone CR', () => {
    const text = source('ab\ncd\r\nef\rgh')
    // `a b LF c d CR LF e f CR g h`: the second half of a CRLF is still on the line it ends.
    const places = Array.from({ length: 13 }, (_, index) => text.pointAt(index))
    expect(places).toEqual([
      { line: 1, column: 1 },
      { line: 1, column: 2 },
      { line: 1, column: 3 },
      { line: 2, column: 1 },
      { line: 2, column: 2 },
      { line: 2, column: 3 },
      { line: 2, column: 4 },
      { line: 3, column: 1 },
      { line: 3, column: 2 },
      { line: 3, column: 3 },
      { line: 4, column: 1 },
      { line: 4, column: 2 },
      // One past the last character.
      { line: 4, column: 3 },
    ])
    expect(text.pointAt(text.text.length)).toEqual({ line: 4, column: 3 })
  })

  test('counts the units of the string, so a character outside the Basic Multilingual Plane is two', () => {
    expect(source('a😀b').pointAt(3)).toEqual({ line: 1, column: 4 })
  })

  test('is found across lines whatever the order of the questions, as the outline asks', () => {
    // A section ends after the start of the sections inside it: the offsets come back and forth.
    const text = source('é\n\n😀x\n\nzz')
    expect(text.byteOffset(6)).toBe(9)
    expect(text.byteOffset(0)).toBe(0)
    expect(text.byteOffset(8)).toBe(11)
    expect(text.byteOffset(1)).toBe(2)
    // The emoji is two units of the string.
    expect(text.pointAt(6)).toEqual({ line: 3, column: 4 })
    expect(text.pointAt(1)).toEqual({ line: 1, column: 2 })
  })
})
