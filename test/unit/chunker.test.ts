import { describe, expect, test } from 'bun:test'
import {
  CHUNK_OVERLAP_TOKENS,
  CHUNK_TOKENS,
  RUN,
  splitToFit,
  tokensIn,
} from '../../src/indexing/chunker'

/**
 * The chunker (architecture.md, D-10). A chunk is bounded in tokens, by the
 * tokenizer the chunker counts with.
 */

/** Prose with a few words a line, in paragraphs. */
function prose(paragraphs: number, linesAParagraph = 4): string {
  const words = [
    'payments',
    'reconcile',
    'overnight',
    'queue',
    'ledger',
    'settlement',
    'batch',
    'retries',
  ]
  return Array.from({ length: paragraphs }, (_, paragraph) =>
    Array.from(
      { length: linesAParagraph },
      (_, line) =>
        `Paragraph ${paragraph} line ${line}: ${Array.from({ length: 12 }, (_, at) => words[(paragraph + line + at) % words.length]).join(' ')}.`,
    ).join('\n'),
  ).join('\n\n')
}

describe('counting tokens', () => {
  test('counts as the tokenizer does: a word or two a piece of English, a character a piece of other writing', () => {
    expect(tokensIn('Hello world')).toBe(2)
    expect(tokensIn('')).toBe(0)
    expect(tokensIn('the')).toBe(1)
    expect(tokensIn('支付对账')).toBe(3)
    expect(tokensIn('antidisestablishmentarianism')).toBeGreaterThan(3)
    expect(tokensIn('Hello there world')).toBeGreaterThan(tokensIn('Hello world'))
    expect(tokensIn('Hello world')).toBeLessThan(tokensIn('Hello there world'))
  })

  test('does not throw on a special token of the tokenizer, which a document about language models quotes', () => {
    expect(() => tokensIn('A prompt with <|endoftext|> and <|fim_prefix|> in it')).not.toThrow()
    expect(tokensIn('<|endoftext|>')).toBeGreaterThan(0)
  })

  test('gives the same count for the same text, and a longer text more', () => {
    const text = 'The same text, counted twice.'
    expect(tokensIn(text)).toBe(tokensIn(text))
    expect(tokensIn(text.repeat(10))).toBeGreaterThan(tokensIn(text))
  })
})

describe('splitting a text to fit a chunk', () => {
  test('a text that fits is given back as it is', async () => {
    const text = 'A short section.\n\nAnother paragraph.'
    expect(await splitToFit(text)).toEqual([text])
    expect(await splitToFit('')).toEqual([''])
  })

  test('a long section comes back in pieces of at most the budget, each counted by the tokenizer', async () => {
    const text = prose(120)
    expect(tokensIn(text)).toBeGreaterThan(CHUNK_TOKENS * 10)
    const pieces = await splitToFit(text)
    expect(pieces.length).toBeGreaterThan(10)
    for (const piece of pieces) {
      expect(tokensIn(piece)).toBeLessThanOrEqual(CHUNK_TOKENS)
      expect(piece.trim()).toBe(piece)
      expect(piece).not.toBe('')
    }
  })

  test('cuts where the text breaks, and loses nothing: in paragraphs too long for the overlap the pieces are the text cut apart', async () => {
    // A paragraph here is over the overlap, so none is repeated in the next piece.
    const text = prose(60)
    const pieces = await splitToFit(text)
    expect(pieces.join('\n\n')).toBe(text)
    for (const piece of pieces) expect(piece.split('\n\n').length).toBeGreaterThan(1)
  })

  test('the end of a piece is repeated at the start of the next, when its last pieces fit in the overlap', async () => {
    // Lines of two tokens: the thirteen last lines of a piece begin the next.
    const text = Array.from({ length: 600 }, (_, line) => `line${line}`).join('\n')
    const pieces = await splitToFit(text)
    const lines = text.split('\n')
    for (const [index, piece] of pieces.entries()) {
      const inPiece = piece.split('\n')
      // Where the piece starts in the text: the first of its lines.
      const first = lines.indexOf(inPiece[0] ?? '')
      expect(lines.slice(first, first + inPiece.length)).toEqual(inPiece)
      if (index > 0)
        expect(lines.indexOf(inPiece[0] ?? '')).toBeLessThan(
          lines.indexOf(pieces[index - 1]?.split('\n').at(-1) ?? 'none') + 1,
        )
    }
    // Thirteen lines are in two pieces.
    const seen = pieces.flatMap((piece) => piece.split('\n'))
    expect(seen.length - new Set(seen).size).toBe(13 * (pieces.length - 1))
  })

  test('a piece made of very short lines stays within the budget, the line endings counted', async () => {
    // A line is two tokens and a line ending is one: Mastra counts both.
    const text = Array.from({ length: 2000 }, (_, line) => `w${line % 7}`).join('\n')
    const pieces = await splitToFit(text)
    expect(pieces.length).toBeGreaterThan(4)
    for (const piece of pieces) expect(tokensIn(piece)).toBeLessThanOrEqual(CHUNK_TOKENS)
  })

  test('a section that is one run of letters is cut inside it, in a time that does not grow out of proportion', async () => {
    // The tokenizer reads such a run as one piece, in a time that grows with the square of its length: 20,000 letters took 13 s before a long run was counted a token a character.
    const started = performance.now()
    const pieces = await splitToFit('x'.repeat(20_000))
    expect(performance.now() - started).toBeLessThan(2000)
    for (const piece of pieces) expect(tokensIn(piece)).toBeLessThanOrEqual(CHUNK_TOKENS)
    // Mastra measures a run a character at a time, a token a character here: every piece but the last holds 400 letters, and the next begins with the last 40 of the one before. The piece as a whole counts less, 50: two tokens for each 16 letters.
    expect(pieces.length).toBe(56)
    expect(pieces.slice(0, -1).every((piece) => piece.length === 400)).toBe(true)
    expect(tokensIn(pieces[0] ?? '')).toBe(50)
  })

  test('counts a long run of letters or of symbols in no time, whatever its length', () => {
    // Before runs were cut: 20,000 letters of one kind took 13 s, and the 500,000 here never ended. Before a piece read once was remembered, each piece was a call of the tokenizer: the three counts took 2 s on the development laptop and 5.1 s on the runner of GitHub, over the bound and over the five seconds that Bun gives a test, which made the CI of `6dc16df` fail.
    const started = performance.now()
    expect(tokensIn('x'.repeat(2 * 1024 * 1024))).toBe(262_144)
    expect(tokensIn('+'.repeat(500_000))).toBe(31_250)
    expect(tokensIn('😀'.repeat(250_000))).toBe(500_000)
    // A run whose pieces are not all the same is counted a piece at a time, each as the tokenizer counts it.
    const dna = Array.from(
      { length: 200_000 },
      (_, at) => 'acgt'[(at * 7 + ((at * at) % 13)) % 4],
    ).join('')
    const byPieces = Array.from(
      { length: dna.length / RUN },
      (_, at) => tokensIn(dna.slice(at * RUN, (at + 1) * RUN)) ?? 0,
    ).reduce((sum, tokens) => sum + tokens, 0)
    expect(tokensIn(dna)).toBe(byPieces)
    // A bound far under the five seconds of Bun: a bound at them fails a slow runner twice.
    expect(performance.now() - started).toBeLessThan(2000)
    // A run at the limit of a word is read whole by the tokenizer, with the merges inside it: sixteen letters of one kind are two tokens. A run of digits is split by the tokenizer itself.
    expect(tokensIn('x'.repeat(RUN))).toBe(2)
    expect(tokensIn('x'.repeat(RUN + 1))).toBe(3)
    expect(tokensIn('9'.repeat(500))).toBeLessThan(200)
  })

  test('a long run counts no less than the characters it is cut into, and the whole no more than its parts', () => {
    // The count of a cut run errs high: a merge across a cut is lost.
    expect(tokensIn('x'.repeat(RUN))).toBeLessThanOrEqual(tokensIn('x'.repeat(RUN + 1)))
    expect(tokensIn('x'.repeat(64))).toBeLessThanOrEqual(
      tokensIn('x'.repeat(32)) + tokensIn('x'.repeat(32)),
    )
    // A run of emoji, each two units and a token or more, is cut by characters and not by units.
    expect(tokensIn('😀'.repeat(100))).toBeGreaterThanOrEqual(100)
    expect(tokensIn('😀'.repeat(100))).toBeLessThanOrEqual(4 * 100)
    // A word is not a run: it is counted as the tokenizer reads it, whatever that count is, the same each time.
    const word = 'antidisestablishmentarianism'
    expect(tokensIn(word)).toBe(tokensIn(word))
    expect(tokensIn(word)).toBeLessThan(word.length)
  })

  test('a table of packages, which in characters was under 1,500 and in tokens over a window', async () => {
    const row = '| `@aws-sdk/client-s3` | 3.1179.0 | S3 |'
    const table = `| Package | Version | Role |\n|---|---|---|\n${Array.from({ length: 35 }, () => row).join('\n')}`
    expect(table.length).toBeLessThan(1500)
    expect(tokensIn(table)).toBeGreaterThan(512)
    const pieces = await splitToFit(table)
    expect(pieces.length).toBeGreaterThan(1)
    for (const piece of pieces) expect(tokensIn(piece)).toBeLessThanOrEqual(CHUNK_TOKENS)
  })

  test('the budget is the one the architecture names, inside the window of the development model', () => {
    expect(CHUNK_TOKENS).toBe(400)
    expect(CHUNK_OVERLAP_TOKENS).toBe(40)
    expect(CHUNK_TOKENS).toBeLessThan(512)
  })
})
