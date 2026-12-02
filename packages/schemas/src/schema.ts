import { z } from 'zod'

/**
 * The schemas of the document header (prd.md, section 7; architecture.md, D-05).
 *
 * They validate a plain object: the header of a Markdown file after its YAML is
 * read, or the header sent as JSON with a file of another type. They depend on
 * nothing but Zod, because the portal validates with the same schemas (ui.md,
 * section 13.3) and the OpenAPI document is generated from them.
 *
 * Two objects come out of them. The **submitted** header is what a client
 * sends: the service fields may be left out, because the service stamps them.
 * The **effective** header is what the service stores and returns: the same
 * fields with the defaults applied and the service fields set.
 */

/** The one major version of the header this service reads. A header names it in `schema_version`. */
export const HEADER_SCHEMA_VERSION = 1

export const documentTypes = ['prd', 'architecture', 'adr', 'rfc', 'runbook', 'guide'] as const
export type DocumentType = (typeof documentTypes)[number]

export const statuses = [
  'draft',
  'in-review',
  'approved',
  'rejected',
  'withdrawn',
  'superseded',
  'deprecated',
] as const
export type Status = (typeof statuses)[number]

export const stages = [
  'not-started',
  'in-progress',
  'implemented',
  'deferred',
  'abandoned',
] as const
export type Stage = (typeof stages)[number]

export const classifications = ['public', 'internal', 'confidential', 'restricted'] as const
export type Classification = (typeof classifications)[number]

export const collectionKinds = ['initiative', 'application', 'infrastructure'] as const
export type CollectionKind = (typeof collectionKinds)[number]

/**
 * The address segment of each kind of collection: a collection is addressed as `<segment>/<slug>`.
 * A URL of the API writes a kind as its segment too.
 */
export const collectionSegments = {
  initiative: 'initiatives',
  application: 'applications',
  infrastructure: 'infrastructure',
} as const satisfies Record<CollectionKind, string>

export const linkTypes = ['repo', 'issue', 'pr', 'dashboard', 'wiki', 'other'] as const
export type LinkType = (typeof linkTypes)[number]

export const priorities = ['P0', 'P1', 'P2', 'P3'] as const
export type Priority = (typeof priorities)[number]

export const architectureLevels = ['context', 'container', 'component'] as const
export type ArchitectureLevel = (typeof architectureLevels)[number]

/** The six fields the service stamps into a Markdown file, in the order it writes them. */
export const stampedFields = [
  'id',
  'created',
  'updated',
  'revision',
  'approved_by',
  'approved_at',
] as const
export type StampedField = (typeof stampedFields)[number]

/** Fields the service owns: the six it stamps, and the aliases of a renamed document. */
export const serviceFields = [...stampedFields, 'aliases'] as const
export type ServiceField = (typeof serviceFields)[number]

/** The most items a list of owners, or of tags, may hold. */
export const MAX_OWNERS = 10
export const MAX_TAGS = 30

export const MAX_TITLE_LENGTH = 300
export const MAX_SUMMARY_LENGTH = 500
export const MAX_MILESTONE_LENGTH = 100
/** The longest tag, label value or other slug-like value the header accepts. */
export const MAX_SHORT_VALUE_LENGTH = 63

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/
const COLLECTION_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
const SEGMENT = Object.values(collectionSegments).join('|')
const SLUG_BODY = COLLECTION_SLUG.source.slice(1, -1)
const TAG = /^[a-z0-9][a-z0-9:+#-]*$/
const WORD = /^[a-z0-9][a-z0-9-]*$/
/**
 * A language tag in the form BCP 47 gives the languages in use: a primary subtag of two to four
 * letters, then subtags of letters and digits, as `en`, `en-US` or `zh-Hans`. A longer first
 * part is refused, so that `english` is caught rather than stored as a language.
 */
const LANGUAGE_TAG = /^[A-Za-z]{2,4}(?:-[A-Za-z0-9]{1,8})*$/
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const COLLECTION_ADDRESS = new RegExp(`^(${SEGMENT})/(${SLUG_BODY})$`)
const DOCUMENT_REFERENCE = /^\S+$/
const DOCUMENT_PATH = /^[^\s/]+(?:\/[^\s/]+)+$/
// Kubernetes labels: an optional DNS prefix, a name, and a value that may be empty.
const LABEL_KEY =
  /^(?:[a-z0-9]([-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\/)?[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/
const LABEL_VALUE = /^(?:[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$/
/** The length of a label key with its prefix, which Kubernetes limits to 253. */
const LABEL_KEY_LIMIT = 253

/**
 * A slug as the header uses it for people and teams. It is the rule the
 * configuration has for the name of an account, so that any account can be an
 * author or an approver. The owners of a collection are written the same way.
 */
export const slug = z
  .string()
  .regex(
    SLUG,
    'must be lowercase letters, digits, dots, underscores or hyphens, starting with a letter or a digit',
  )

/**
 * The slug of a collection: the part of its address that follows the segment.
 * The API creates collections with this same rule, so that every collection
 * that exists can be named in a header.
 */
export const collectionSlug = z
  .string()
  .regex(
    COLLECTION_SLUG,
    'must be lowercase letters, digits and hyphens, starting with a letter or a digit, 63 characters at most',
  )

/** A tag (prd.md, section 7.3): a letter or a digit first, then lowercase letters, digits, ":", "+", "#" or "-", in 63 characters at most. Exported for the filter of the listing (R1.7), so that a tag the API accepts can be on a document. */
export const tag = z
  .string()
  .regex(
    TAG,
    'must start with a letter or a digit and use lowercase letters, digits, ":", "+", "#" or "-"',
  )
  .max(MAX_SHORT_VALUE_LENGTH, `may be at most ${MAX_SHORT_VALUE_LENGTH} characters`)

/** The address of a collection: `<segment>/<slug>`, for example `applications/checkout`. */
export const collectionAddress = z
  .string()
  .regex(
    COLLECTION_ADDRESS,
    'must be the address of a collection: initiatives/<slug>, applications/<slug> or infrastructure/<slug>',
  )

/** The address of a collection of one kind. */
function collectionOf(kind: CollectionKind) {
  return z
    .string()
    .regex(
      new RegExp(`^${collectionSegments[kind]}/${SLUG_BODY}$`),
      `must be the address of a collection of kind ${kind}: ${collectionSegments[kind]}/<slug>`,
    )
}

/** A link to a system outside Blueprint. Only http and https, because the portal shows these as links. */
const httpUrl = z.url({ protocol: /^https?$/, error: 'must be an http or https address' })

/** A document reference (prd.md, section 7.3): a document id, or a path. */
const documentReference = z
  .string()
  .regex(DOCUMENT_REFERENCE, 'must be a document id or a path, without spaces')

/** A path of a document, `<segment>/<slug>/…/file.ext`, as the service writes it for an alias. */
const documentPath = z
  .string()
  .regex(DOCUMENT_PATH, 'must be the path of a document: <segment>/<slug>/…/file.ext')

const isoDate = z.iso.date({ error: 'must be a date written as YYYY-MM-DD' })
/** An ISO 8601 date and time. The service writes UTC with a `Z`; an offset is read as the same instant. */
const dateTime = z.iso.datetime({
  offset: true,
  error: 'must be a date and time written as YYYY-MM-DDThh:mm:ssZ',
})

const uuidV7 = z.string().toLowerCase().regex(UUID_V7, 'must be a UUIDv7, as the service stamps it')

const revision = z.int().min(1, { error: 'must be a whole number of 1 or more' })

const word = (examples: string) =>
  z.string().regex(WORD, `must be a lowercase word, such as ${examples}`)

const text = (limit: number) =>
  z.string().trim().min(1, 'is empty').max(limit, `is longer than ${limit} characters`)

/**
 * A list in which a value appears once. A repeated value is refused with the
 * position of the repeat.
 */
function list<T extends z.ZodType>(item: T) {
  return reporting(z.array(item), (ctx) => {
    // When the list itself is wrong, there is nothing for the check to look at.
    if (!Array.isArray(ctx.value)) return
    const seen = new Set<unknown>()
    ctx.value.forEach((value, index) => {
      if (seen.has(value)) {
        ctx.issues.push({
          code: 'custom',
          input: value,
          path: [index],
          message: `Repeats "${String(value)}". A value may appear once in a list.`,
        })
      }
      seen.add(value)
    })
  })
}

/** The list of a header, for a list elsewhere that follows the same rule, such as the owners of a collection. */
export { list as uniqueList }

/** Whether the check was given something with keys. */
function givenKeys(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

/**
 * Adds a check that runs whatever else is wrong in the schema. Zod skips a
 * check once an earlier issue exists, and a header reports all of its problems
 * in one round. The check therefore cannot trust its value: it is `undefined`
 * for a field that is missing, and when the schema before it has refused the
 * field, it is what was sent, of any kind. The check looks only at the parts
 * that are of the kind it expects, and leaves the rest to that schema.
 */
function reporting<T extends z.ZodType>(
  schema: T,
  check: (ctx: z.core.ParsePayload<T['_zod']['output']>) => void,
): T {
  return schema.superRefine((_value, ctx) => check(ctx), { when: () => true })
}

/** Whether a key is in the extension namespace, which passes through unchanged. */
export function isExtension(key: string): boolean {
  return key.startsWith('x_')
}

/**
 * The refusal of a key called `__proto__`. Zod leaves such a key out of every
 * object and record it reads without a word, because written into a plain
 * object it would replace the prototype, and no schema of keys can refuse it.
 * The header validator therefore refuses it before the schemas, wherever a header
 * has a block of fields, and the API under the labels of a collection; the
 * schemas alone never see it.
 */
export const KEY_NOT_KEPT =
  'is a key the service cannot keep. "__proto__" is reserved, and it would be left out in silence. Choose another name'

/**
 * A block of `key: value` lines. Its keys are the fields of `shape` and, where
 * `extensions` is set, keys that start with `x_` (prd.md, section 7.2). Every
 * other key is refused by name. Keys in `ignored` are neither validated nor
 * reported: the blocks of the types a header does not have.
 */
function block(
  shape: z.ZodRawShape,
  options: { extensions?: boolean; ignored?: readonly string[] } = {},
) {
  const known = new Set(Object.keys(shape))
  const ignored = new Set(options.ignored ?? [])
  return reporting(z.object(shape).catchall(z.unknown()), (ctx) => {
    if (!givenKeys(ctx.value)) return
    const unknown = Object.keys(ctx.value).filter((key) => {
      if (known.has(key) || ignored.has(key)) return false
      return !(options.extensions && isExtension(key))
    })
    if (unknown.length > 0) {
      ctx.issues.push({ code: 'unrecognized_keys', keys: unknown, input: ctx.value })
    }
  })
}

/**
 * The key/value pairs of a Kubernetes label, as `labels` takes them, on a
 * document and on a collection. Whether a header may leave them out is for the
 * field to say: a document has none when the header names none.
 */
export const labels = reporting(z.record(z.string(), z.string()), (ctx) => {
  if (!givenKeys(ctx.value)) return
  for (const [key, value] of Object.entries(ctx.value)) {
    // A value that is not text, such as an empty one, is already refused by the record.
    if (typeof value !== 'string') continue
    const name = key.slice(key.lastIndexOf('/') + 1)
    if (
      key.length > LABEL_KEY_LIMIT ||
      name.length > MAX_SHORT_VALUE_LENGTH ||
      !LABEL_KEY.test(key)
    ) {
      ctx.issues.push({
        code: 'custom',
        input: key,
        path: [key],
        message:
          'is not a label key. Write it like team or app.kubernetes.io/name: letters, digits, "-", "_" or ".", starting and ending with a letter or a digit',
      })
    } else if (value.length > MAX_SHORT_VALUE_LENGTH || !LABEL_VALUE.test(value)) {
      ctx.issues.push({
        code: 'custom',
        input: value,
        path: [key],
        message:
          'is not a label value. Use letters, digits, "-", "_" or ".", starting and ending with a letter or a digit, or leave it empty',
      })
    }
  }
})

// ---- The fields, each defined once ----

/** The block of a PRD (prd.md, section 7.4). */
const prdShape = {
  priority: z.enum(priorities),
  initiative: collectionOf('initiative').optional(),
  applications: list(collectionOf('application')).default([]),
  infrastructure: list(collectionOf('infrastructure')).default([]),
  stakeholders: list(slug).default([]),
}

const architectureShape = {
  level: z.enum(architectureLevels),
  views: list(word('runtime or data-security')).default([]),
  applications: list(collectionOf('application')).default([]),
  infrastructure: list(collectionOf('infrastructure')).default([]),
  initiatives: list(collectionOf('initiative')).default([]),
  decisions: list(documentReference).default([]),
  quality_attributes: list(word('availability')).default([]),
}

const adrShape = {
  date: isoDate,
  decision_makers: list(slug).min(1, 'needs at least one decision maker'),
  consulted: list(slug).default([]),
  informed: list(slug).default([]),
}

const rfcShape = {
  start_date: isoDate,
  discussion: httpUrl,
}

const runbookShape = {
  applications: list(collectionOf('application')).default([]),
  infrastructure: list(collectionOf('infrastructure')).default([]),
}

const guideShape = {
  applies_to: list(collectionAddress).default([]),
}

/** The block of each type, which also takes keys that start with `x_`. */
const typeBlocks = {
  prd: block(prdShape, { extensions: true }),
  architecture: block(architectureShape, { extensions: true }),
  adr: block(adrShape, { extensions: true }),
  rfc: block(rfcShape, { extensions: true }),
  runbook: block(runbookShape, { extensions: true }),
  guide: block(guideShape, { extensions: true }),
}

/** The fields every document has (prd.md, section 7.3). */
const authoredShape = {
  schema_version: z
    .literal(HEADER_SCHEMA_VERSION, {
      error: `this service reads header version ${HEADER_SCHEMA_VERSION}`,
    })
    .default(HEADER_SCHEMA_VERSION),
  title: text(MAX_TITLE_LENGTH),
  type: z.enum(documentTypes),
  collection: collectionAddress,
  summary: text(MAX_SUMMARY_LENGTH).optional(),
  status: z.enum(statuses).default('draft'),
  stage: z.enum(stages).optional(),
  owners: list(slug)
    .min(1, 'needs at least one owner')
    .max(MAX_OWNERS, `may hold at most ${MAX_OWNERS} owners`),
  authors: list(slug).default([]),
  reviewers: list(slug).default([]),
  tags: list(tag).max(MAX_TAGS, `may hold at most ${MAX_TAGS} tags`).default([]),
  // Left out, a document has no labels. Elsewhere the same pairs may be optional, so the default is given here.
  labels: labels.default({}),
  classification: z.enum(classifications),
  language: z
    .string()
    .regex(LANGUAGE_TAG, 'must be a language tag, such as en or en-US')
    .default('en'),
  milestone: text(MAX_MILESTONE_LENGTH).optional(),
  links: list(
    block({ url: httpUrl, title: z.string().optional(), type: z.enum(linkTypes).optional() }),
  ).default([]),
  related: list(documentReference).default([]),
  supersedes: list(documentReference).default([]),
  superseded_by: documentReference.optional(),
}

/** The service fields as a client may send them: each one left out, or equal to what the service holds. */
const submittedServiceShape = {
  id: uuidV7.optional(),
  created: isoDate.optional(),
  updated: dateTime.optional(),
  revision: revision.optional(),
  approved_by: slug.optional(),
  approved_at: dateTime.optional(),
  /** Former paths. The service owns them; a client may only repeat what it holds. */
  aliases: list(documentPath).optional(),
}

/** The service fields in an effective header: the four that are always stamped, and the two of an approval. */
const effectiveServiceShape = {
  id: uuidV7,
  created: isoDate,
  updated: dateTime,
  revision,
  approved_by: slug.optional(),
  approved_at: dateTime.optional(),
  /** Former paths of the document, kept after a rename. */
  aliases: list(documentPath),
}

/** The schema of a submitted header, by the `type` it names. The block of that type is required and the block of any other is refused (FR-H6). */
export const submittedHeaderSchemas = {
  prd: block(
    { ...authoredShape, ...submittedServiceShape, prd: typeBlocks.prd },
    { extensions: true },
  ),
  architecture: block(
    { ...authoredShape, ...submittedServiceShape, architecture: typeBlocks.architecture },
    { extensions: true },
  ),
  adr: block(
    { ...authoredShape, ...submittedServiceShape, adr: typeBlocks.adr },
    { extensions: true },
  ),
  rfc: block(
    { ...authoredShape, ...submittedServiceShape, rfc: typeBlocks.rfc },
    { extensions: true },
  ),
  runbook: block(
    { ...authoredShape, ...submittedServiceShape, runbook: typeBlocks.runbook },
    { extensions: true },
  ),
  guide: block(
    { ...authoredShape, ...submittedServiceShape, guide: typeBlocks.guide },
    { extensions: true },
  ),
}

/** The schema of an effective header, by `type`. This is the one the OpenAPI document shows. */
export const effectiveHeaderSchemas = {
  prd: block(
    { ...authoredShape, ...effectiveServiceShape, prd: typeBlocks.prd },
    { extensions: true },
  ),
  architecture: block(
    { ...authoredShape, ...effectiveServiceShape, architecture: typeBlocks.architecture },
    { extensions: true },
  ),
  adr: block(
    { ...authoredShape, ...effectiveServiceShape, adr: typeBlocks.adr },
    { extensions: true },
  ),
  rfc: block(
    { ...authoredShape, ...effectiveServiceShape, rfc: typeBlocks.rfc },
    { extensions: true },
  ),
  runbook: block(
    { ...authoredShape, ...effectiveServiceShape, runbook: typeBlocks.runbook },
    { extensions: true },
  ),
  guide: block(
    { ...authoredShape, ...effectiveServiceShape, guide: typeBlocks.guide },
    { extensions: true },
  ),
}

/**
 * The schema for a header whose `type` is missing or unknown. It reports the
 * common fields and leaves the type blocks alone, so that one round of
 * correction can fix them all.
 */
export const headerWithoutTypeSchema = block(
  { ...authoredShape, ...submittedServiceShape },
  { extensions: true, ignored: documentTypes },
)

export function isDocumentType(value: unknown): value is DocumentType {
  return typeof value === 'string' && (documentTypes as readonly string[]).includes(value)
}

/** The address segment of a kind, as a URL writes it. */
export type CollectionSegment = (typeof collectionSegments)[CollectionKind]

/** The segments the other way round: the kind a segment names. `application` for `applications`. */
export const collectionKindBySegment = Object.fromEntries(
  Object.entries(collectionSegments).map(([kind, segment]) => [segment, kind]),
) as Record<CollectionSegment, CollectionKind>

/**
 * The kind and the slug that the address of a collection names: `application`
 * and `checkout` for `applications/checkout`. `undefined` when the text is not
 * the address of a collection.
 */
export function collectionAddressIn(
  address: string,
): { kind: CollectionKind; slug: string } | undefined {
  const match = COLLECTION_ADDRESS.exec(address)
  if (match === null) return undefined
  const kind = collectionKinds.find((candidate) => collectionSegments[candidate] === match[1])
  return kind === undefined ? undefined : { kind, slug: match[2] ?? '' }
}

// ---- The shapes of the headers, written out for the code that reads them ----

export interface Link {
  url: string
  title?: string
  type?: LinkType
}

export interface PrdBlock {
  priority: Priority
  initiative?: string
  applications: string[]
  infrastructure: string[]
  stakeholders: string[]
}

export interface ArchitectureBlock {
  level: ArchitectureLevel
  views: string[]
  applications: string[]
  infrastructure: string[]
  initiatives: string[]
  /** References to the architecture decisions the document relies on. */
  decisions: string[]
  quality_attributes: string[]
}

export interface AdrBlock {
  date: string
  decision_makers: string[]
  consulted: string[]
  informed: string[]
}

export interface RfcBlock {
  start_date: string
  discussion: string
}

export interface RunbookBlock {
  applications: string[]
  infrastructure: string[]
}

export interface GuideBlock {
  applies_to: string[]
}

/** The fields every document has, as its author writes them. */
export interface AuthoredHeader {
  schema_version: typeof HEADER_SCHEMA_VERSION
  title: string
  type: DocumentType
  collection: string
  summary?: string
  status: Status
  stage?: Stage
  owners: string[]
  authors: string[]
  reviewers: string[]
  tags: string[]
  labels: Record<string, string>
  classification: Classification
  language: string
  milestone?: string
  links: Link[]
  related: string[]
  supersedes: string[]
  superseded_by?: string
}

/** The fields the service owns, as a client may send them: all optional. */
export interface SubmittedServiceFields {
  id?: string
  created?: string
  updated?: string
  revision?: number
  approved_by?: string
  approved_at?: string
  aliases?: string[]
}

/** The fields the service owns, as the service holds them. */
export interface ServiceFields {
  id: string
  /** The day the document was created, `YYYY-MM-DD`. */
  created: string
  /** The time of the last write, `YYYY-MM-DDThh:mm:ssZ`. */
  updated: string
  revision: number
  /** The account that most recently set the status to approved, and when. Set once the document has been approved. */
  approved_by?: string
  approved_at?: string
  /** Former paths of the document, kept after a rename. */
  aliases: string[]
}

/** The type block of a header, with the `type` that selects it. */
export type TypeBlock =
  | { type: 'prd'; prd: PrdBlock }
  | { type: 'architecture'; architecture: ArchitectureBlock }
  | { type: 'adr'; adr: AdrBlock }
  | { type: 'rfc'; rfc: RfcBlock }
  | { type: 'runbook'; runbook: RunbookBlock }
  | { type: 'guide'; guide: GuideBlock }

/** What a client sends: the authored fields and, optionally, the service fields. */
export type SubmittedHeader = AuthoredHeader & SubmittedServiceFields & TypeBlock

/** What the service stores and returns (FR-H5): the submitted header with its defaults and service fields. */
export type EffectiveHeader = AuthoredHeader & ServiceFields & TypeBlock

// Each interface must name the fields its schema has, and no other. A field
// added to one and not the other fails the type check.
interface Interfaces {
  AuthoredHeader: AuthoredHeader
  SubmittedServiceFields: SubmittedServiceFields
  ServiceFields: ServiceFields
  PrdBlock: PrdBlock
  ArchitectureBlock: ArchitectureBlock
  AdrBlock: AdrBlock
  RfcBlock: RfcBlock
  RunbookBlock: RunbookBlock
  GuideBlock: GuideBlock
}

const fieldShapes = {
  AuthoredHeader: authoredShape,
  SubmittedServiceFields: submittedServiceShape,
  ServiceFields: effectiveServiceShape,
  PrdBlock: prdShape,
  ArchitectureBlock: architectureShape,
  AdrBlock: adrShape,
  RfcBlock: rfcShape,
  RunbookBlock: runbookShape,
  GuideBlock: guideShape,
}

type SameFields<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [
  never,
  never,
]
  ? true
  : false

type EachAgrees = {
  [Name in keyof Interfaces]: SameFields<Interfaces[Name], (typeof fieldShapes)[Name]>
}[keyof Interfaces]

/** `true` while every interface above names exactly the fields its schema has. It is checked by the type checker and read by a test. */
export const HEADER_SHAPES_MATCH: [EachAgrees] extends [true] ? true : false = true
