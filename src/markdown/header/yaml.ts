import {
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Pair,
  type ParsedNode,
  parseDocument,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml'
import { HEADER_PATH, type HeaderIssue, type Position } from './issue'

/** A key and a value as the reader saw them in the text of a header. */
export type HeaderPair = Pair<ParsedNode, ParsedNode | null>

/** How deep the header may nest, which is also how deep the reader follows it. */
export const MAX_DEPTH = 64

/** How many times the reader of YAML follows an alias before it refuses. This is the default of the package. */
export const MAX_ALIAS_EXPANSIONS = 100

/**
 * The text of a header, read as YAML, with the place of every field.
 *
 * The header is read as YAML 1.2 (prd.md, section 7.6): dates and the words
 * yes, no, on and off stay text. What the reader finds wrong is collected as
 * issues, each at its place in the file, and the fields are indexed by path,
 * so that the schema can be told where the field it refuses is.
 */
export interface HeaderSource {
  /** The header as plain data, with aliases resolved; `undefined` when it could not be read. */
  readonly value: unknown
  /** What is wrong with the YAML itself, before any field is looked at. */
  readonly issues: HeaderIssue[]
  /** The pairs at the top of the header, by key. When a key is repeated, the last one is kept (which is an issue). */
  readonly pairs: ReadonlyMap<string, HeaderPair>
  /** Where the field at `path` is; where the field that contains it is, when it is missing; the header's own place when neither is in the file. */
  locate(path: readonly PropertyKey[]): Position
  /** Where an offset in the text of the header is, in the file. */
  position(offset: number): Position
  /** The place of the header itself: its opening line. */
  readonly start: Position
}

/**
 * Reads the text between the two fences of a header.
 *
 * `firstLine` is the line of the file on which the text starts: 2 for a header
 * that follows its opening fence.
 *
 * The reader reports what it cannot read as errors of the document. It is not
 * asked for plain data unless every key is a single value: turning a header
 * whose keys are blocks into data takes a time that grows with every level of
 * nesting, and a header of 64 KiB of `{` would stop the process for minutes.
 */
export function readHeaderSource(text: string, firstLine: number): HeaderSource {
  const lineCounter = new LineCounter()
  const issues: HeaderIssue[] = []
  const start: Position = { line: firstLine - 1, column: 1 }
  const document = parseDocument(text, { lineCounter, prettyErrors: false })

  const position = (offset: number): Position => {
    const { line, col } = lineCounter.linePos(Math.max(0, Math.min(offset, text.length)))
    return { line: line + firstLine - 1, column: col }
  }
  const starts = new Map<string, number>()
  const pairs = new Map<string, HeaderPair>()
  /** Whether the header may be read on into plain data. */
  let readable = true
  let firstAlias: number | undefined

  // The structure is walked without recursion, so that a header nested thousands deep cannot exhaust the stack.
  const queue: { node: ParsedNode | null; path: string[] }[] = [
    { node: document.contents, path: [] },
  ]
  for (let index = 0; index < queue.length; index++) {
    const { node, path } = queue[index] as { node: ParsedNode | null; path: string[] }
    if (node === null) continue
    if (path.length > MAX_DEPTH) {
      if (path.length === MAX_DEPTH + 1) {
        issues.push({
          path: path.slice(0, MAX_DEPTH + 1).join('.'),
          message: `is nested deeper than ${MAX_DEPTH} levels, which is more than the header may hold`,
          ...position(node.range[0]),
        })
      }
      continue
    }
    if (node.tag !== undefined) {
      issues.push({
        path: path.join('.'),
        message: `uses the YAML tag ${shownTag(node.tag)}, and tags are not supported in the header. Write the value as plain YAML`,
        ...position(node.range[0]),
      })
    }
    if (isAlias(node)) {
      firstAlias ??= node.range[0]
      if (node.resolve(document) === undefined) {
        // Reading on would throw for this alias, and would not say where it is.
        readable = false
        issues.push({
          path: path.join('.'),
          message: `is an alias to "*${node.source}", and no anchor of that name is set before it`,
          ...position(node.range[0]),
        })
      }
      continue
    }
    if (isMap(node)) {
      for (const pair of (node as unknown as YAMLMap.Parsed).items) {
        const key = pair.key
        if (isScalar(key)) {
          const keyPath = [...path, String(key.value)]
          starts.set(keyPath.join('.'), key.range[0])
          if (path.length === 0) pairs.set(String(key.value), pair)
          queue.push({ node: pair.value ?? null, path: keyPath })
        } else {
          readable = false
          issues.push({
            path: path.join('.'),
            message:
              'has a key that is not a single value. Each field of the header is one `key: value` line',
            ...position(key.range?.[0] ?? node.range[0]),
          })
        }
      }
    } else if (isSeq(node)) {
      const items = (node as unknown as YAMLSeq.Parsed).items
      items.forEach((item, itemIndex) => {
        if (item === null) return
        const itemPath = [...path, String(itemIndex)]
        starts.set(itemPath.join('.'), item.range[0])
        queue.push({ node: item, path: itemPath })
      })
    }
  }

  // An error at the very end of the text, such as a quote never closed, belongs to the last field.
  const last = Math.max(0, text.length - 1)
  // The reader warns of a tag it does not know; the walk above has refused that tag where it stands.
  const warnings = document.warnings.filter((warning) => warning.code !== 'TAG_RESOLVE_FAILED')
  for (const error of [...document.errors, ...warnings]) {
    const offset = Math.max(error.pos[0], 0)
    const path = pathAt(document, Math.min(offset, last))
    issues.push({
      path: path.length === 0 ? HEADER_PATH : path.join('.'),
      message: describe(error),
      ...position(offset),
    })
  }

  let value: unknown
  if (readable && document.errors.length === 0) {
    try {
      value = document.toJS()
    } catch (error) {
      // The limit on alias expansion throws without a position of its own.
      const aliases = error instanceof ReferenceError
      issues.push({
        path: HEADER_PATH,
        message: aliases
          ? `follows its aliases more than ${MAX_ALIAS_EXPANSIONS} times. Anchors and aliases are allowed, but not to that extent`
          : 'could not be read as YAML',
        ...(aliases && firstAlias !== undefined ? position(firstAlias) : start),
      })
    }
  }

  return {
    value,
    issues,
    pairs,
    start,
    position,
    locate(path) {
      for (let length = path.length; length >= 0; length--) {
        const offset = starts.get(path.slice(0, length).join('.'))
        if (offset !== undefined) return position(offset)
      }
      return start
    },
  }
}

/** What a reader's error says, in the words of the header. */
function describe(error: { code: unknown; message: string }): string {
  if (error.code === 'DUPLICATE_KEY') {
    return 'appears more than once. A field may appear once in the header'
  }
  if (error.message.includes('Maximum call stack size exceeded')) {
    return 'is nested too deeply to be read'
  }
  return error.message
}

/** A tag as it is written: `!!str` for a tag of YAML, and `!name` as it is for one of another kind. */
function shownTag(tag: string): string {
  const local = tag.slice(tag.lastIndexOf(':') + 1)
  return local === tag ? tag : `!!${local}`
}

/**
 * The path of the field that holds an offset of the text: the deepest one
 * that starts at or before it and ends after it.
 */
function pathAt(document: Document.Parsed, offset: number): string[] {
  let node: ParsedNode | null | undefined = document.contents
  const path: string[] = []
  for (let depth = 0; depth <= MAX_DEPTH && node !== null && node !== undefined; depth++) {
    if (isMap(node)) {
      const items: HeaderPair[] = (node as unknown as YAMLMap.Parsed).items
      const pair = items.find(
        (candidate) =>
          candidate.key.range[0] <= offset &&
          offset < (candidate.value ?? candidate.key).range[2] &&
          isScalar(candidate.key),
      )
      if (pair === undefined) return path
      path.push(isScalar(pair.key) ? String(pair.key.value) : '?')
      node = pair.value
    } else if (isSeq(node)) {
      const items: (ParsedNode | null)[] = (node as unknown as YAMLSeq.Parsed).items
      const index = items.findIndex(
        (item) => item !== null && item.range[0] <= offset && offset < item.range[2],
      )
      if (index === -1) return path
      path.push(String(index))
      node = items[index] ?? null
    } else {
      return path
    }
  }
  return path
}
