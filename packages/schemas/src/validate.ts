import { z } from 'zod'
import {
  findHeader,
  type HeaderBlock,
  type HeaderProblem,
  headerText,
  MAX_HEADER_BYTES,
} from './frontmatter'
import { HEADER_PATH, type HeaderIssue, limitIssues, type Position } from './issue'
import {
  type Classification,
  headerWithoutTypeSchema,
  isDocumentType,
  isExtension,
  KEY_NOT_KEPT,
  type ServiceFields,
  type Status,
  type SubmittedHeader,
  serviceFields,
  stampedFields,
  submittedHeaderSchemas,
} from './schema'
import {
  type Appending,
  type HeaderPair,
  type HeaderSource,
  isWritableField,
  MAX_DEPTH,
  readHeaderSource,
} from './yaml'

/**
 * Pure, synchronous header validation shared by the portal and the API (P1;
 * architecture.md, D-05; ui.md, section 13.3).
 *
 * Every header rule that does not need the database lives here once:
 * frontmatter delimiters, YAML 1.2 parsing with line/column positions,
 * `__proto__` rejection, context defaults, Zod field and type-block schemas,
 * extension value checks, storable text checks, `superseded_by`, service-field
 * consistency, approval rules, and writable/appendable layout rules for
 * Markdown files. The API calls these functions and layers only database
 * reference checks and file stamping on top.
 */

/** What the service holds about the document this write changes. */
export interface StoredHeader {
  readonly id: string
  /** The day the document was created, `YYYY-MM-DD`. */
  readonly created: string
  /** The time of the last write, `YYYY-MM-DDThh:mm:ssZ`. */
  readonly updated: string
  readonly revision: number
  /**
   * The status of the document as it is stored. A write that sends `approved`
   * keeps it when the document is approved, and sets it anew otherwise, which
   * only a person may do (prd.md, section 7.5).
   */
  readonly status: Status
  /** The account that most recently approved the document, and when. Both absent while the document was never approved. */
  readonly approvedBy?: string
  readonly approvedAt?: string
  /**
   * The authors the document has when its header names none: those the
   * service filled in at an earlier write. A write by an account or a client
   * that is not among them adds it (prd.md, section 7.3). Left out for a
   * document whose header names its authors, which every write keeps as
   * written.
   */
  readonly authors?: readonly string[]
  /** Former paths of the document. */
  readonly aliases: readonly string[]
}

/** An approval made in this write. The service records it and stamps it into the file (FR-H4, FR-U7). */
export interface Approval {
  readonly by: string
  readonly at: Date
}

/** What the validator needs to know about the write context. Every field is optional for standalone validation. */
export interface HeaderValidationContext {
  /** The name of the account or client that writes. Fills `authors` when the header leaves it absent or empty. */
  readonly actor?: string
  /**
   * The path of the document, `<segment>/<slug>/…/file.ext`. When given, the
   * collection defaults to its leading address and any conflicting `collection`
   * in the header is refused.
   */
  readonly path?: string
  /** The document as it is stored. Absent when the document is being created. */
  readonly stored?: StoredHeader
  /** An approval made by a person in this write (FR-U7). Without it, an approval the document already has stays. */
  readonly approval?: Approval
  /** The default classification of the document's collection, when the collection sets one. */
  readonly collectionClassification?: Classification
  /** Optional fallback summary when the header leaves `summary` out (e.g. derived from the Markdown body). */
  readonly defaultSummary?: string | (() => string | undefined)
}

/** Options for validating a Markdown document's header. */
export interface MarkdownValidationOptions extends HeaderValidationContext {
  /** Optional callback to derive a fallback summary from the body bytes when the header leaves `summary` out. */
  readonly defaultSummaryFromBody?: (body: Uint8Array) => string | undefined
}

export type ApprovalFields = Pick<ServiceFields, 'approved_by' | 'approved_at'>

export type HeaderValidationResult =
  | {
      readonly ok: true
      /** The submitted header with schema and context defaults applied. */
      readonly header: SubmittedHeader
      /** The approval that applies to this write, if any. */
      readonly approval: ApprovalFields | undefined
    }
  | { readonly ok: false; readonly issues: HeaderIssue[] }

export type MarkdownValidationResult =
  | {
      readonly ok: true
      readonly header: SubmittedHeader
      readonly approval: ApprovalFields | undefined
      readonly block: HeaderBlock
      readonly text: string
      readonly source: HeaderSource
    }
  | { readonly ok: false; readonly issues: HeaderIssue[] }

/**
 * Validates a plain header object (from the portal form, a JSON request, or
 * parsed YAML) with the exact synchronous rules the API enforces.
 */
export function validateHeaderObject(
  value: unknown,
  context: HeaderValidationContext = {},
): HeaderValidationResult {
  return validatePrepared(value, { context, locate: () => undefined })
}

/**
 * Validates the frontmatter header of a Markdown file (string or UTF-8 bytes)
 * with the exact synchronous rules the API enforces, returning line and column
 * positions for every issue.
 */
export function validateMarkdownHeader(
  input: string | Uint8Array,
  options: MarkdownValidationOptions = {},
): MarkdownValidationResult {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const location = findHeader(bytes)
  if ('problem' in location) return { ok: false, issues: [unreadableHeader(location.problem)] }

  const block = location.block
  const text = headerText(bytes, block)
  if ('problem' in text) {
    // The text of the header starts on the second line of the file.
    return {
      ok: false,
      issues: [
        {
          path: HEADER_PATH,
          message:
            text.problem === 'not-utf8'
              ? 'is not UTF-8 from this line on. Save the file as UTF-8'
              : 'has a line that ends with a lone carriage return. Line endings must be LF or CRLF',
          line: text.line + 1,
          column: 1,
        },
      ],
    }
  }
  if (typeof input === 'string') {
    // TextEncoder silently replaces lone UTF-16 surrogates with U+FFFD, so check the raw header lines directly.
    const surrogate = loneSurrogateInHeader(input, text.text)
    if (surrogate !== undefined) {
      return {
        ok: false,
        issues: [
          {
            path: HEADER_PATH,
            message:
              'is not text the service can keep as it was sent: a character is half of a pair',
            ...surrogate,
          },
        ],
      }
    }
  }

  const source = readHeaderSource(text.text, 2)
  const { defaultSummaryFromBody, ...rest } = options
  const context: HeaderValidationContext =
    defaultSummaryFromBody === undefined
      ? rest
      : {
          ...rest,
          defaultSummary: () => defaultSummaryFromBody(bytes.subarray(block.bodyStart)),
        }
  const result = validatePrepared(source.value, {
    context,
    sourceIssues: source.issues,
    locate: (path) => source.locate(path),
    lineOf: (offset) => source.position(offset).line,
    pairs: source.pairs,
    appending: source.appending,
  })
  if (!result.ok) return result

  return {
    ok: true,
    header: result.header,
    approval: result.approval,
    block,
    text: text.text,
    source,
  }
}

/** Orders issues by file position (line, then column). */
export function inFileOrder(issues: readonly HeaderIssue[]): HeaderIssue[] {
  return [...issues].sort(
    (left, right) =>
      (left.line ?? 0) - (right.line ?? 0) || (left.column ?? 0) - (right.column ?? 0),
  )
}

/** The path of a field as an issue names it: `prd.applications.1`; `header` for the header itself. */
export function pathText(path: readonly PropertyKey[]): string {
  return path.length === 0 ? HEADER_PATH : path.map(String).join('.')
}

/** A moment as the header writes it: `YYYY-MM-DDThh:mm:ssZ`, in UTC. */
export function headerMoment(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`
}

/** Whether two values are the same JSON, whatever the order of their keys. */
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return false
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => sameJson(item, right[index]))
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
  )
}

/** What validation needs to know about where the header came from. */
interface Origin {
  readonly context: HeaderValidationContext
  /** Where a field is in the file. Answers `undefined` for a header that is not in a file. */
  readonly locate: (path: readonly PropertyKey[]) => Position | undefined
  /** What is wrong with the YAML of the header, for a header that came from a file. */
  readonly sourceIssues?: readonly HeaderIssue[]
  /** The fields at the top of the header, for a header that came from a file. */
  readonly pairs?: ReadonlyMap<string, HeaderPair>
  /** Where a field may be added at the top of the header, for a header that came from a file. */
  readonly appending?: Appending
  /** The line of an offset in the text of the header, for a header that came from a file. */
  readonly lineOf?: (offset: number) => number
}

type Refuse = (path: readonly PropertyKey[], message: string, at?: Position) => void

function validatePrepared(value: unknown, origin: Origin): HeaderValidationResult {
  const result = validateCore(value, origin)
  // The issues of a file are listed from its first line to its last, and no more of them than an answer can hold.
  return result.ok ? result : { ok: false, issues: limitIssues(inFileOrder(result.issues)) }
}

function validateCore(value: unknown, origin: Origin): HeaderValidationResult {
  const { context, locate } = origin
  const issues: HeaderIssue[] = []
  const refuse: Refuse = (path, message, at) => {
    const position = at ?? locate(path)
    issues.push({ path: pathText(path), message, ...(position ?? {}) })
  }

  if (origin.sourceIssues !== undefined && origin.sourceIssues.length > 0) {
    // The YAML itself is wrong, so there is nothing to validate field by field.
    return { ok: false, issues: [...origin.sourceIssues] }
  }
  if (value === null || value === undefined) {
    refuse([], 'is empty. A header needs at least title, type, collection and owners')
    return { ok: false, issues }
  }
  if (!isRecord(value)) {
    refuse([], 'is not a block of `key: value` lines')
    return { ok: false, issues }
  }
  refuseProtoKeys(value, refuse)

  // ---- What comes from elsewhere when the author left a field out ----
  const type = value.type
  const prepared: Record<string, unknown> = { ...value }
  const collectionOfPath = context.path === undefined ? undefined : collectionInPath(context.path)
  if (prepared.collection === undefined) {
    if (collectionOfPath !== undefined) prepared.collection = collectionOfPath
  } else if (collectionOfPath !== undefined && prepared.collection !== collectionOfPath) {
    refuse(
      ['collection'],
      `names ${String(prepared.collection)}, but the path of the document places it in ${collectionOfPath}`,
    )
  }
  if (prepared.classification === undefined) {
    prepared.classification = context.collectionClassification ?? 'internal'
  }
  if (
    context.actor !== undefined &&
    (prepared.authors === undefined || isEmptyList(prepared.authors))
  ) {
    prepared.authors = authorsOf(context.actor, context.stored)
  }
  if (prepared.summary === undefined && context.defaultSummary !== undefined) {
    const summary =
      typeof context.defaultSummary === 'function'
        ? context.defaultSummary()
        : context.defaultSummary
    if (summary !== undefined) prepared.summary = summary
  }

  // ---- The service fields in a file must be where the service can write them (D-05, rule 3) ----
  if (origin.pairs !== undefined && origin.lineOf !== undefined) {
    for (const field of stampedFields) {
      const pair = origin.pairs.get(field)
      if (pair !== undefined && !isWritableField(pair, origin.lineOf)) {
        refuse(
          [field],
          `cannot be written by the service. Keep it as one line in the form \`${field}: value\`: not a list, a block, an anchor, an alias, a tag, or a value over several lines`,
        )
      }
    }
  }

  // ---- The schema ----
  const schema = isDocumentType(type) ? submittedHeaderSchemas[type] : headerWithoutTypeSchema
  const parsed = schema.safeParse(prepared)
  if (!parsed.success) {
    issues.push(...describeIssues(parsed.error, locate, prepared))
    return { ok: false, issues }
  }
  const submitted = parsed.data as unknown as SubmittedHeader

  // ---- The rules that span fields ----
  checkExtensions(submitted, refuse)
  checkTexts(submitted, refuse)
  if (submitted.status === 'superseded' && submitted.superseded_by === undefined) {
    refuse(
      ['superseded_by'],
      'is required while the status is superseded: it names the document that replaces this one',
      locate(['status']),
    )
  }
  checkServiceFields(submitted, context.stored, refuse)
  const approval = approvalOf(context, submitted.status)
  if (submitted.status === 'approved' && approval === undefined) {
    refuse(
      ['status'],
      'is approved, but nobody is recorded as having approved the document. Only a person can approve, in the portal',
    )
  } else if (
    submitted.status === 'approved' &&
    context.approval === undefined &&
    context.stored?.status !== 'approved'
  ) {
    // The approval the document kept from before does not cover a change back to approved: that change is a person's, each time.
    refuse(
      ['status'],
      `is set to approved, which only a person can do, and nobody approved the document in this write. It was approved by ${String(context.stored?.approvedBy)} at ${String(context.stored?.approvedAt)}, before it left that status, and that approval does not cover this write`,
    )
  }
  // ---- A header that cannot take a new line must already hold every field this write stamps (D-05, rule 1) ----
  const pairs = origin.pairs
  const appending = origin.appending
  if (pairs !== undefined && appending !== undefined && 'problem' in appending) {
    const needsLine = stampedFields.some(
      (field) =>
        !pairs.has(field) &&
        ((field !== 'approved_by' && field !== 'approved_at') || approval !== undefined),
    )
    if (needsLine) {
      refuse(
        [],
        appending.problem === 'flow'
          ? 'is written as one flow collection, { … }, and the service cannot add its own fields to it. Write each field as a line of its own: key: value'
          : 'does not write each field as a plain `key: value` line, and the service cannot add its own fields after them. Write each field as a line of its own: key: value',
      )
    }
  }
  if (issues.length > 0) return { ok: false, issues }

  return { ok: true, header: submitted, approval }
}

function unreadableHeader(problem: HeaderProblem): HeaderIssue {
  const message =
    problem === 'unclosed'
      ? 'is not closed: no line after the first holds only ---'
      : problem === 'too-large'
        ? `is larger than the ${MAX_HEADER_BYTES / 1024} KiB a header may take`
        : problem === 'lone-cr'
          ? 'starts with a line that ends with a lone carriage return. Line endings must be LF or CRLF'
          : 'is missing. A Markdown document starts with a line --- and closes its header with a line ---'
  return { path: HEADER_PATH, message, line: 1, column: 1 }
}

/**
 * The authors of a document whose header names none, or names an empty list
 * (prd.md, section 7.3: the service appends the acting principal when absent).
 * They are the accounts that wrote the document: the acting one, and, for a
 * document that exists, those it has already.
 */
function authorsOf(actor: string, stored: StoredHeader | undefined): string[] {
  const authors = stored === undefined ? [] : [...(stored.authors ?? [])]
  return authors.includes(actor) ? authors : [...authors, actor]
}

function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0
}

/** The collection a path places a document in: its first two segments, when they are the address of a collection. */
function collectionInPath(path: string): string | undefined {
  return /^((?:initiatives|applications|infrastructure)\/[a-z0-9][a-z0-9-]{0,62})\//.exec(path)?.[1]
}

// ---- Issues of the schema ----

/** Turns the issues of Zod into issues that name the field and its place in the file. `sent` is the object that was validated. */
function describeIssues(
  error: z.ZodError,
  locate: Origin['locate'],
  sent: Record<string, unknown>,
): HeaderIssue[] {
  const issues: HeaderIssue[] = []
  // An issue has the place of its field; a header that is not in a file has none.
  const issueAt = (path: readonly PropertyKey[], message: string): HeaderIssue => ({
    path: pathText(path),
    message,
    ...(locate(path) ?? {}),
  })
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      // One issue per key, each at the key's own place.
      for (const key of issue.keys) {
        issues.push(issueAt([...issue.path, key], unknownKeyMessage(key, issue.path, sent.type)))
      }
      continue
    }
    issues.push(issueAt(issue.path, describe(issue, valueAt(sent, issue.path))))
  }
  return issues
}

/** What an object holds at a path; `undefined` when the path is not there. */
function valueAt(object: unknown, path: readonly PropertyKey[]): unknown {
  let value = object
  for (const segment of path) {
    if (value === null || typeof value !== 'object') return undefined
    value = (value as Record<PropertyKey, unknown>)[segment]
  }
  return value
}

/** Where an unknown key is, and what it might have been meant to be. */
function unknownKeyMessage(key: string, objectPath: readonly PropertyKey[], type: unknown): string {
  if (objectPath.length === 0 && isDocumentType(key)) {
    return `is the block of a document of type ${key}, and a header has only the block of its own type`
  }
  const place =
    objectPath.length === 0
      ? 'the header'
      : objectPath[0] === 'links'
        ? 'a link'
        : `the ${String(objectPath[0])} block`
  const near = nearest(fieldsAt(type, objectPath) ?? [], key)
  return `is not a field of ${place}.${near === undefined ? '' : ` Did you mean "${near}"?`} A key that starts with x_ is kept as it is`
}

/** The fields an object of the header accepts, for suggesting one to a key that matches none. `path` holds a field, or the index of an item, at each step, as Zod writes it. */
function fieldsAt(type: unknown, path: readonly PropertyKey[]): string[] | undefined {
  let schema: z.core.$ZodType | undefined = isDocumentType(type)
    ? submittedHeaderSchemas[type]
    : headerWithoutTypeSchema
  for (const segment of path) {
    schema = unwrap(schema)
    if (schema === undefined) return undefined
    if (typeof segment === 'number') {
      if (!(schema instanceof z.ZodArray)) return undefined
      schema = schema.element
    } else if (typeof segment === 'string') {
      if (!(schema instanceof z.ZodObject)) return undefined
      schema = (schema.shape as Record<string, z.core.$ZodType>)[segment]
    }
  }
  schema = unwrap(schema)
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : undefined
}

function unwrap(schema: z.core.$ZodType | undefined): z.core.$ZodType | undefined {
  while (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodNullable
  ) {
    schema = schema.unwrap()
  }
  return schema
}

/**
 * The field closest to a key that is none of them, when one is close enough
 * to be a slip; `undefined` when none is.
 */
function nearest(fields: readonly string[], key: string): string | undefined {
  let best: string | undefined
  // Two changes for a short key, and one more for every three letters beyond: "priorities" is three changes from "priority". Never as many as the key has letters: anything is within two changes of a key of one letter, which would get a suggestion it does not deserve.
  let bestDistance = Math.min(Math.max(2, Math.floor(key.length / 3)), key.length - 1)
  for (const field of fields) {
    // A field of another length needs at least as many changes as the two differ in length, so its distance is not counted when that alone is too far: until the second review of P1 it was, in the time of the key's own length times each field's.
    const distance = field.startsWith(key)
      ? 1
      : Math.abs(field.length - key.length) > bestDistance
        ? bestDistance + 1
        : editDistance(field, key)
    if (distance > 0 && distance <= bestDistance) {
      best = field
      bestDistance = distance
    }
  }
  return best
}

/** How many single-character changes turn one word into another. */
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i++) {
    const current = [i]
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[right.length] ?? 0
}

/**
 * The message of a schema issue, in the words of the header: `status must be
 * one of: draft, …`. `sent` is what was given for the field: Zod does not put
 * it on the issue itself.
 */
function describe(issue: z.core.$ZodIssue, sent: unknown): string {
  if (sent === undefined) return 'is required'
  if (issue.code === 'invalid_value' && issue.values !== undefined) {
    // An enum lists what is allowed, unless the field gave its own message.
    return /^Invalid (option|input)/.test(issue.message)
      ? `must be one of: ${issue.values.map((allowed) => String(allowed)).join(', ')}`
      : issue.message
  }
  if (issue.code !== 'invalid_type') return issue.message
  if (sent === null) return 'is empty. Leave the line out, or give it a value'
  const expected = issue.expected
  const what = `is ${shown(sent)}`
  if (expected === 'string') {
    return typeof sent === 'number' || typeof sent === 'boolean'
      ? `${what}, and this field is text. Quote it to keep it as text, as "${sent}"`
      : `${what}, and this field is text`
  }
  if (expected === 'array')
    return `${what}, and this field is a list: [a, b], or lines that start with a dash`
  if (expected === 'object' || expected === 'record')
    return `${what}, and this field is a block of \`key: value\` lines`
  if (expected === 'number' || expected === 'integer' || expected === 'int')
    return `${what}, and this field is a whole number`
  return `${what}, and this field must be a ${String(expected)}`
}

/** A value as a message shows it. */
function shown(input: unknown): string {
  if (typeof input === 'string') return `the text "${input}"`
  if (typeof input === 'number') return `the number ${input}`
  if (typeof input === 'boolean') return input ? 'true' : 'false'
  if (Array.isArray(input)) return 'a list'
  return 'a block'
}

// ---- Rules that span fields ----

/**
 * A key called `__proto__`, wherever a header has a block of fields: at its
 * top, in a block of its type, in a link and under `labels`. Zod leaves such
 * a key out of an object without a word (`KEY_NOT_KEPT`), so the header would
 * be accepted and the key dropped. Here the header is still as it was sent,
 * so the key is refused in the same round as everything else. A value under
 * `x_` at the top or in the document's type block is left to `checkExtensions`,
 * which reports the key there.
 *
 * Walked without recursion and with each object taken once, so that a header
 * cannot make it throw, however deep or however it refers to itself. Each
 * place remembers its parent and not its path: a path is written out only
 * where an issue names it. Until the second review of P1 every level copied
 * the path above it, and a header nested 100,000 levels under a field the
 * schema knows took 51 s, in the one thread of the service.
 */
function refuseProtoKeys(value: Record<string, unknown>, refuse: Refuse): void {
  const blockType = isDocumentType(value.type) ? value.type : undefined
  interface Place {
    readonly value: unknown
    /** The place that holds this one; absent for the header itself. */
    readonly parent: Place | undefined
    /** The key of this one under its parent; absent for the header itself. */
    readonly key: string | undefined
    /** How far below the header: 0 for the header itself. */
    readonly depth: number
  }
  /** The path of a place, from the header. */
  const pathOf = (place: Place): string[] => {
    const path: string[] = []
    for (let at = place; at.parent !== undefined; at = at.parent) {
      if (at.key !== undefined) path.push(at.key)
    }
    return path.reverse()
  }
  // Walked in order from the first key, so that the issues come in the order of the header.
  const pending: Place[] = [{ value, parent: undefined, key: undefined, depth: 0 }]
  const seen = new Set<object>()
  for (let index = 0; index < pending.length; index++) {
    const place = pending[index] as Place
    if (!isRecord(place.value) && !Array.isArray(place.value)) continue
    const object = place.value as object
    if (seen.has(object)) continue
    seen.add(object)
    if (Object.hasOwn(object, '__proto__')) {
      refuse([...pathOf(place), '__proto__'], KEY_NOT_KEPT)
    }
    for (const [key, child] of Object.entries(object)) {
      if (place.depth === 0 && isExtension(key)) continue
      if (place.depth === 1 && place.key === blockType && isExtension(key)) continue
      pending.push({ value: child, parent: place, key, depth: place.depth + 1 })
    }
  }
}

/**
 * The values under `x_` keys (at the top of the header and inside its type
 * block) pass through unchecked, but they must be values the service can store
 * and give back as JSON. A number that is not finite, a whole number too large
 * to be kept exactly, a non-JSON JavaScript value, a circular reference, a key
 * called `__proto__` and nesting beyond the limit are refused.
 *
 * Walked with iterative DFS, ancestor tracking for cycles, and memoized subtree
 * heights so shared DAG references never cause exponential traversal.
 */
function checkExtensions(header: SubmittedHeader, refuse: Refuse): void {
  const roots: { value: unknown; path: string[] }[] = []
  const blockType = header.type
  for (const [key, value] of Object.entries(header)) {
    if (isExtension(key)) {
      roots.push({ value, path: [key] })
    } else if (key === blockType && isRecord(value)) {
      for (const [subKey, subValue] of Object.entries(value)) {
        if (isExtension(subKey)) roots.push({ value: subValue, path: [key, subKey] })
      }
    }
  }

  interface Frame {
    readonly object: object
    readonly path: string[]
    readonly entries: readonly [string, unknown][]
    nextIndex: number
    maxChildHeight: number
  }

  const ancestors = new Set<object>()
  const heights = new Map<object, number>()

  for (const root of roots) {
    const stack: Frame[] = []

    const inspect = (value: unknown, path: string[]): number => {
      if (value === null || typeof value === 'boolean' || typeof value === 'string') return 0
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          refuse(path, 'is not a number the service can store: it is infinite or not a number')
        } else if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
          // It would come back changed: 9223372036854775807 as 9223372036854776000.
          refuse(
            path,
            'is a whole number too large to be kept exactly. Write it in quotes, as text',
          )
        }
        return 0
      }
      if (typeof value !== 'object') {
        refuse(path, 'is not a value the service can store as JSON')
        return 0
      }
      const isArray = Array.isArray(value)
      if (!isArray && !isPlainObject(value)) {
        refuse(path, 'is not a value the service can store as JSON')
        return 0
      }
      if (ancestors.has(value)) {
        refuse(path, 'contains a circular reference, which cannot be stored as JSON')
        return 0
      }
      if (path.length > MAX_DEPTH) {
        refuse(
          path,
          `is nested deeper than ${MAX_DEPTH} levels, which is more than a header may hold`,
        )
        return 0
      }
      const cached = heights.get(value)
      if (cached !== undefined) {
        if (path.length + cached > MAX_DEPTH) {
          refuse(
            path,
            `is nested deeper than ${MAX_DEPTH} levels, which is more than a header may hold`,
          )
        }
        return cached
      }
      let entries: [string, unknown][]
      if (isArray) {
        entries = Array.from({ length: value.length }, (_, index) => [String(index), value[index]])
      } else {
        if (Object.hasOwn(value, '__proto__')) {
          refuse(path, 'has the key "__proto__", which is not allowed')
        }
        entries = Object.entries(value).filter(([key]) => key !== '__proto__')
      }
      ancestors.add(value)
      stack.push({ object: value, path, entries, nextIndex: 0, maxChildHeight: 0 })
      return -1
    }

    inspect(root.value, root.path)
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as Frame
      if (frame.nextIndex < frame.entries.length) {
        const [key, child] = frame.entries[frame.nextIndex] as [string, unknown]
        frame.nextIndex += 1
        const childHeight = inspect(child, [...frame.path, key])
        if (childHeight >= 0 && child !== null && typeof child === 'object') {
          frame.maxChildHeight = Math.max(frame.maxChildHeight, 1 + childHeight)
        }
        continue
      }
      stack.pop()
      ancestors.delete(frame.object)
      heights.set(frame.object, frame.maxChildHeight)
      const parent = stack[stack.length - 1]
      if (parent !== undefined) {
        parent.maxChildHeight = Math.max(parent.maxChildHeight, 1 + frame.maxChildHeight)
      }
    }
  }
}

const LONE_SURROGATE = /[\uD800-\uDFFF]/u

/**
 * Finds the first lone UTF-16 surrogate in the header lines of a Markdown
 * string. `decodedHeaderText` has one `\n` per header line, starting at line 2
 * of the file; `TextEncoder` only turns lone surrogates into U+FFFD and never
 * alters line boundaries, so counting newlines matches the header lines 1:1.
 */
function loneSurrogateInHeader(input: string, decodedHeaderText: string): Position | undefined {
  let lineCount = 0
  for (let index = 0; index < decodedHeaderText.length; index++) {
    if (decodedHeaderText.charCodeAt(index) === 0x0a) lineCount += 1
  }
  let start = input.indexOf('\n')
  if (start === -1) return undefined
  start += 1
  for (let line = 2; line < 2 + lineCount && start <= input.length; line++) {
    const end = input.indexOf('\n', start)
    const content = input.slice(start, end === -1 ? input.length : end)
    const match = LONE_SURROGATE.exec(content)
    if (match !== null) return { line, column: match.index + 1 }
    if (end === -1) break
    start = end + 1
  }
  return undefined
}

/**
 * A text the service cannot store and give back as it was, wherever a header
 * holds one: in a field, in the title of a link, in a reference, under `x_`,
 * and as a key. PostgreSQL refuses a null character in a column and in JSON,
 * which made the write fail (found in the review of R1.4), and half of a
 * surrogate pair is not a character: it would come back changed. A whole pair,
 * such as an emoji, is text like any other.
 *
 * Walked without recursion and no deeper than a value may be nested, like
 * `__proto__`, with each object taken once.
 */
function checkTexts(header: SubmittedHeader, refuse: Refuse): void {
  interface Place {
    value: unknown
    path: PropertyKey[]
  }
  const pending: Place[] = [{ value: header, path: [] }]
  const seen = new Set<object>()
  for (let index = 0; index < pending.length; index++) {
    const { value, path } = pending[index] as Place
    // Deeper than this is refused as too deeply nested; a text there is not looked at.
    if (path.length > MAX_DEPTH) continue
    if (typeof value === 'string') {
      if (value.includes('\u0000')) {
        refuse(path, 'has a null character, which cannot be stored')
      } else if (LONE_SURROGATE.test(value)) {
        refuse(
          path,
          'is not text the service can keep as it was sent: a character is half of a pair',
        )
      }
    } else if (Array.isArray(value)) {
      if (seen.has(value)) continue
      seen.add(value)
      value.forEach((item, itemIndex) => {
        pending.push({ value: item, path: [...path, itemIndex] })
      })
    } else if (isRecord(value)) {
      if (seen.has(value)) continue
      seen.add(value)
      for (const [key, child] of Object.entries(value)) {
        if (key.includes('\u0000') || LONE_SURROGATE.test(key)) {
          refuse(
            path,
            'has a key with a null character or half of a surrogate pair, which cannot be stored',
          )
        }
        pending.push({ value: child, path: [...path, key] })
      }
    }
  }
}

/**
 * A value for a field the service owns must be the value the service holds
 * (FR-H4). A document that is created may choose its id and nothing else.
 */
function checkServiceFields(
  submitted: SubmittedHeader,
  stored: StoredHeader | undefined,
  refuse: Refuse,
): void {
  for (const field of serviceFields) {
    const sent = submitted[field]
    if (sent === undefined) continue
    if (stored === undefined) {
      if (field === 'id') continue
      refuse([field], 'is set by the service. Leave it out of the header of a new document')
      continue
    }
    const held = heldValue(stored, field)
    if (held === undefined) {
      refuse(
        [field],
        `is set by the service when a person approves the document, and this document was never approved. Remove the line`,
      )
      continue
    }
    if (!sameValue(field, sent, held)) {
      refuse(
        [field],
        `does not match the document: the service holds ${shownValue(held)}. Leave the line out, or keep that value`,
      )
    }
  }
}

/** What the service holds for a field it owns. */
function heldValue(
  stored: StoredHeader,
  field: (typeof serviceFields)[number],
): string | number | readonly string[] | undefined {
  switch (field) {
    case 'id':
      return stored.id
    case 'created':
      return stored.created
    case 'updated':
      return stored.updated
    case 'revision':
      return stored.revision
    case 'approved_by':
      return stored.approvedAt === undefined ? undefined : stored.approvedBy
    case 'approved_at':
      return stored.approvedBy === undefined ? undefined : stored.approvedAt
    case 'aliases':
      return stored.aliases
  }
}

function sameValue(field: (typeof serviceFields)[number], sent: unknown, held: unknown): boolean {
  if (field === 'updated' || field === 'approved_at') {
    return (
      typeof sent === 'string' && typeof held === 'string' && Date.parse(sent) === Date.parse(held)
    )
  }
  if (field === 'aliases') {
    const mine = new Set(Array.isArray(sent) ? sent.map(String) : [])
    const theirs = Array.isArray(held) ? held.map(String) : []
    return mine.size === theirs.length && theirs.every((alias) => mine.has(alias))
  }
  return String(sent) === String(held)
}

function shownValue(held: string | number | readonly string[]): string {
  return typeof held === 'object' ? `[${held.join(', ')}]` : String(held)
}

/**
 * The approval the document has after this write: one made now, or the one it
 * already had. An approval given for a write whose header does not say
 * `approved` is left out: one never sticks to a document that is not approved.
 */
function approvalOf(context: HeaderValidationContext, status: Status): ApprovalFields | undefined {
  const made = context.approval
  if (made !== undefined && status === 'approved') {
    return { approved_by: made.by, approved_at: headerMoment(made.at) }
  }
  const stored = context.stored
  if (stored?.approvedBy !== undefined && stored.approvedAt !== undefined) {
    return { approved_by: stored.approvedBy, approved_at: stored.approvedAt }
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether `value` is a plain JSON-compatible object (`{}` or `Object.create(null)`), not a Date, Map, Set, RegExp, or class instance. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return (
    prototype === null ||
    prototype === Object.prototype ||
    Object.getPrototypeOf(prototype) === null
  )
}
