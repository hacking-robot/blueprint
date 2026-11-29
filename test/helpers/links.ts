/**
 * Every link of a Markdown file must resolve (FR-G5): a relative link names a
 * file that exists, and its anchor, when it has one, a heading of that file.
 * Links to other sites are not checked: they need the network, and the
 * repository is not the place that keeps them.
 */

const LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
const HEADING = /^#{1,6} +(.+?) *#*$/gm
const CODE = /^(```|~~~).*\n[\s\S]*?^\1/gm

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
  const slugs = new Map<string, Set<string>>()
  const headingsOf = (path: string): Set<string> => {
    let found = slugs.get(path)
    if (found === undefined) {
      const text = read(path)
      found = new Set(text === undefined ? [] : slugHeadings(text))
      slugs.set(path, found)
    }
    return found
  }
  for (const file of files) {
    const text = file.text.replace(CODE, (block) => block.replace(/[^\n]/g, ' '))
    for (const match of text.matchAll(LINK)) {
      const target = match[1] ?? ''
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
      const line = text.slice(0, match.index).split('\n').length
      const [wanted, anchor] = target.split('#')
      const path = wanted === undefined || wanted === '' ? file.name : join(file.name, wanted)
      if (read(path) === undefined) {
        faults.push(`${file.name}:${line}: ${target}: there is no such file`)
        continue
      }
      if (
        anchor !== undefined &&
        anchor !== '' &&
        !headingsOf(path).has(decodeURIComponent(anchor))
      ) {
        faults.push(`${file.name}:${line}: ${target}: there is no such heading in ${path}`)
      }
    }
  }
  return faults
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

/** The anchors of the headings of a file, as GitHub writes them. */
function slugHeadings(text: string): string[] {
  const counts = new Map<string, number>()
  return [...text.replace(CODE, '').matchAll(HEADING)].map((match) => {
    const plain = (match[1] ?? '')
      .replace(/`/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .toLowerCase()
    const base = plain
      .replace(/[^ \p{L}\p{N}\p{M}_-]/gu, '')
      .trim()
      .replace(/ /g, '-')
    // A heading that repeats an earlier one gets a number after it.
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    return seen === 0 ? base : `${base}-${seen}`
  })
}
