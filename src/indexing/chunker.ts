import { MDocument } from '@mastra/rag'
import { Tiktoken } from 'js-tiktoken/lite'
import cl100k_base from 'js-tiktoken/ranks/cl100k_base'

/**
 * The chunker (architecture.md, D-10): a section of a document that is too
 * long to be one chunk is split by Mastra's recursive strategy, which cuts
 * at paragraph ends, then at line ends, then between words.
 *
 * A chunk is bounded in tokens and not in characters. The recursive strategy
 * counts characters unless it is given a length function; and 1,500
 * characters of a table or of code is more tokens than the 512-token window
 * of the development model (architecture.md, section 14). The tokens are
 * counted with the tokenizer Mastra names, `cl100k_base` of `js-tiktoken`.
 * It is not the tokenizer of either embedding model, so the count is an
 * estimate of what a model reads.
 */

/** The most tokens a chunk holds. Inside the window of the development model, and under the top of D-10's target. */
export const CHUNK_TOKENS = 400

/** How many tokens at the end of a chunk are repeated at the start of the next, when its last pieces are short enough to fit in them. */
export const CHUNK_OVERLAP_TOKENS = 40

/**
 * The tokenizer reads a run of letters or of symbols as one piece, in a
 * time that grows with the square of its length: 1,000 letters of one kind
 * take 78 ms, 20,000 take 13 s, and 200 emoji take 15 ms (measured, section
 * 14). A word is never so long, but a file of base32, a genetic sequence, a
 * sentence in a language that writes no spaces, a line of emoji or a file
 * with no spaces at all would stop the worker for minutes. So a run longer
 * than this many characters is counted in pieces of this many characters,
 * which the tokenizer reads in no time.
 *
 * A merge of the tokenizer that reaches across a cut is lost, so the count of
 * a long run errs high and never low. That keeps a chunk inside its budget:
 * Mastra joins pieces whose counts it has summed, and a whole never counts
 * more than its parts.
 */
export const RUN = 16

const LONG_RUN = new RegExp(`[^\\s\\p{N}]{${RUN + 1},}`, 'u')
const LONG_RUNS = new RegExp(LONG_RUN.source, 'gu')

let tokenizer: Tiktoken | undefined

/** The tokens of a text, as `cl100k_base` counts them, with a run of letters or of symbols longer than `RUN` characters counted in pieces of `RUN`. */
export function tokensIn(text: string): number {
  if (text.length <= RUN || !LONG_RUN.test(text)) return count(text)
  let total = 0
  let at = 0
  for (const match of text.matchAll(LONG_RUNS)) {
    total += count(text.slice(at, match.index))
    total += countRun(match[0])
    at = match.index + match[0].length
  }
  return total + count(text.slice(at))
}

/**
 * The tokens of a long run, a piece of `RUN` characters at a time. A piece
 * read before is not read again: a file of one letter, or of one emoji, is
 * counted in the time of one piece, where each piece was a call of the
 * tokenizer before the review of R1.8, and 2 MiB of one letter took 1.3 s to
 * count and 250,000 emoji 1.6 s. A run of nothing but distinct pieces, as DNA,
 * keeps the count of each: at most 131,072 pieces in a file of the limit of
 * 2 MiB.
 */
function countRun(run: string): number {
  let total = 0
  const counted = new Map<string, number>()
  const characters = Array.from(run)
  for (let at = 0; at < characters.length; at += RUN) {
    const piece = characters.slice(at, at + RUN).join('')
    let tokens = counted.get(piece)
    if (tokens === undefined) {
      tokens = count(piece)
      counted.set(piece, tokens)
    }
    total += tokens
  }
  return total
}

function count(text: string): number {
  tokenizer ??= new Tiktoken(cl100k_base)
  // Special tokens, as `<|endoftext|>`, are counted as the text they are. The library's default is to throw on one, and a document that quotes a prompt would then be unindexable.
  return tokenizer.encode(text, [], []).length
}

/**
 * Splits a text that is longer than a chunk into pieces of at most
 * `CHUNK_TOKENS` tokens, each ending where the text has a break. A text that
 * fits in a chunk is given back as it is.
 *
 * Mastra counts the separators it puts back between the pieces it joins, so
 * no piece comes back over the budget; a test holds it to that on prose, on
 * lines of a word and on a run of one letter. When the last pieces of a
 * chunk are short enough, the next chunk begins with them: the overlap.
 */
export async function splitToFit(text: string): Promise<string[]> {
  if (tokensIn(text) <= CHUNK_TOKENS) return [text]
  const pieces = await MDocument.fromText(text).chunk({
    strategy: 'recursive',
    maxSize: CHUNK_TOKENS,
    overlap: CHUNK_OVERLAP_TOKENS,
    lengthFunction: tokensIn,
  })
  return pieces.map((piece) => piece.text)
}
