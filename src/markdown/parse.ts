import type { Root } from 'mdast'
import { toString as nodeText } from 'mdast-util-to-string'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

/**
 * The Markdown parser (D-04): remark with frontmatter and GitHub-flavoured
 * Markdown. It is the only Markdown parser in the service. Every node carries
 * its position, which the indexer uses for the outline, the references and the
 * rewriting of links.
 *
 * The position of the frontmatter node is not used to find the header. It is
 * one short when the file starts with a byte order mark, it moves when the
 * header holds a character outside the Basic Multilingual Plane, and it does
 * not say whether the line ending of the closing fence belongs to the header.
 * The header is located in the bytes instead (`markdown/header/frontmatter`),
 * and a test checks that the two agree on where the header is.
 */
const processor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml'])
  .use(remarkGfm)
  .freeze()

/** The syntax tree of a Markdown document. */
export function parseMarkdown(text: string): Root {
  return processor.parse(text)
}

// The parser without frontmatter, for a text that has none: the body of a document.
const bodyProcessor = unified().use(remarkParse).use(remarkGfm).freeze()

/**
 * How much of a body is read to find its first paragraph. Parsing costs about
 * 1.3 ms per KB (D-04), so this keeps the cost of finding the paragraph near
 * 10 ms whatever the size of the document.
 */
export const PARAGRAPH_WINDOW_BYTES = 8192

/**
 * The first paragraph of a Markdown text, as plain text with its whitespace
 * collapsed and cut to `limit` characters; `undefined` when the text has no
 * paragraph that is known to be complete.
 *
 * `text` is the start of a body and `truncated` says whether more of the body
 * follows it. Only the line right after a paragraph can change it: it may be
 * the underline that makes the paragraph a heading, or a continuation of its
 * text. A paragraph whose next line is not in a truncated text is therefore
 * left out.
 *
 * One limit of reading only the start of a body: a reference-style link of the
 * paragraph whose definition stands further down is read as it is written, in
 * brackets, because the parser cannot see the definition.
 */
export function firstParagraph(
  text: string,
  truncated: boolean,
  limit: number,
): string | undefined {
  const paragraph = bodyProcessor.parse(text).children.find((node) => node.type === 'paragraph')
  const position = paragraph?.position
  if (paragraph === undefined || position === undefined) return undefined
  if (truncated && linesEndingIn(text) - position.end.line < 1) return undefined
  const summary = nodeText(paragraph).replace(/\s+/g, ' ').trim()
  if (summary === '') return undefined
  const characters = Array.from(summary)
  return characters.length > limit ? characters.slice(0, limit).join('') : summary
}

/** How many lines of a text end in it: a last line without a line ending is not counted. */
function linesEndingIn(text: string): number {
  let lines = 0
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 0x0a) lines += 1
  }
  return lines
}
