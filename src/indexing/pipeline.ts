import { type ChunkRow, type DerivedDocument, headingPath } from '../domain/derived'
import type { DocumentFile } from '../domain/documents'
import { findHeader, textStartOf } from '../markdown/header/frontmatter'
import { type OutlineHeading, outlineIn } from '../markdown/outline'
import { parseDocument } from '../markdown/parse'
import { classifyTarget, linksIn } from '../markdown/references'
import { sourceFrom } from '../markdown/source'
import { type TextBlock, textBlocksIn } from '../markdown/text'
import { splitToFit, tokensIn } from './chunker'

/**
 * What one revision of a document gives the search index (architecture.md,
 * section 6.3): its outline, its references and its chunks. The worker that
 * indexes a revision (R1.9) calls this with the file of that revision and
 * gives the result to the store, which replaces the rows of the document.
 *
 * Nothing here asks the store. The title and the summary are not part of
 * it: they are the columns of the document, which the store adds to every
 * chunk when it computes the search vector. A document with no text of its
 * own, a PDF or a spreadsheet, has no chunk here and is indexed by its title
 * and summary alone.
 */

const NOTHING: DerivedDocument = { sections: [], links: [], chunks: [] }

/** Reads one revision of the file of a document. */
export async function deriveFile(input: {
  readonly bytes: Uint8Array
  readonly file: DocumentFile
}): Promise<DerivedDocument> {
  const { bytes, file } = input
  if (file.kind === 'binary') return NOTHING
  // A Markdown file starts with its header. It is indexed from the columns of the document, and is left out here.
  const header = file.kind === 'markdown' ? findHeader(bytes) : { problem: 'missing' as const }
  // A Markdown file without a header is read whole, from after a byte order mark: the parser skips the mark without counting it, so every offset would be short by it.
  const start =
    'block' in header ? header.block.bodyStart : file.kind === 'markdown' ? textStartOf(bytes) : 0
  const source = sourceFrom(bytes.subarray(start), {
    base: start,
    startLine: lineEndingsIn(bytes, start) + 1,
  })
  if ('problem' in source) return { ...NOTHING, unreadable: source.problem }

  if (file.kind === 'text')
    return { sections: [], links: [], chunks: await chunksOf(source.text, '') }

  // The body begins after its header, so no frontmatter is read in it: a first line of dashes is a thematic break, and not a second header.
  const document = parseDocument(source.text, { frontmatter: !('block' in header) })
  const outline = outlineIn(document.tree, source.text.length)
  return {
    sections: outline.map((heading, index) => ({
      ord: index + 1,
      depth: heading.depth,
      headingText: storable(heading.text),
      slug: storable(heading.slug),
      startOffset: source.byteOffset(heading.start),
      endOffset: source.byteOffset(heading.end),
    })),
    links: linksIn(document, source).map((link) => {
      // The target is made storable before the fragment is cut from it: a wiki link and an attribute of raw HTML hold a null character of the file as it is written.
      const target = storable(link.target)
      return {
        kind: link.kind,
        rawTarget: storable(link.rawTarget),
        target,
        ...classifyTarget(target),
        startOffset: source.byteOffset(link.start),
        endOffset: source.byteOffset(link.end),
        line: link.line,
        column: link.column,
      }
    }),
    chunks: await chunksUnder(textBlocksIn(document.tree), outline),
  }
}

/** The chunks of the text under the headings of a document: the text between one heading and the next carries the headings above it. */
async function chunksUnder(
  blocks: readonly TextBlock[],
  outline: readonly OutlineHeading[],
): Promise<ChunkRow[]> {
  const chunks: ChunkRow[] = []
  let part: TextBlock[] = []
  let partHeading: number | null = null
  // The last heading that starts before the block being read; the headings are in the order of the text.
  let heading = -1
  const flush = async (): Promise<void> => {
    if (part.length === 0) return
    const under =
      partHeading === null ? [] : [...(outline[partHeading]?.ancestors ?? []), partHeading]
    const path = under.map((index) => outline[index]?.text ?? '')
    chunks.push(
      ...(await chunksOf(
        part.map((block) => block.text).join('\n\n'),
        headingPath(path),
        partHeading === null ? null : partHeading + 1,
      )),
    )
    part = []
  }
  for (const block of blocks) {
    while (
      heading + 1 < outline.length &&
      (outline[heading + 1]?.start ?? Number.POSITIVE_INFINITY) <= block.start
    ) {
      heading += 1
    }
    const under = heading < 0 ? null : heading
    if (under !== partHeading) await flush()
    partHeading = under
    part.push(block)
  }
  await flush()
  return chunks
}

/**
 * The chunks of the text of one part of a document: one when it fits, pieces
 * of at most `CHUNK_TOKENS` tokens when it does not. A chunk never starts
 * nor ends with whitespace, and a piece with nothing in it is no chunk: a
 * document with no text is indexed by its title and summary alone.
 */
async function chunksOf(
  text: string,
  path: string,
  sectionOrd?: number | null,
): Promise<ChunkRow[]> {
  const chunks: ChunkRow[] = []
  for (const piece of await splitToFit(text)) {
    const storableText = storable(piece.trim())
    if (storableText === '') continue
    chunks.push({
      sectionOrd: sectionOrd ?? null,
      headingPath: path,
      text: storableText,
      tokenCount: tokensIn(storableText),
      source: 'document',
    })
  }
  return chunks
}

/**
 * A text the store can keep. The parser gives a null character of a file as
 * the replacement character, and the text of a file that is not Markdown
 * is read here, so the same is done for it: PostgreSQL refuses a null
 * character in a column (found in the review of R1.4).
 */
function storable(text: string): string {
  return text.includes('\u0000') ? text.replaceAll('\u0000', '\uFFFD') : text
}

/** How many lines end before a byte of a file. A line ends with LF, which CRLF ends with too. */
function lineEndingsIn(bytes: Uint8Array, before: number): number {
  let lines = 0
  for (let index = 0; index < before && index < bytes.length; index += 1) {
    if (bytes[index] === 0x0a) lines += 1
  }
  return lines
}
