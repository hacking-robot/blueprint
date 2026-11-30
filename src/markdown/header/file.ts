import { isAlias, isMap, isScalar, isSeq, type ParsedNode, stringify } from 'yaml'
import {
  findHeader,
  type HeaderBlock,
  headerText,
  type LineEnding,
  withHeaderText,
} from './frontmatter'
import type { Position } from './issue'
import { isExtension, serviceFields, stampedFields } from './schema'
import { type HeaderPair, type HeaderSource, MAX_DEPTH, readHeaderSource } from './yaml'

/**
 * What a Markdown file says before any rule is applied to it, and how the
 * fields of its header are changed in the file. The document service reads a
 * file here before it decides what a write does (architecture.md, section 9.2),
 * and it changes the header of a file here when a patch asks for it (FR-D4).
 */

/** A Markdown file as its header reads, with no rule applied. */
export interface SubmittedFile {
  /** The value of `status` as the header writes it; `undefined` when it names no status. */
  readonly status: unknown
  /** Where the `status` field is in the file; `undefined` when the header has none. */
  readonly statusAt: Position | undefined
  /**
   * The file without the lines of the fields the service stamps. Two files
   * have the same bytes here when they differ in nothing their author wrote
   * (FR-V4).
   *
   * `undefined` when the header is one collection in braces, `{ … }`: its
   * fields then stand on the same lines as the fields the service stamps, and
   * there are no lines of theirs to leave out. Two such files differ in
   * nothing their author wrote only when their bytes are the same (found in
   * the review of R1.5: a change on the line of those fields was answered as
   * changing nothing).
   */
  readonly authored: Uint8Array | undefined
  /**
   * The header as the file writes it at its top, with the fields the service
   * owns left out: what its author wrote, before any rule fills in a field
   * the file leaves out. It is what a change of the header is merged into,
   * so that what the file leaves out is derived once, as the file itself
   * derives it, and not from the values an earlier write filled in.
   *
   * `undefined` when the header is not a block of fields, which the module
   * refuses, saying where.
   */
  readonly authoredHeader: Record<string, unknown> | undefined
  /** What follows the header, as it is. */
  readonly body: Uint8Array
}

/** A file whose header was read. */
interface ReadHeader {
  readonly block: HeaderBlock
  /** The text between the two fences, each of its lines with its line ending. */
  readonly text: string
  readonly source: HeaderSource
}

/**
 * Reads the header of a Markdown file as YAML, with no rule applied.
 * `undefined` when the header cannot be read: the file has none, it is not
 * UTF-8, or its YAML is wrong. Such a file is refused by `processMarkdownHeader`,
 * which says where.
 */
function read(bytes: Uint8Array): ReadHeader | undefined {
  const location = findHeader(bytes)
  if ('problem' in location) return undefined
  const block = location.block
  const text = headerText(bytes, block)
  if ('problem' in text) return undefined
  const source = readHeaderSource(text.text, 2)
  return source.issues.length > 0 ? undefined : { block, text: text.text, source }
}

/**
 * What a Markdown file says before any rule is applied, for the document
 * service, which must know two things before it writes a document that exists:
 * whether the file asks for the status `approved`, which only a person may
 * set (FR-U7), and whether it differs from the stored file in anything its
 * author wrote (FR-V4).
 *
 * `undefined` when the header cannot be read. The service then goes on to the
 * module, which refuses the file and says why.
 */
export function readFile(bytes: Uint8Array): SubmittedFile | undefined {
  const file = read(bytes)
  if (file === undefined) return undefined
  const { block, source } = file
  const status = source.pairs.get('status')
  const written = status?.value
  // An alias stands for a value written elsewhere; the data of the header has it resolved.
  const value = isScalar(written) ? written.value : record(source.value)?.status
  return {
    status: value,
    statusAt: status === undefined ? undefined : source.position(status.key.range[0]),
    authored:
      'problem' in source.appending && source.appending.problem === 'flow'
        ? undefined
        : withoutStampedLines(bytes, file),
    authoredHeader: serviceFieldsOutOf(source.value),
    body: bytes.subarray(block.bodyStart),
  }
}

/**
 * A header as plain data, without the fields the service owns. A file that
 * carries their lines (the service writes its own) repeats what the service
 * holds; a change of the header takes the values from the service and not
 * from the file, and the module checks the lines of the file as always. The
 * header a document of another type keeps is the effective one, which holds
 * them too: a change is merged into what its author wrote, as for a file.
 */
export function withoutServiceFields(value: unknown): Record<string, unknown> {
  const authored = serviceFieldsOutOf(value)
  if (authored === undefined) {
    throw new Error('A header the service holds is not a block of fields')
  }
  return authored
}

/** The same for the data of a file as it was read; `undefined` when it is not a block of fields. */
function serviceFieldsOutOf(value: unknown): Record<string, unknown> | undefined {
  const block = record(value)
  if (block === undefined) return undefined
  const authored: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(block)) {
    if (!(serviceFields as readonly string[]).includes(key)) authored[key] = field
  }
  return authored
}

/** A field to change in the text of a header: its new value, or `undefined` to take the field out of the file. */
export type HeaderFieldChanges = ReadonlyMap<string, unknown | undefined>

/** Why the fields of a header cannot be changed in its file. Nothing is written then. */
export type HeaderWriting =
  | { readonly bytes: Uint8Array }
  | {
      readonly problem: /** The header cannot be read as YAML. */
        | 'unreadable'
        /**
         * The header is not a block of plain `key: value` lines, one on each
         * line: a flow collection, or a block with explicit keys. A field
         * cannot be added there or taken out, and only a single value can
         * change, where it stands.
         */
        | 'flow'
        /** A field to change defines a YAML anchor that another field of the header uses. */
        | 'anchor'
    }

/**
 * Changes top-level fields of the header of a Markdown file (FR-D4): a field
 * that is there has its lines replaced, a field that is missing gets lines
 * before the closing fence, and a field set to `undefined` loses its lines.
 * Every other byte of the file is the same as before, so the author's
 * formatting survives wherever the change does not touch.
 *
 * A list or a block that is empty is not written: the field loses its lines,
 * since a header left without it reads the same. Under `x_` an empty value is
 * a value, and it is written.
 */
export function withHeaderFields(bytes: Uint8Array, changes: HeaderFieldChanges): HeaderWriting {
  if (changes.size === 0) return { bytes }
  const file = read(bytes)
  if (file === undefined) return { problem: 'unreadable' }
  const { block, source } = file

  // ---- An anchor defined in a field that changes would leave an alias in another field with nothing to stand for ----
  const anchors = new Set<string>()
  const changed: HeaderPair[] = []
  for (const key of changes.keys()) {
    const pair = source.pairs.get(key)
    if (pair === undefined) continue
    changed.push(pair)
    for (const node of nodesOf([pair.key, pair.value])) {
      if (node.anchor !== undefined) anchors.add(node.anchor)
    }
  }
  if (anchors.size > 0 && usesAlias(source, anchors, changed)) return { problem: 'anchor' }

  // ---- A header that is not a block of plain lines: only a single value can change, where it stands ----
  if ('problem' in source.appending) {
    const edits: { start: number; end: number; value: string }[] = []
    for (const [key, value] of changes) {
      const pair = source.pairs.get(key)
      // A whole line of a flow collection holds other fields too, and an explicit key has its value on the line after it, so nothing can be added or taken out there.
      if (!isScalarValue(value) || !single(pair?.value)) return { problem: 'flow' }
      edits.push({ start: pair.value.range[0], end: pair.value.range[1], value: asYaml(value) })
    }
    let text = file.text
    // From the end of the text, so that an earlier change does not move a later one.
    for (const { start, end, value } of edits.sort((left, right) => right.start - left.start)) {
      text = `${text.slice(0, start)}${value}${text.slice(end)}`
    }
    return { bytes: withHeaderText(bytes, block, text) }
  }

  // ---- A block of lines: the lines of a field are replaced, taken out, or added ----
  const lineEnding = block.lineEnding
  const indent = source.appending.indent
  // The block of the document's type is required: empty, it is written as an empty block and not taken out.
  const typeInFile = source.pairs.get('type')?.value
  const type = changes.has('type')
    ? changes.get('type')
    : isScalar(typeInFile)
      ? typeInFile.value
      : undefined
  /** What stands in place of each line of the header's text: the line itself, or what the change puts there. */
  const lines = linesOf(file.text)
  const afterChange = [...lines]
  const added: string[] = []
  for (const [key, value] of changes) {
    const pair = source.pairs.get(key)
    const out = takenOut(key, value, type)
    if (pair === undefined) {
      if (out) continue
      added.push(render(key, withoutDefaults(key, value), indent, lineEnding))
      continue
    }
    const { from, to } = lineSpan(source, pair)
    // The lines of the field become one line to change, and lines that go.
    afterChange[from] = out ? '' : render(key, withoutDefaults(key, value), indent, lineEnding)
    for (let line = from + 1; line <= to; line++) afterChange[line] = ''
  }
  return { bytes: withHeaderText(bytes, block, `${afterChange.join('')}${added.join('')}`) }
}

/**
 * Whether a field set to `value` leaves the file: it is taken out, or once
 * its empty lists and blocks are left out, as they are when a header does not
 * name them, nothing is left. The block of the document's type stays, since a
 * header must have it, and so does every value under `x_`.
 */
function takenOut(key: string, value: unknown, type: unknown): boolean {
  if (value === undefined) return true
  // Under `x_` an empty value is a value, and the block of the document's type must be there.
  if (isExtension(key) || key === type) return false
  return isEmpty(withoutDefaults(key, value))
}

/**
 * A value without the defaults of a header. A list or a block that is empty is
 * what a header reads when a field is left out of it, so none is written. Under
 * `x_` an empty value is a value, and it stays.
 */
function withoutDefaults(key: string, value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      record(item) === undefined ? item : withoutDefaultsIn(item as Record<string, unknown>),
    )
  }
  const block = record(value)
  return block === undefined || isExtension(key) ? value : withoutDefaultsIn(block)
}

/** A block without its empty lists and blocks, at every level outside `x_`. */
function withoutDefaultsIn(block: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(block)) {
    const compacted = withoutDefaults(key, value)
    if (!isEmpty(compacted)) kept[key] = compacted
  }
  return kept
}

/** Whether a value is a list or a block with nothing in it. */
function isEmpty(value: unknown): boolean {
  const block = record(value)
  return Array.isArray(value)
    ? value.length === 0
    : block !== undefined && Object.keys(block).length === 0
}

/** The first and the last line of a field in the text of its header, by their indexes: from its key to the last of its value. */
function lineSpan(source: HeaderSource, pair: HeaderPair): { from: number; to: number } {
  // The text of the header starts on the second line of the file.
  const line = (offset: number) => source.position(offset).line - 2
  const last =
    pair.value === null
      ? pair.key.range[1] - 1
      : Math.max(pair.key.range[1], pair.value.range[1] - 1)
  return { from: line(pair.key.range[0]), to: line(last) }
}

/** The file without the lines of the fields the service stamps. */
function withoutStampedLines(bytes: Uint8Array, file: ReadHeader): Uint8Array {
  const dropped = new Set<number>()
  for (const field of stampedFields) {
    const pair = file.source.pairs.get(field)
    if (pair === undefined) continue
    const { from, to } = lineSpan(file.source, pair)
    for (let line = from; line <= to; line++) dropped.add(line)
  }
  if (dropped.size === 0) return bytes
  const kept = linesOf(file.text).filter((_, index) => !dropped.has(index))
  return withHeaderText(bytes, file.block, kept.join(''))
}

/** The lines of a text, each with its line ending. */
function linesOf(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** A field and its value as lines of YAML, indented like the other fields of the header and ending as they do. */
function render(key: string, value: unknown, indent: number, lineEnding: LineEnding): string {
  const written = asYaml({ [key]: value }).split('\n')
  return `${written.map((line) => `${' '.repeat(indent)}${line}`).join(lineEnding)}${lineEnding}`
}

/** A value as YAML writes it, without the line ending the writer puts after it. */
function asYaml(value: unknown): string {
  return stringify(value).replace(/\n$/, '')
}

/** A value that is one scalar, as JSON has them: text, a number, a boolean or null. */
function isScalarValue(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

/** A value written as one plain or quoted scalar, with no tag and no anchor. */
function single(node: unknown): node is ParsedNode {
  return isScalar(node) && node.tag === undefined && node.anchor === undefined
}

/**
 * The nodes of a header, a key before its value, without following an alias
 * and no deeper than a header may nest. Walked without recursion.
 */
function nodesOf(roots: readonly (ParsedNode | null | undefined)[]): ParsedNode[] {
  const found: ParsedNode[] = []
  const pending: { node: ParsedNode | null | undefined; depth: number }[] = roots.map((node) => ({
    node,
    depth: 0,
  }))
  for (let index = 0; index < pending.length; index++) {
    const { node, depth } = pending[index] as {
      node: ParsedNode | null | undefined
      depth: number
    }
    if (node === null || node === undefined) continue
    found.push(node)
    if (depth >= MAX_DEPTH) continue
    const children: (ParsedNode | null | undefined)[] = []
    if (isMap(node)) {
      for (const pair of (node as unknown as { items: HeaderPair[] }).items)
        children.push(pair.key, pair.value)
    } else if (isSeq(node)) {
      children.push(...(node as unknown as { items: (ParsedNode | null)[] }).items)
    }
    for (const child of children) pending.push({ node: child, depth: depth + 1 })
  }
  return found
}

/** Whether an alias of the header, outside the fields that change, stands for one of these anchors. */
function usesAlias(
  source: HeaderSource,
  anchors: ReadonlySet<string>,
  changed: readonly HeaderPair[],
): boolean {
  const roots: (ParsedNode | null)[] = []
  for (const pair of source.pairs.values()) {
    if (changed.includes(pair)) continue
    roots.push(pair.key, pair.value)
  }
  return nodesOf(roots).some((node) => isAlias(node) && anchors.has(node.source))
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
