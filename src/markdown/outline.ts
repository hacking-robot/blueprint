import type { Root } from 'mdast'
import { visit } from 'unist-util-visit'
import { headingSlugger } from './anchors'
import { anchorText, headingText } from './text'

/**
 * The outline of a document (architecture.md, sections 5.1 and 6.3): every
 * heading with its anchor and the span of its section. It is read from the
 * syntax tree, so a heading is found wherever Markdown makes one: under a
 * list item or a quotation, and under a line of dashes as well as after
 * hashes. A line of hashes inside code is not a heading.
 */

/** A heading and its section. The offsets are indices into the text that was parsed. */
export interface OutlineHeading {
  /** From 1 to 6. */
  readonly depth: number
  /** The text of the heading as a reader sees it. */
  readonly text: string
  /** The anchor GitHub gives the heading. */
  readonly slug: string
  /** Where the heading starts. */
  readonly start: number
  /**
   * Where the section ends: the start of the next heading of the same or a
   * higher level, or the end of the document. The sections of the headings
   * under it lie inside.
   */
  readonly end: number
  /** The headings above it, outermost first, each as its place in the outline. */
  readonly ancestors: readonly number[]
}

/**
 * Every heading of `tree`, in the order in which the headings stand in it,
 * each with the span of its section. `endOfText` is one past the last
 * character of the text.
 */
export function outlineIn(tree: Root, endOfText: number): OutlineHeading[] {
  const slugOf = headingSlugger()
  const headings: Omit<OutlineHeading, 'end' | 'ancestors'>[] = []
  visit(tree, 'heading', (node) => {
    const start = node.position?.start.offset
    if (start === undefined) return
    const text = headingText(node)
    // The anchor is made from the text as GitHub reads it, not from the text in one line.
    headings.push({ depth: node.depth, text, slug: slugOf(anchorText(node)), start })
  })
  const ends: number[] = headings.map(() => endOfText)
  const ancestors: number[][] = headings.map(() => [])
  // The headings whose section is still open, the innermost last. A heading closes every open section of its level or of a deeper one.
  const open: number[] = []
  headings.forEach((heading, index) => {
    for (
      let last = open.at(-1);
      last !== undefined && (headings[last]?.depth ?? 0) >= heading.depth;
      last = open.at(-1)
    ) {
      open.pop()
      ends[last] = heading.start
    }
    ancestors[index] = [...open]
    open.push(index)
  })
  return headings.map((heading, index) => ({
    ...heading,
    end: ends[index] ?? endOfText,
    ancestors: ancestors[index] ?? [],
  }))
}
