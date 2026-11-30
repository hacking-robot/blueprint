import type { Nodes } from 'mdast'
import { visit } from 'unist-util-visit'
import type { LinkKind, LinkRow } from '../domain/derived'
import type { ParsedDocument } from './parse'
import type { Point, Source } from './source'

/**
 * Every reference of a Markdown document with its position (FR-K2): links,
 * images, the definitions of references, the addresses of autolinks, the
 * `src` and `href` of raw HTML, and wiki links. One for each place where a
 * target is written in the file.
 *
 * They are read from the syntax tree, so a target is found wherever Markdown
 * makes a link of one, and nowhere else: not inside code, which holds no
 * link however it is written. The place of each target comes from the parser
 * itself (D-04), not from a reading of the text.
 */

/** A reference with the place of its target. The offsets are indices into the text of the source. */
export interface ExtractedLink {
  readonly kind: LinkKind
  /** The target as the file writes it. */
  readonly rawTarget: string
  /**
   * The target as the parser reads it: character references and backslash
   * escapes decoded. An autolink literal and an email address carry the
   * scheme a browser gives them, `http://` and `mailto:`, which the file
   * does not write.
   */
  readonly target: string
  readonly start: number
  readonly end: number
  /** The line and the column of the target in the file, from 1. */
  readonly line: number
  readonly column: number
}

/**
 * A wiki link, as wiki tools write it: `[[target]]`, with a part of the
 * document after a `#`, and the text to show after a `|`. Markdown knows
 * none of it, so the parser gives it as text and it is read here, from the
 * text as it is written.
 */
const WIKI_LINK = /\[\[([^\][|#\n]*)(?:#([^\][|\n]*))?(?:\|[^\][\n]*)?\]\]/g

/** Every reference of a document, in the order in which their targets stand in the text. */
export function linksIn(document: ParsedDocument, source: Source): ExtractedLink[] {
  const links: ExtractedLink[] = []
  const { text } = source

  /** Notes a target that stands from `start` to `end`, at `point` where the parser says where that is. */
  const add = (
    kind: LinkKind,
    start: number,
    end: number,
    rawTarget: string,
    target: string,
    point?: Point,
  ): void => {
    const here = point ?? source.pointAt(start)
    links.push({
      kind,
      rawTarget,
      target,
      start,
      end,
      // The lines of the parser start where the text does, at the line of the file the text comes from.
      line: here.line + source.startLine - 1,
      column: here.column,
    })
  }

  visit(document.tree, (node: Nodes) => {
    const position = node.position
    const index = position?.start.offset
    if (position === undefined || index === undefined) return
    switch (node.type) {
      case 'link':
      case 'image':
      case 'definition': {
        const found = document.destinationOf(node)
        if (found !== undefined) {
          const rawTarget = text.slice(found.start, found.end)
          add(
            found.autolink ? 'autolink' : node.type,
            found.start,
            found.end,
            rawTarget,
            node.url,
            { line: found.line, column: found.column },
          )
        } else if (node.type === 'link' && node.url !== '') {
          // An autolink literal (GitHub-flavoured Markdown): the address is the text itself, with the scheme a browser assumes.
          const end = position.end.offset ?? index
          add('autolink', index, end, text.slice(index, end), node.url)
        } else {
          // A link or an image written with no target, as `[text]()`: the target is empty, and stands between the parentheses.
          const at = (position.end.offset ?? index) - 1
          add(node.type, at, at, '', '')
        }
        return
      }
      case 'html': {
        const raw = text.slice(index, position.end.offset)
        for (const attribute of attributesIn(raw)) {
          add(
            'html',
            index + attribute.start,
            index + attribute.end,
            raw.slice(attribute.start, attribute.end),
            attribute.value,
          )
        }
        return
      }
      case 'text': {
        const raw = text.slice(index, position.end.offset)
        for (const match of raw.matchAll(WIKI_LINK)) {
          const target = match[1] ?? ''
          const fragment = match[2]
          // `[[]]` is not a link; `[[#Part]]` is, to a part of the document itself.
          if (target === '' && fragment === undefined) continue
          const start = (match.index ?? 0) + 2
          const end = start + target.length + (fragment === undefined ? 0 : fragment.length + 1)
          const written = raw.slice(start, end)
          add('wiki', index + start, index + end, written, written)
        }
      }
    }
  })
  return links.sort((left, right) => left.start - right.start)
}

/** What a target names (architecture.md, section 6.4): a document by its id or by its path, a part of the document that holds the link, or an address elsewhere. */
export function classifyTarget(target: string): Pick<LinkRow, 'targetKind' | 'fragment'> {
  const hash = target.indexOf('#')
  const fragment = hash === -1 ? null : target.slice(hash + 1)
  const rest = hash === -1 ? target : target.slice(0, hash)
  // The document itself, or a part of it: nothing stands before the first `#`, or only a query, as in `[page 2](?page=2)`.
  if (rest === '' || rest.startsWith('?')) return { targetKind: 'fragment', fragment }
  // A scheme of its own, as `https:` or `mailto:`, or a protocol-relative address.
  if (SCHEME.test(rest) || rest.startsWith('//')) return { targetKind: 'external', fragment }
  if (UUID.test(rest)) return { targetKind: 'id', fragment }
  return { targetKind: 'path', fragment }
}

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** An attribute of raw HTML whose value is an address, and where the value stands in the HTML. */
export interface HtmlAttribute {
  /** The value as the parser of HTML would read it: the entities decoded. */
  readonly value: string
  readonly start: number
  readonly end: number
}

/** How much of the text a name of a tag or of an attribute is read in: no name is longer, and the rest is not copied for each tag. */
const NAME_WINDOW = 256

/**
 * The `src` and `href` of the tags of a piece of raw HTML, and the place of
 * each value. What is not a tag is not read: a comment, and the content of a
 * `script` or a `style` element, in capitals as in lower case, since HTML
 * reads the name of a tag without regard to its case and its quotes may hold
 * anything. The five entities of XML and the numeric ones are decoded; the
 * other named entities need a table the service does not keep, and stay as
 * they are written.
 *
 * The text cannot make this loop for ever: every step moves on by at least
 * one character, to a marker found ahead, or to the end. Nor can it make the
 * reading grow faster than the text: a name is read inside a window of a few
 * characters, and the lower case of the text, which a `script` or a `style`
 * element needs, is made once (a block of 150,000 tags took 111 s before,
 * found in the fuzz of R1.8).
 */
export function attributesIn(html: string): HtmlAttribute[] {
  const found: HtmlAttribute[] = []
  const length = html.length
  let at = 0
  let lower: string | undefined
  while (at < length) {
    if (html[at] !== '<') {
      at += 1
      continue
    }
    const next = html[at + 1]
    if (next === '!') {
      at = html.startsWith('<!--', at) ? endOf(html, at + 4, '-->') : endOf(html, at + 2, '>')
      continue
    }
    if (next === '?') {
      at = endOf(html, at + 2, '?>')
      continue
    }
    const nameStart = next === '/' ? at + 2 : at + 1
    const name = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(nameStart, nameStart + NAME_WINDOW))?.[0]
    // Not a tag: a `<` in text, as in `a < b`.
    if (name === undefined) {
      at += 1
      continue
    }
    const tag = readTag(html, nameStart + name.length, found)
    // HTML reads the name of a tag without regard to its case, as it reads the name of an attribute.
    const element = name.toLowerCase()
    if (next !== '/' && !tag.selfClosing && (element === 'script' || element === 'style')) {
      // Nothing inside the element is markup, until its end tag. The text in lower case is made once, on the first such tag.
      lower ??= html.toLowerCase()
      const end = lower.indexOf(`</${element}`, tag.end)
      at = end === -1 ? length : end
      continue
    }
    at = tag.end
  }
  return found
}

/** Reads the attributes of a tag after its name, up to and including its `>`. */
function readTag(
  html: string,
  from: number,
  found: HtmlAttribute[],
): { end: number; selfClosing: boolean } {
  let at = from
  while (at < html.length) {
    const code = html.charCodeAt(at)
    if (code === 62) return { end: at + 1, selfClosing: html.charAt(at - 1) === '/' }
    if (isWhitespace(code) || code === 47) {
      at += 1
      continue
    }
    const name = /^[^\s"'=/<>\p{Cc}]+/u.exec(html.slice(at, at + NAME_WINDOW))?.[0] ?? ''
    // A quote or an equals sign where a name should be: it is skipped, so that the loop moves on.
    if (name === '') {
      at += 1
      continue
    }
    at += name.length
    at = skipWhitespace(html, at)
    if (html[at] !== '=') continue
    at = skipWhitespace(html, at + 1)
    const quote = html[at]
    if (quote === '"' || quote === "'") {
      const start = at + 1
      const close = html.indexOf(quote, start)
      const end = close === -1 ? html.length : close
      if (isAddress(name)) found.push({ value: decodeEntities(html.slice(start, end)), start, end })
      if (close === -1) return { end: html.length, selfClosing: false }
      at = close + 1
      continue
    }
    const start = at
    while (at < html.length && !isWhitespace(html.charCodeAt(at)) && html[at] !== '>') at += 1
    if (isAddress(name))
      found.push({ value: decodeEntities(html.slice(start, at)), start, end: at })
  }
  return { end: html.length, selfClosing: false }
}

/** Whether an attribute holds an address. HTML reads the names of its attributes without regard to their case. */
const isAddress = (attribute: string): boolean => {
  const name = attribute.toLowerCase()
  return name === 'src' || name === 'href'
}

/** Where `marker` first stands from `from` on, and one past it; or the end of the text. */
function endOf(text: string, from: number, marker: string): number {
  const at = text.indexOf(marker, from)
  return at === -1 ? text.length : at + marker.length
}

function skipWhitespace(text: string, from: number): number {
  let at = from
  while (at < text.length && isWhitespace(text.charCodeAt(at))) at += 1
  return at
}

/** A space, a tab, a line feed, a carriage return or a form feed, which HTML allows between the parts of a tag. */
function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** The five entities of XML and the numeric ones, decoded. A code point that is no character, or that the store cannot keep, stays as it is written. */
export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi,
    (written, entity: string) => {
      if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()] ?? written
      const code =
        entity.charAt(1).toLowerCase() === 'x'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10)
      const isCharacter = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      return isCharacter ? String.fromCodePoint(code) : written
    },
  )
}
