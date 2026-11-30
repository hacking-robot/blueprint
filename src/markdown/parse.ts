import type { Nodes, Root } from 'mdast'
import { toString as nodeText } from 'mdast-util-to-string'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { type Processor, unified } from 'unified'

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

// ---- Where the target of a link stands ----

/**
 * The tokens of the parser between which the target of a link is written:
 * the destination of a link, of an image or of a definition, and the address
 * of an autolink. The tree does not say where a destination starts inside
 * `[text](destination)`, and the text before it may hold brackets,
 * parentheses and code of its own; the parser knows, because it found the
 * destination itself.
 */
const destinationTokens: ReadonlySet<string> = new Set([
  'resourceDestinationString',
  'definitionDestinationString',
  'autolinkProtocol',
  'autolinkEmail',
])

/** The autolinks: a link whose address the parser found as a token of its own, written in angle brackets. */
const autolinkTokens: ReadonlySet<string> = new Set(['autolinkProtocol', 'autolinkEmail'])

/** Where the target of a link, an image, a definition or an autolink stands in the text that was parsed. */
export interface DestinationRange {
  /** The index of the first character of the target in the text. */
  readonly start: number
  /** One past the index of its last character. */
  readonly end: number
  readonly line: number
  readonly column: number
  /** Whether it is an autolink, as `<https://…>` is. */
  readonly autolink: boolean
}

/** The tree of a document, with the place of the target of each of its links. */
export interface ParsedDocument {
  readonly tree: Root
  /** Where the target of a link, an image, a definition or an autolink stands; `undefined` for any other node, and for a link written with no target, as `[text]()`. */
  readonly destinationOf: (node: Nodes) => DestinationRange | undefined
}

interface ListenerContext {
  /** The nodes and fragments being built. The last of them is the node whose token just closed. */
  readonly stack: readonly unknown[]
}

interface ListenerToken {
  readonly type: string
  readonly start: { readonly offset?: number; readonly line?: number; readonly column?: number }
  readonly end: { readonly offset?: number }
}

/**
 * The ranges of the document being parsed. The parser runs in one piece,
 * from its first token to its last, so one place to write them in is enough.
 */
let ranges = new WeakMap<object, DestinationRange>()

/**
 * A listener on the parser (`mdast-util-from-markdown`, `Extension.afterExit`):
 * it is told of every token once the parser is done with it, and does not
 * change what the parser builds. When the token is a destination, the node
 * it belongs to is the last on the parser's stack, as the parser's own
 * handling of the destination relies on too.
 */
function destinationListener(this: Processor) {
  const extensions = extensionsOf(this)
  extensions.push({
    afterExit(this: ListenerContext, token: ListenerToken) {
      if (!destinationTokens.has(token.type)) return
      const node = this.stack[this.stack.length - 1]
      if (node === null || typeof node !== 'object') return
      const { start, end } = token
      if (start.offset === undefined || end.offset === undefined) return
      ranges.set(node, {
        start: start.offset,
        end: end.offset,
        line: start.line ?? 1,
        column: start.column ?? 1,
        autolink: autolinkTokens.has(token.type),
      })
    },
  })
}

/**
 * The extensions the parser is given when it builds the tree. They are kept
 * on the processor's data, where every plugin that reads the tree adds its
 * own; unified types them as unknown, so they are read and written as a list.
 */
function extensionsOf(processor: Processor): unknown[] {
  const held = processor.data('fromMarkdownExtensions')
  const extensions = Array.isArray(held) ? held : held === undefined ? [] : [held]
  processor.data('fromMarkdownExtensions', extensions)
  return extensions
}

/** The tree of a whole Markdown document, a header at its start included. */
const documentProcessor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml'])
  .use(remarkGfm)
  .use(destinationListener)
  .freeze()

/**
 * The tree of the body of a document whose header was cut away. No frontmatter
 * is read: a first line of dashes is a thematic break, as a reader sees it.
 * With the frontmatter read, the text down to the next line of dashes was
 * taken for a header, and gave no chunk, no heading and no link.
 */
const noFrontmatterProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(destinationListener)
  .freeze()

/** `frontmatter` says whether the text may begin with a header, which is read as one `yaml` node that carries nothing. It does, unless the caller has cut the header away. */
export interface ParseOptions {
  readonly frontmatter?: boolean
}

/**
 * The syntax tree of a Markdown document, and the place of the target of each
 * of its links (FR-K2). The indices are into `text`: the parser counts
 * UTF-16 units from the first character of the text it is given.
 */
export function parseDocument(text: string, options: ParseOptions = {}): ParsedDocument {
  ranges = new WeakMap()
  const processor = options.frontmatter === false ? noFrontmatterProcessor : documentProcessor
  const tree = processor.parse(text)
  const found = ranges
  return { tree, destinationOf: (node) => found.get(node) }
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
