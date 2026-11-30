import type { Heading, Nodes, Root } from 'mdast'

/**
 * The text of a document as a reader sees it, without the markup
 * (architecture.md, section 6.3: "lightly normalised text"). It is what a
 * chunk holds, and what a search shows a snippet of.
 */

/** A line break written in the markup: two spaces or a backslash at the end of a line, or a `br` or an `hr` tag inside a paragraph. */
const HARD_BREAK = '\n'

/** The tags of raw HTML that a browser shows as a line break or as a rule, whatever their case and their attributes. */
const BREAK_TAG = /^<\/?(?:br|hr)[\t\n\f\r />]/i

/**
 * The text of inline content. An image is read by its alternative text, or
 * as nothing, as a heading reads it: GitHub makes the anchor of a heading
 * from the text a reader reads, and an image has none.
 */
function textOf(node: Nodes, imageAlt: boolean): string {
  switch (node.type) {
    case 'text':
      return node.value.replace(/\s+/g, ' ')
    case 'inlineCode':
      return node.value
    case 'image':
    case 'imageReference':
      return imageAlt ? (node.alt ?? '') : ''
    case 'break':
      return HARD_BREAK
    case 'html':
      // A `br` or an `hr` inside a paragraph breaks the line for a reader. Any other raw HTML is nothing, as `<b>` between two words is.
      return BREAK_TAG.test(node.value) ? HARD_BREAK : ''
    case 'footnoteReference':
      return ''
    default:
      return 'children' in node
        ? node.children.map((child) => textOf(child, imageAlt)).join('')
        : ''
  }
}

/**
 * The text of inline content: the text of a link instead of its syntax, no
 * emphasis markers, the alternative text of an image in place of the image,
 * code without its backticks. Raw HTML contributes nothing. A soft line
 * break is a space, as a browser shows it; a hard one is a line break.
 */
export function inlineText(node: Nodes): string {
  return textOf(node, true)
}

/** The text of inline content as one trimmed line, with no space around a hard line break. */
function inlineLine(node: Nodes): string {
  return inlineText(node)
    .replace(/ *\n */g, HARD_BREAK)
    .trim()
}

/**
 * The text of a heading as a reader sees it: code and the text of a link
 * included, an image and raw HTML left out, in one line. It is what the
 * outline holds, and what the anchor of the heading is made from.
 */
export function headingText(node: Heading): string {
  return textOf(node, false).replace(/\s+/g, ' ').trim()
}

/**
 * The text the anchor of a heading is made from, as GitHub reads it: the
 * text and the code as the tree gives them, a link by its label, an image and
 * raw HTML as nothing. Unlike `headingText` it trims nothing and keeps every
 * space, because each space of a heading is a hyphen of its anchor (see
 * `anchors.ts`). A line break inside a heading is no space, by the rule of
 * `github-slugger`, the reference of the rule: the two lines of a heading are
 * read as one word.
 */
export function anchorText(node: Heading): string {
  return anchorSource(node)
}

function anchorSource(node: Nodes): string {
  switch (node.type) {
    case 'text':
    case 'inlineCode':
      return node.value
    case 'html':
      return ''
    default:
      return 'children' in node ? node.children.map(anchorSource).join('') : ''
  }
}

/** A block of the document that carries text, and the index of the text where it starts. */
export interface TextBlock {
  readonly start: number
  readonly text: string
}

/**
 * The blocks of a document that carry text, in the order of the document: a
 * paragraph is one line, a code block is its code, a table is a line a row.
 * What they are inside, a list item or a quotation, is not marked.
 *
 * A heading carries none: the text of a section is the text under its
 * heading. The frontmatter holds the header, which is indexed from the
 * columns of the document and not as text. Raw HTML and the definitions of
 * references hold nothing a reader reads.
 */
export function textBlocksIn(tree: Root): TextBlock[] {
  const blocks: TextBlock[] = []
  const walk = (node: Nodes): void => {
    const start = node.position?.start.offset
    if (start === undefined) return
    switch (node.type) {
      case 'paragraph':
        blocks.push({ start, text: inlineLine(node) })
        return
      case 'code':
        blocks.push({ start, text: node.value.replace(/\r\n?/g, '\n') })
        return
      case 'table':
        blocks.push({ start, text: tableText(node.children) })
        return
      case 'heading':
      case 'yaml':
        return
      default:
        if ('children' in node) for (const child of node.children as readonly Nodes[]) walk(child)
    }
  }
  for (const child of tree.children) walk(child)
  return blocks.filter((block) => block.text.trim() !== '')
}

/** A table as text: a row a line, its cells apart from one another. The row of dashes is not in the tree. */
function tableText(rows: readonly Nodes[]): string {
  return rows
    .map((row) =>
      'children' in row
        ? (row.children as readonly Nodes[])
            .map((cell) => inlineText(cell).replace(/\s+/g, ' ').trim())
            .join(' | ')
        : '',
    )
    .join('\n')
    .trim()
}
