import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { headingSlugger } from '../../src/markdown/anchors'

/**
 * Every link of a Markdown file must resolve (FR-G5): a relative link names a
 * file that exists, and its anchor, when it has one, a heading of that file.
 * Links to other sites are not checked: they need the network, and the
 * repository is not the place that keeps them.
 *
 * The links and the headings are read with the Markdown parser of the service
 * (D-04), so that a link is found wherever GitHub makes one of it: with a
 * title, by reference to a definition, in a table, in a heading. A link
 * inside code is not a link. A link written in raw HTML is not read.
 *
 * The anchors are made with the rule the indexer gives a heading of a
 * document (R1.8): one rule, so that the two cannot disagree.
 */

/** What this check reads of a node of the syntax tree. */
interface Node {
  type: string
  url?: string
  identifier?: string
  value?: string
  children?: Node[]
  position?: { start: { line: number } }
}

interface Page {
  /** A link to look at: its target and its line, and for a link by reference the line of its definition. */
  readonly links: { target: string; line: number; definedOn?: number }[]
  /** The anchors of the headings, as GitHub writes them. */
  readonly anchors: ReadonlySet<string>
}

const processor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml'])
  .use(remarkGfm)
  .freeze()

export interface MarkedFile {
  /** Where the file is, from the root of the repository. */
  readonly name: string
  readonly text: string
}

/** The links that resolve nowhere, one line per link; nothing when they all resolve. */
export function brokenLinksIn(
  files: readonly MarkedFile[],
  read: (path: string) => string | undefined,
): string[] {
  const faults: string[] = []
  const pages = new Map<string, Page>()
  const pageOf = (path: string): Page | undefined => {
    let page = pages.get(path)
    if (page === undefined) {
      const text = read(path)
      if (text === undefined) return undefined
      page = readPage(text)
      pages.set(path, page)
    }
    return page
  }
  for (const file of files) pages.set(file.name, readPage(file.text))
  for (const file of files) {
    for (const { target, line, definedOn } of pages.get(file.name)?.links ?? []) {
      if (ELSEWHERE.test(target)) continue
      const [wanted = '', anchor] = target.split('#')
      const name = decoded(wanted.split('?', 1)[0] ?? '')
      const path = name === '' ? file.name : join(file.name, name)
      // For a link by reference, the place to correct is the definition.
      const defined = definedOn === undefined ? '' : ` (defined on line ${definedOn})`
      if (pageOf(path) === undefined) {
        faults.push(`${file.name}:${line}: ${target}: there is no such file${defined}`)
        continue
      }
      if (anchor !== undefined && anchor !== '' && !pageOf(path)?.anchors.has(decoded(anchor))) {
        faults.push(
          `${file.name}:${line}: ${target}: there is no such heading in ${path}${defined}`,
        )
      }
    }
  }
  return faults
}

/** A link to another site: a scheme of its own, or a protocol-relative address. */
const ELSEWHERE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

/** The links and the heading anchors of a page. */
function readPage(text: string): Page {
  const found: { target?: string; identifier?: string; line: number }[] = []
  const definitions = new Map<string, { target: string; line: number }>()
  const slugOf = headingSlugger()
  const anchors = new Set<string>()
  const visit = (node: Node): void => {
    const line = node.position?.start.line ?? 1
    if ((node.type === 'link' || node.type === 'image') && node.url !== undefined) {
      found.push({ target: node.url, line })
    } else if (node.type === 'linkReference' || node.type === 'imageReference') {
      found.push({ identifier: node.identifier, line })
    } else if (node.type === 'definition') {
      definitions.set(node.identifier ?? '', { target: node.url ?? '', line })
    } else if (node.type === 'heading') {
      // A heading that repeats an earlier one gets a number after it.
      anchors.add(slugOf(plainText(node)))
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(processor.parse(text) as unknown as Node)
  const links: Page['links'] = []
  for (const { target, identifier, line } of found) {
    if (target !== undefined) links.push({ target, line })
    else {
      // Without a definition, GitHub shows the brackets as they are written: there is no link.
      const definition = definitions.get(identifier ?? '')
      if (definition !== undefined) {
        links.push({ target: definition.target, line, definedOn: definition.line })
      }
    }
  }
  return { links, anchors }
}

/** The text of a heading as a reader sees it: code and the text of a link included, an image left out. */
function plainText(node: Node): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? ''
  return (node.children ?? []).map(plainText).join('')
}

/** Where a relative link leads, from the file that holds it. */
function join(from: string, to: string): string {
  const parts: string[] = []
  for (const segment of `${from.split('/').slice(0, -1).join('/')}/${to}`.split('/')) {
    if (segment === '.' || segment === '') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return parts.join('/')
}

/** A path or an anchor as it was written, which may be percent-encoded. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
