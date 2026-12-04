import {
  type Appending,
  type Approval,
  type ApprovalFields,
  type Classification,
  type DocumentType,
  type EffectiveHeader,
  effectiveHeaderSchemas,
  type HeaderBlock,
  type HeaderIssue,
  type HeaderPair,
  headerMoment,
  inFileOrder,
  isDocumentType,
  limitIssues,
  MAX_SUMMARY_LENGTH,
  type Position,
  pathText,
  readHeaderSource,
  type ServiceFields,
  type StoredHeader,
  type SubmittedHeader,
  sameJson,
  serviceFields,
  submittedHeaderSchemas,
  validateHeaderObject,
  validateMarkdownHeader,
  withHeaderText,
} from '@blueprint/schemas'
import { firstParagraph, PARAGRAPH_WINDOW_BYTES } from '../parse'
import { type FieldValue, writeFields } from './stamp'

export {
  type Approval,
  type Classification,
  type DocumentType,
  type EffectiveHeader,
  HEADER_PATH,
  type HeaderIssue,
  type Position,
  type ServiceFields,
  type Status,
  type StoredHeader,
  type SubmittedHeader,
  sameJson,
} from '@blueprint/schemas'
export {
  type HeaderFieldChanges,
  type HeaderWriting,
  readFile,
  type SubmittedFile,
  withHeaderFields,
  withoutServiceFields,
} from './file'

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
  const validated = validateMarkdownHeader(bytes, {
    actor: context.actor,
    path: context.path,
    stored: context.stored,
    approval: context.approval,
    collectionClassification: context.collectionClassification,
    defaultSummaryFromBody: summaryOf,
  })
  if (!validated.ok) return { ok: false, issues: validated.issues }

  const locate = (path: readonly PropertyKey[]) => validated.source.locate(path)
  const finalized = await finalizeHeader(validated.header, validated.approval, context, locate)
  if (!finalized.ok) return finalized

  return {
    ...finalized,
    content: stampedBytes(
      validated.text,
      validated.block,
      validated.source.pairs,
      bytes,
      finalized.header,
      validated.source.appending,
    ),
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
  const body = options.body
  const validated = validateHeaderObject(object, {
    actor: context.actor,
    path: context.path,
    stored: context.stored,
    approval: context.approval,
    collectionClassification: context.collectionClassification,
    ...(body === undefined ? {} : { defaultSummary: () => summaryOf(body) }),
  })
  if (!validated.ok) return { ok: false, issues: validated.issues }

  return finalizeHeader(validated.header, validated.approval, context, () => undefined)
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

type Locate = (path: readonly PropertyKey[]) => Position | undefined
type Refuse = (path: readonly PropertyKey[], message: string) => void

async function finalizeHeader(
  submitted: SubmittedHeader,
  approval: ApprovalFields | undefined,
  context: HeaderContext,
  locate: Locate,
): Promise<HeaderResult<undefined>> {
  const header = toEffective(submitted, context, approval)
  const issues: HeaderIssue[] = []
  const refuse: Refuse = (path, message) => {
    const position = locate(path)
    issues.push({ path: pathText(path), message, ...(position ?? {}) })
  }
  const warnings = await checkReferences(header, context, locate, refuse)
  if (issues.length > 0) return { ok: false, issues: limitIssues(inFileOrder(issues)) }
  return { ok: true, header, warnings, content: undefined }
}

// ---- Stamping the file ----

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
 * into the file. A list of authors that is empty is read as one that names no
 * author, as the validator reads it (D-05): the line stays in the file as its
 * author wrote it, and the header keeps the authors of the document.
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
  if (Array.isArray(filled.authors) && filled.authors.length === 0) {
    filled.authors = expected.authors
  }
  const reread = submittedHeaderSchemas[value.type].safeParse(filled)
  if (!reread.success) throw unreadableWrite()
  const { aliases: _aliases, ...read } = reread.data as unknown as SubmittedHeader
  if (!sameJson({ ...read, aliases: expected.aliases }, expected)) throw unreadableWrite()
}

function unreadableWrite(): Error {
  return new Error('The header was written in a way that does not read back as it was meant to')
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

/** The effective header: the submitted header with the service fields of this write. */
function toEffective(
  submitted: SubmittedHeader,
  context: HeaderContext,
  approval: ApprovalFields | undefined,
): EffectiveHeader {
  const stored = context.stored
  const service: ServiceFields = {
    id: stored?.id ?? submitted.id ?? context.newId(),
    created: stored?.created ?? headerMoment(context.now).slice(0, 10),
    updated: headerMoment(context.now),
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
  locate: Locate,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
