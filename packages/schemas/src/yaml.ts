import {
  type Alias,
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Pair,
  type ParsedNode,
  parseDocument,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml'
import { HEADER_PATH, type HeaderIssue, type Position } from './issue'
import { isDocumentType, isExtension } from './schema'

/** A key and a value as the reader saw them in the text of a header. */
export type HeaderPair = Pair<ParsedNode, ParsedNode | null>

/** How deep the header may nest, which is also how deep the reader follows it. */
export const MAX_DEPTH = 64

/** How many times the reader of YAML follows an alias before it refuses. This is the default of the package. */
export const MAX_ALIAS_EXPANSIONS = 100

/**
 * The marker that ends a document of YAML, on a line of its own: three dots at
 * the start of the line, then nothing but spaces and a comment. It ends the
 * header where it stands, so the header is refused at it (D-05).
 */
const DOCUMENT_END = /^\.\.\.[ \t]*(?:#.*)?$/m

/**
 * Where the service may add a field at the top of a header: after the last
 * one, at the indentation of the others. Only a block mapping of plain keys
 * at one indentation can take a line there. A flow collection is closed on
 * the line of its last field, and an explicit key has its value on the line
 * after it, so no line can be added after either.
 */
export type Appending = { readonly indent: number } | { readonly problem: 'flow' | 'keys' }

/**
 * Whether a top-level field has the one form the service can write into: one
 * line, `key: value`, with a value that is a single plain or quoted value
 * (architecture.md, D-05, rule 3). A value over several lines, a list, a block,
 * an anchor, an alias or a tag cannot be replaced on its line.
 *
 * `lineOf` gives the line of an offset in the text of the header.
 */
export function isWritableField(pair: HeaderPair, lineOf: (offset: number) => number): boolean {
  const { key, value } = pair
  if (!isScalar(key) || !isScalar(value)) return false
  if (value.tag !== undefined || value.anchor !== undefined) return false
  const [keyStart] = (key as Scalar.Parsed).range
  const [valueStart, valueEnd] = (value as Scalar.Parsed).range
  const line = lineOf(keyStart)
  return lineOf(valueStart) === line && lineOf(Math.max(valueStart, valueEnd - 1)) === line
}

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
  /** Where a field may be added at the top of the header. */
  readonly appending: Appending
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
  const end = DOCUMENT_END.exec(text)
  if (end !== null) {
    // The reader of YAML says nothing when nothing but comments and blank lines follow the marker: the
    // fields the service stamps would then be written after it, and the file would not read back. Measured
    // in the second review of R1.D3: such a file was answered 500.
    readable = false
    issues.push({
      path: HEADER_PATH,
      message:
        'holds `...` on a line of its own, and `...` ends a YAML document. A header is one document, closed by ---: take the line out',
      ...position(end.index),
    })
  }
  let firstAlias: number | undefined
  /** The aliases whose anchor is set before them, found the first time one is met. */
  let followed: Set<Alias> | undefined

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
        path: path.length === 0 ? HEADER_PATH : path.join('.'),
        message: `uses the YAML tag ${shownTag(node.tag)}, and tags are not supported in the header. Write the value as plain YAML`,
        ...position(node.range[0]),
      })
    }
    if (isAlias(node)) {
      firstAlias ??= node.range[0]
      followed ??= followedAliases(document)
      if (!followed.has(node)) {
        // Reading on would throw for this alias, and would not say where it is.
        readable = false
        issues.push({
          path: path.length === 0 ? HEADER_PATH : path.join('.'),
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
          if (key.tag !== undefined) {
            // Left out of the plain data as well: a tag on a key can resolve to a Buffer or a Date, and the reader would warn of it.
            readable = false
            issues.push({
              path: path.length === 0 ? HEADER_PATH : path.join('.'),
              message: `uses the YAML tag ${shownTag(key.tag)} on a key, and tags are not supported in the header. Write the key as plain YAML`,
              ...position(key.range[0]),
            })
          }
          if (typeof key.value !== 'string' && isUnderExtension(path)) {
            // Turned into plain data, such a key becomes text of the reader's choosing: `~` becomes an empty key, and `1.0` becomes `1`.
            issues.push({
              path: path.length === 0 ? HEADER_PATH : path.join('.'),
              message: `has ${shownKey(key)}, and a key under x_ must be text. Write it in quotes`,
              ...position(key.range[0]),
            })
          }
          starts.set(keyPath.join('.'), key.range[0])
          if (path.length === 0) pairs.set(String(key.value), pair)
          queue.push({ node: pair.value ?? null, path: keyPath })
        } else {
          readable = false
          issues.push({
            path: path.length === 0 ? HEADER_PATH : path.join('.'),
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
  // The errors are taken in the order of the text, where the reader reports most of them but not all.
  const warnings = document.warnings.filter((warning) => warning.code !== 'TAG_RESOLVE_FAILED')
  const errors = [...document.errors, ...warnings].sort((left, right) => left.pos[0] - right.pos[0])
  for (const error of errors) {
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
    appending: appendingOf(document, text, lineCounter),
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

/**
 * Where a field may be added at the top of the header: the indentation of its
 * keys, when they are plain keys of a block mapping that each start their own
 * line at one indentation.
 */
function appendingOf(document: Document.Parsed, text: string, lineCounter: LineCounter): Appending {
  const contents = document.contents
  if (!isMap(contents) || contents.flow === true) return { problem: 'flow' }
  let indent: number | undefined
  for (const { key } of (contents as unknown as YAMLMap.Parsed).items) {
    if (!isScalar(key)) return { problem: 'keys' }
    const [keyStart] = (key as Scalar.Parsed).range
    const { col } = lineCounter.linePos(keyStart)
    // Nothing but spaces may come before a key on its line. An explicit key, `? title`, has its value on the next line.
    if (/[^ ]/.test(text.slice(keyStart - col + 1, keyStart))) return { problem: 'keys' }
    indent ??= col - 1
    if (col - 1 !== indent) return { problem: 'keys' }
  }
  return { indent: indent ?? 0 }
}

/**
 * The aliases whose anchor is set before them, which is how the library
 * resolves an alias when it turns the header into data. Its own `resolve`
 * walks the whole document for every alias, so a header of thousands took
 * seconds. This walks the document once, in the same order: a key before its
 * value, and an anchor counts only after it has been met.
 */
function followedAliases(document: Document.Parsed): Set<Alias> {
  const followed = new Set<Alias>()
  const anchors = new Set<string>()
  const stack: (ParsedNode | null | undefined)[] = [document.contents]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === null || node === undefined) continue
    if (isAlias(node) && anchors.has(node.source)) followed.add(node)
    if (node.anchor !== undefined) anchors.add(node.anchor)
    if (isMap(node)) {
      const items = (node as unknown as YAMLMap.Parsed).items as HeaderPair[]
      // Pushed from the last, so that the first is taken first.
      for (let index = items.length - 1; index >= 0; index--) {
        const pair = items[index] as HeaderPair
        stack.push(pair.value, pair.key)
      }
    } else if (isSeq(node)) {
      const items = (node as unknown as YAMLSeq.Parsed).items as (ParsedNode | null)[]
      for (let index = items.length - 1; index >= 0; index--) stack.push(items[index])
    }
  }
  return followed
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

/** A key that is not text, as a message names it. */
function shownKey(key: Scalar.Parsed): string {
  return key.value === null ? 'an empty key' : `the key "${String(key.value)}"`
}

/** Whether a path lies under an `x_` extension key, at the top of the header or inside a type block. */
function isUnderExtension(path: readonly string[]): boolean {
  return (
    (path[0] !== undefined && isExtension(path[0])) ||
    (path[0] !== undefined &&
      isDocumentType(path[0]) &&
      path[1] !== undefined &&
      isExtension(path[1]))
  )
}

/**
 * The path of the field that holds an offset of the text: the deepest one
 * that starts at or before it and ends after it. The items of a collection
 * are in the order of the text, so the one that may hold the offset is found
 * by halving: a header with an error on every line has tens of thousands of
 * errors, and looking at every item for each took seconds.
 */
function pathAt(document: Document.Parsed, offset: number): string[] {
  let node: ParsedNode | null | undefined = document.contents
  const path: string[] = []
  for (let depth = 0; depth <= MAX_DEPTH && node !== null && node !== undefined; depth++) {
    const current: ParsedNode = node
    if (isMap(current)) {
      const items = (current as unknown as YAMLMap.Parsed).items as HeaderPair[]
      const at = lastStartingAtOrBefore(items, (candidate) => candidate.key.range[0], offset)
      const pair = at === undefined ? undefined : items[at]
      if (
        pair === undefined ||
        !isScalar(pair.key) ||
        offset >= (pair.value ?? pair.key).range[2]
      ) {
        return path
      }
      path.push(String(pair.key.value))
      node = pair.value
    } else if (isSeq(current)) {
      const entries = filledItems(current)
      const at = lastStartingAtOrBefore(entries, (entry) => entry.item.range[0], offset)
      const entry = at === undefined ? undefined : entries[at]
      if (entry === undefined || offset >= entry.item.range[2]) return path
      path.push(String(entry.index))
      node = entry.item
    } else {
      return path
    }
  }
  return path
}

/** The items of each sequence that hold something. They are found once for a sequence, and go with it. */
const filled = new WeakMap<ParsedNode, { item: ParsedNode; index: number }[]>()

/**
 * The items of a sequence that hold something, each with its index in the
 * sequence. An empty item (`-` with nothing after it) has no place of its own,
 * so it is left out: the items that remain are in the order of the text, and
 * each has a start.
 */
function filledItems(node: ParsedNode): { item: ParsedNode; index: number }[] {
  const found = filled.get(node)
  if (found !== undefined) return found
  const entries: { item: ParsedNode; index: number }[] = []
  const items = (node as unknown as YAMLSeq.Parsed).items as (ParsedNode | null)[]
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item !== null && item !== undefined) entries.push({ item, index })
  }
  filled.set(node, entries)
  return entries
}

/**
 * The index of the last of the items that starts at or before an offset. The
 * items are in the order of the text and each has a start, so the place is
 * found by halving.
 */
function lastStartingAtOrBefore<T>(
  items: readonly T[],
  start: (item: T) => number,
  offset: number,
): number | undefined {
  let low = 0
  let high = items.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (start(items[middle] as T) <= offset) low = middle + 1
    else high = middle
  }
  return low > 0 ? low - 1 : undefined
}
