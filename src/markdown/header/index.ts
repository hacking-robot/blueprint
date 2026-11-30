import { z } from 'zod'
import { firstParagraph, PARAGRAPH_WINDOW_BYTES } from '../parse'
import {
  findHeader,
  type HeaderBlock,
  type HeaderProblem,
  headerText,
  MAX_HEADER_BYTES,
  withHeaderText,
} from './frontmatter'
import { HEADER_PATH, type HeaderIssue, limitIssues, type Position } from './issue'
import {
  type Classification,
  type DocumentType,
  type EffectiveHeader,
  effectiveHeaderSchemas,
  headerWithoutTypeSchema,
  isDocumentType,
  isExtension,
  KEY_NOT_KEPT,
  MAX_SUMMARY_LENGTH,
  type ServiceFields,
  type Status,
  type SubmittedHeader,
  serviceFields,
  stampedFields,
  submittedHeaderSchemas,
} from './schema'
import { type FieldValue, isWritableField, writeFields } from './stamp'
import { type Appending, type HeaderPair, MAX_DEPTH, readHeaderSource } from './yaml'

export {
  type HeaderFieldChanges,
  type HeaderWriting,
  readFile,
  type SubmittedFile,
  withHeaderFields,
  withoutServiceFields,
} from './file'
export { HEADER_PATH, type HeaderIssue, type Position } from './issue'
export type {
  Classification,
  DocumentType,
  EffectiveHeader,
  ServiceFields,
  Status,
  SubmittedHeader,
} from './schema'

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

/** What the service holds about a collection: it is absent, it is active, or it is archived and takes no new document. */
export type CollectionState = 'active' | 'archived' | 'missing'

/** What exists, for the references a header makes (FR-H8). */
export interface ReferenceIndex {
  /**
   * The state of a collection, by its address, such as `applications/checkout`.
   * An archived collection exists: a header may still name it in a block, but
   * a new document cannot be placed in it (FR-C2).
   */
  collection(address: string): CollectionState | Promise<CollectionState>
  /** Whether a document exists, by its id, or by its absolute path without the leading slash. */
  document(reference: string): boolean | Promise<boolean>
}

/** Who writes, and what the service knows about the document. */
export interface HeaderContext {
  /** The name of the account or of the client that writes. It is the author of a document whose header names none. */
  readonly actor: string
  /**
   * The path of the document, `<segment>/<slug>/…/file.ext`. The collection is read from it when the header
   * names none (prd.md, section 7.3), and a relative reference is resolved against the folder of the document.
   */
  readonly path: string
  /** The time of this write. */
  readonly now: Date
  /** Makes the id of a document that is being created and whose header names none. */
  readonly newId: () => string
  /** The document as it is stored. Absent when the document is created. */
  readonly stored?: StoredHeader
  /** An approval made by a person in this write (FR-U7). Without it, an approval the document already has stays. */
  readonly approval?: Approval
  /** The default classification of the document's collection, when the collection sets one. */
  readonly collectionClassification?: Classification
  readonly references: ReferenceIndex
}

/** A header that passed, with the file to store when there is one; or the issues that stop the write (FR-H2). */
export type HeaderResult<Content> =
  | {
      ok: true
      /** The effective header (FR-H5): what was sent, with the defaults applied and the service fields set. */
      header: EffectiveHeader
      /** References to documents that do not exist. They do not stop the write (FR-H8). */
      warnings: HeaderIssue[]
      content: Content
    }
  | { ok: false; issues: HeaderIssue[] }

export type MarkdownHeaderResult = HeaderResult<Uint8Array>
export type ObjectHeaderResult = HeaderResult<undefined>

/**
 * Validates the header of a Markdown file and stamps the service fields into
 * it (architecture.md, section 6.2). The content that comes back is the file
 * with the text of its header written: everywhere else it is the same bytes as
 * the file that came in, so the body survives any change of the header byte
 * for byte (FR-D3, FR-D4).
 *
 * The body is never decoded. Whatever it holds, even bytes that are not UTF-8,
 * it is given back as it came.
 */
export async function processMarkdownHeader(
  bytes: Uint8Array,
  context: HeaderContext,
): Promise<MarkdownHeaderResult> {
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

  const source = readHeaderSource(text.text, 2)
  const prepared = await prepare(source.value, {
    context,
    sourceIssues: source.issues,
    locate: (path) => source.locate(path),
    lineOf: (offset) => source.position(offset).line,
    pairs: source.pairs,
    appending: source.appending,
    body: bytes.subarray(block.bodyStart),
  })
  if (!prepared.ok) return prepared

  return {
    ...prepared,
    content: stampedBytes(text.text, block, source.pairs, bytes, prepared.header, source.appending),
  }
}

/**
 * Validates the header sent as JSON with a document of another type, and sets
 * its service fields (architecture.md, section 6.2). There is no file to stamp.
 *
 * `body` is what follows the header of the document it describes. It is read
 * for the summary a header lacks, as the body of a Markdown file is, when the
 * header is sent in place of that of a file, as a patch sends one (FR-D4).
 */
export async function processObjectHeader(
  object: unknown,
  context: HeaderContext,
  options: { readonly body?: Uint8Array } = {},
): Promise<ObjectHeaderResult> {
  return prepare(object, {
    context,
    locate: () => undefined,
    ...(options.body === undefined ? {} : { body: options.body }),
  })
}

/** The fields a write may change, with those the service owns set aside: what two headers are compared on when a write is asked whether it changes anything. */
function authoredPart(header: EffectiveHeader): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...header }
  for (const field of serviceFields) delete fields[field]
  return fields
}

/**
 * Whether two headers say the same in everything their author wrote. The
 * fields the service owns are left out: a write always stamps a new `updated`
 * and the next `revision`, which says nothing about whether anything changed
 * (FR-V4).
 */
export function sameAuthoredHeader(left: EffectiveHeader, right: EffectiveHeader): boolean {
  return sameJson(authoredPart(left), authoredPart(right))
}

/** What the preparation needs to know about where the header came from. */
interface Origin {
  readonly context: HeaderContext
  /** Where a field is in the file. It answers `undefined` for a header that is not in a file. */
  readonly locate: (path: readonly PropertyKey[]) => Position | undefined
  /** What is wrong with the YAML of the header, for a header that came from a file. */
  readonly sourceIssues?: readonly HeaderIssue[]
  /** The fields at the top of the header, for a header that came from a file. */
  readonly pairs?: ReadonlyMap<string, HeaderPair>
  /** Where a field may be added at the top of the header, for a header that came from a file. */
  readonly appending?: Appending
  /** The line of an offset in the text of the header, for a header that came from a file. */
  readonly lineOf?: (offset: number) => number
  /** The body of a Markdown document: what follows its header. */
  readonly body?: Uint8Array
}

type Refuse = (path: readonly PropertyKey[], message: string, at?: Position) => void

/** Validates a header, applies the defaults, and sets the service fields. Both entry points end here. */
async function prepare(value: unknown, origin: Origin): Promise<HeaderResult<undefined>> {
  const result = await validate(value, origin)
  // The issues of a file are listed from its first line to its last, and no more of them than an answer can hold.
  return result.ok ? result : { ok: false, issues: limitIssues(inFileOrder(result.issues)) }
}

function inFileOrder(issues: readonly HeaderIssue[]): HeaderIssue[] {
  return [...issues].sort(
    (left, right) =>
      (left.line ?? 0) - (right.line ?? 0) || (left.column ?? 0) - (right.column ?? 0),
  )
}

async function validate(value: unknown, origin: Origin): Promise<HeaderResult<undefined>> {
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
  const collectionOfPath = collectionInPath(context.path)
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
  if (prepared.authors === undefined || isEmptyList(prepared.authors)) {
    prepared.authors = authorsOf(context)
  }
  if (prepared.summary === undefined && origin.body !== undefined) {
    const summary = summaryOf(origin.body)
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
  checkServiceFields(submitted, context, refuse)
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

  // ---- The effective header, and the references it makes ----
  const header = toEffective(submitted, context, approval)
  const warnings = await checkReferences(header, context, locate, refuse)
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, header, warnings, content: undefined }
}

// ---- Reading the file ----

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

/** The header written on the file, after a check that it reads back as it was meant to. */
function stampedBytes(
  text: string,
  block: HeaderBlock,
  pairs: ReadonlyMap<string, HeaderPair>,
  bytes: Uint8Array,
  header: EffectiveHeader,
  appending: Appending,
): Uint8Array {
  // A header that cannot take a line was refused before this point.
  const indent = 'problem' in appending ? 0 : appending.indent
  const written = writeFields(text, pairs, block.lineEnding, indent, stampedValues(header))
  assertReadsBack(written, header)
  return withHeaderText(bytes, block, written)
}

/** The values the service stamps, in the order it writes them (architecture.md, D-05). */
function stampedValues(header: EffectiveHeader): FieldValue[] {
  const fields: FieldValue[] = [
    { key: 'id', value: header.id },
    { key: 'created', value: header.created },
    { key: 'updated', value: header.updated },
    { key: 'revision', value: header.revision },
  ]
  if (header.approved_by !== undefined)
    fields.push({ key: 'approved_by', value: header.approved_by })
  if (header.approved_at !== undefined)
    fields.push({ key: 'approved_at', value: header.approved_at })
  return fields
}

/**
 * The header that was written must read back to the header that was meant.
 * If it did not, the fault is in this module, and nothing is stored.
 *
 * What is checked is what the file says, field by field, against the header
 * that was meant. The fields the service fills in from elsewhere when the file
 * does not carry them, such as the classification, the authors and the summary,
 * are taken from that header here; so are the aliases, which are never written
 * into the file.
 */
function assertReadsBack(text: string, expected: EffectiveHeader): void {
  const source = readHeaderSource(text, 2)
  const value = source.value
  if (source.issues.length > 0 || !isRecord(value) || !isDocumentType(value.type)) {
    throw unreadableWrite()
  }
  const filled: Record<string, unknown> = { ...value }
  for (const [key, field] of Object.entries(expected)) {
    if (!(key in filled)) filled[key] = field
  }
  const reread = submittedHeaderSchemas[value.type].safeParse(filled)
  if (!reread.success) throw unreadableWrite()
  const { aliases: _aliases, ...read } = reread.data as unknown as SubmittedHeader
  if (!sameJson({ ...read, aliases: expected.aliases }, expected)) throw unreadableWrite()
}

function unreadableWrite(): Error {
  return new Error('The header was written in a way that does not read back as it was meant to')
}

/**
 * The authors of a document whose header names none, or names an empty list
 * (prd.md, section 7.3: the service appends the acting principal when absent).
 * They are the accounts that wrote the document: the acting one, and, for a
 * document that exists, those it has already.
 */
function authorsOf(context: HeaderContext): string[] {
  const authors = context.stored === undefined ? [] : [...(context.stored.authors ?? [])]
  return authors.includes(context.actor) ? authors : [...authors, context.actor]
}

function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0
}

/** The summary a document gets when its header has none: the first paragraph of its body (prd.md, section 7.3). */
function summaryOf(body: Uint8Array): string | undefined {
  const window = body.subarray(0, PARAGRAPH_WINDOW_BYTES)
  const text = new TextDecoder().decode(window)
  const truncated = body.length > window.length
  // A window ends where its last line ends, so that lines are counted whole.
  const cut = truncated ? text.lastIndexOf('\n') : text.length
  if (cut <= 0) return undefined
  return firstParagraph(truncated ? text.slice(0, cut + 1) : text, truncated, MAX_SUMMARY_LENGTH)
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
    const distance = field.startsWith(key) ? 1 : editDistance(field, key)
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
 * `x_` at the top is left to `checkExtensions`, which reports the key there.
 *
 * Walked without recursion and with each object taken once, so that a header
 * cannot make it throw, however deep or however it refers to itself.
 */
function refuseProtoKeys(value: unknown, refuse: Refuse): void {
  interface Place {
    value: unknown
    path: string[]
  }
  // Walked in order from the first key, so that the issues come in the order of the header.
  const pending: Place[] = [{ value, path: [] }]
  const seen = new Set<object>()
  for (let index = 0; index < pending.length; index++) {
    const place = pending[index] as Place
    if (!isRecord(place.value) && !Array.isArray(place.value)) continue
    const object = place.value as object
    if (seen.has(object)) continue
    seen.add(object)
    if (Object.hasOwn(object, '__proto__')) {
      refuse([...place.path, '__proto__'], KEY_NOT_KEPT)
    }
    for (const [key, child] of Object.entries(object)) {
      if (place.path.length === 0 && isExtension(key)) continue
      pending.push({ value: child, path: [...place.path, key] })
    }
  }
}

/**
 * The values under `x_` keys pass through unchecked, but they must be values
 * the service can store and give back as JSON. A number that is not finite, a
 * whole number too large to be kept exactly, a key called `__proto__` and
 * nesting beyond the limit are refused.
 */
function checkExtensions(header: SubmittedHeader, refuse: Refuse): void {
  // Walked in order from the first key, so that the issues come in the order of the header.
  const pending: { value: unknown; path: string[] }[] = []
  for (const [key, value] of Object.entries(header)) {
    if (isExtension(key)) pending.push({ value, path: [key] })
  }
  for (let index = 0; index < pending.length; index++) {
    const { value, path } = pending[index] as { value: unknown; path: string[] }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      refuse(path, 'is not a number the service can store: it is infinite or not a number')
    } else if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value)
    ) {
      // It would come back changed: 9223372036854775807 as 9223372036854776000.
      refuse(path, 'is a whole number too large to be kept exactly. Write it in quotes, as text')
    } else if (value !== null && typeof value === 'object') {
      if (path.length > MAX_DEPTH) {
        refuse(
          path,
          `is nested deeper than ${MAX_DEPTH} levels, which is more than a header may hold`,
        )
        continue
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === '__proto__') {
          refuse(path, 'has the key "__proto__", which is not allowed')
          continue
        }
        pending.push({ value: child, path: [...path, key] })
      }
    }
  }
}

const LONE_SURROGATE = /[\uD800-\uDFFF]/u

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
  context: HeaderContext,
  refuse: Refuse,
): void {
  const stored = context.stored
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
function approvalOf(
  context: HeaderContext,
  status: Status,
): Pick<ServiceFields, 'approved_by' | 'approved_at'> | undefined {
  const made = context.approval
  if (made !== undefined && status === 'approved') {
    return { approved_by: made.by, approved_at: moment(made.at) }
  }
  const stored = context.stored
  if (stored?.approvedBy !== undefined && stored.approvedAt !== undefined) {
    return { approved_by: stored.approvedBy, approved_at: stored.approvedAt }
  }
  return undefined
}

/** The effective header: the submitted header with the service fields of this write. */
function toEffective(
  submitted: SubmittedHeader,
  context: HeaderContext,
  approval: Pick<ServiceFields, 'approved_by' | 'approved_at'> | undefined,
): EffectiveHeader {
  const stored = context.stored
  const service: ServiceFields = {
    id: stored?.id ?? submitted.id ?? context.newId(),
    created: stored?.created ?? moment(context.now).slice(0, 10),
    updated: moment(context.now),
    revision: stored === undefined ? 1 : stored.revision + 1,
    aliases: stored === undefined ? [] : [...stored.aliases],
    ...(approval ?? {}),
  }
  const {
    id: _id,
    created: _created,
    updated: _updated,
    revision: _revision,
    approved_by: _approvedBy,
    approved_at: _approvedAt,
    aliases: _aliases,
    ...authored
  } = submitted
  const effective = effectiveHeaderSchemas[submitted.type].safeParse({ ...authored, ...service })
  if (!effective.success) {
    // The submitted header was accepted, so this can only be a value the service itself supplied.
    throw new Error('A value the service stamps is not valid in the header')
  }
  return effective.data as unknown as EffectiveHeader
}

// ---- References ----

/**
 * Which fields of the type blocks are references, and to what. A test sends a
 * header of each type whose references all name nothing that exists, and
 * checks that every one of these fields has its issue.
 */
const blockReferences: Record<
  DocumentType,
  Record<string, 'collection' | 'collections' | 'documents'>
> = {
  prd: { initiative: 'collection', applications: 'collections', infrastructure: 'collections' },
  architecture: {
    applications: 'collections',
    infrastructure: 'collections',
    initiatives: 'collections',
    decisions: 'documents',
  },
  adr: {},
  rfc: {},
  runbook: { applications: 'collections', infrastructure: 'collections' },
  guide: { applies_to: 'collections' },
}

interface Reference {
  readonly path: readonly PropertyKey[]
  readonly value: string
}

/**
 * Every collection a header names must exist, or the write stops. A document
 * it names that does not exist is a warning (FR-H8), returned here. The index
 * is asked once about each collection and once about each document, however
 * many ways the header has of writing it.
 *
 * The collection of the document itself has a rule more: an archived
 * collection takes no new document (FR-C2). A document that exists already is
 * not stopped by its collection being archived, and a block may name an
 * archived collection, because the documents in it stay readable.
 */
async function checkReferences(
  header: EffectiveHeader,
  context: HeaderContext,
  locate: Origin['locate'],
  refuse: Refuse,
): Promise<HeaderIssue[]> {
  const { collections, documents } = referencesOf(header)
  const warnings: HeaderIssue[] = []
  // The state of each collection is asked for once, whatever the header has of writing it.
  const states = new Map<string, CollectionState>()
  const stateOf = async (address: string): Promise<CollectionState> => {
    const known = states.get(address)
    if (known !== undefined) return known
    const state = await context.references.collection(address)
    states.set(address, state)
    return state
  }

  const own = header.collection
  const ownState = await stateOf(own)
  if (ownState === 'missing') {
    refuse(['collection'], `names a collection that does not exist: ${own}`)
  } else if (ownState === 'archived' && context.stored === undefined) {
    refuse(
      ['collection'],
      'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
    )
  }
  for (const { path, value } of collections) {
    if (states.has(value)) continue
    if ((await stateOf(value)) === 'missing') {
      refuse(path, `names a collection that does not exist: ${value}`)
    }
  }

  const asked = new Set<string>()
  for (const { path, value } of documents) {
    const reference = documentReferenceIn(value, context.path)
    if (asked.has(reference)) continue
    asked.add(reference)
    if (!(await context.references.document(reference))) {
      const position = locate(path)
      warnings.push({
        path: pathText(path),
        message: `names a document that does not exist: ${value}`,
        ...(position ?? {}),
      })
    }
  }
  return warnings
}

/** The references a header makes outside its own `collection`: the collections its block names, and the documents it names. */
function referencesOf(header: EffectiveHeader): {
  collections: Reference[]
  documents: Reference[]
} {
  const collections: Reference[] = []
  const documents: Reference[] = []
  const one = (target: Reference[], path: readonly PropertyKey[], value: unknown): void => {
    if (typeof value === 'string') target.push({ path, value })
  }
  const many = (target: Reference[], path: readonly PropertyKey[], value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        one(target, [...path, index], item)
      })
    }
  }

  const blockType = header.type
  const block = (header as unknown as Record<string, unknown>)[blockType] as Record<string, unknown>
  for (const [field, kind] of Object.entries(blockReferences[blockType])) {
    const path: readonly PropertyKey[] = [blockType, field]
    if (kind === 'collection') one(collections, path, block[field])
    else if (kind === 'collections') many(collections, path, block[field])
    else many(documents, path, block[field])
  }
  many(documents, ['related'], header.related)
  many(documents, ['supersedes'], header.supersedes)
  one(documents, ['superseded_by'], header.superseded_by)
  return { collections, documents }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * What a document reference names, for asking whether it exists: the id, or
 * the absolute path without its leading slash. A relative path is resolved
 * against the folder of the document that refers (prd.md, section 7.3). A
 * `#fragment` is kept apart from what it is attached to, and asked along with it.
 */
function documentReferenceIn(reference: string, documentPath: string): string {
  const [target, ...fragment] = reference.split('#')
  if (target === '' || target === undefined) return reference
  const suffix = fragment.length === 0 ? '' : `#${fragment.join('#')}`
  if (UUID.test(target)) return `${target.toLowerCase()}${suffix}`
  const absolute = target.startsWith('/')
    ? target.slice(1)
    : `${documentPath.slice(0, Math.max(0, documentPath.lastIndexOf('/')))}/${target}`
  const segments: string[] = []
  for (const segment of absolute.split('/')) {
    if (segment === '.' || segment === '') continue
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  return `${segments.join('/')}${suffix}`
}

// ---- Small things ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The path of a field as an issue names it: `prd.applications.1`; `header` for the header itself. */
function pathText(path: readonly PropertyKey[]): string {
  return path.length === 0 ? HEADER_PATH : path.map(String).join('.')
}

/** A moment as the header writes it: `YYYY-MM-DDThh:mm:ssZ`, in UTC. */
function moment(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`
}

/** Whether two values are the same JSON, whatever the order of their keys. */
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return left === right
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
    keys.every((key) => key in b && sameJson(a[key], b[key]))
  )
}
