import { z } from 'zod'
import {
  classifications,
  collectionAddress,
  type DocumentType,
  documentTypes,
  KEY_NOT_KEPT,
  labels,
  MAX_MILESTONE_LENGTH,
  type Stage,
  type Status,
  slug,
  stages,
  statuses,
  tag,
} from '../markdown/header/schema'
import { cursorOf, valueInCursor } from './cursor'
import {
  DEFAULT_PAGE_SIZE,
  type DocumentView,
  documentSchema,
  MAX_PAGE_SIZE,
  pathPrefix,
  prefixIn,
} from './documents'
import { requestExample } from './reference'
import { storable, unstorable } from './text'

/**
 * The listing of documents (prd.md, FR-L1, L3, L4, L6 and L7; architecture.md,
 * section 9.2): what `GET /v1/documents` and `GET /v1/documents/folders` are
 * asked, how the answers look, and the rules of the order and of the cursor,
 * which the service and the stand-in of the tests both apply. Like the schemas
 * of a document, these depend on nothing but Zod.
 */

// ---- Query parameters ----

/**
 * What Hono hands a query parameter over as: a string when it was sent once,
 * an array of strings when it was sent more than once.
 */
export type Sent = string | string[]

/** The most values a filter may name when it is sent more than once. */
export const MAX_FILTER_VALUES = 50

const ORDINALS = [
  'first',
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
  'ninth',
  'tenth',
  'eleventh',
  'twelfth',
] as const

/** The place of a value among those a filter was sent with. */
function place(index: number): string {
  const count = index + 1
  return count <= ORDINALS.length ? `the ${ORDINALS[count - 1]} value` : `value ${count}`
}

/** What a union hands its error map: the value sent and the issues of each of its branches. */
interface UnionIssue {
  input?: unknown
  errors?: readonly (readonly { path?: PropertyKey[]; message?: string }[])[]
}

/**
 * The message of a union that refused what was sent: the message of the branch
 * that was meant to read it, naming the value at fault when there are several.
 */
function refusedByUnion(issue: UnionIssue): string {
  const several = Array.isArray(issue.input)
  const fault = (several ? issue.errors?.[1] : issue.errors?.[0])?.[0]
  const message = fault?.message ?? 'Invalid input'
  const index = several ? Number(fault?.path?.[0]) : Number.NaN
  return several && !Number.isNaN(index) ? `${message} (${place(index)})` : message
}

/**
 * A filter that may be sent more than once: a document that meets any of its
 * values is listed. The parameter is read as it was sent: a schema that
 * changes what it reads loses the example the reference shows for it (found
 * while building R1.7), so `listingFilterIn` makes the values a list.
 *
 * Exported for the query of the audit log (R1.13), whose filters follow the same rule.
 */
export function anyOf<T extends z.ZodType>(value: T) {
  return z.union([value, z.array(value).min(1).max(MAX_FILTER_VALUES)], {
    error: refusedByUnion,
  })
}

/** A parameter that is read as `true` or `false`, as a query string carries it. */
export const flag = z.enum(['true', 'false'])

// ---- The filters ----

/** A label as a filter names it: `key=value`, as `team=payments`. The document must have the label. */
const labelSelector = storable(z.string().max(400)).check((ctx) => {
  const text = ctx.value
  // A label key holds no "=", so the first one separates the key from the value.
  const separator = text.indexOf('=')
  const key = separator === -1 ? '' : text.slice(0, separator)
  const value = separator === -1 ? '' : text.slice(separator + 1)
  // The rule of the labels skips a key called `__proto__` without a word (KEY_NOT_KEPT), so it is refused here first.
  const fault =
    key === '__proto__'
      ? KEY_NOT_KEPT
      : labels.safeParse({ [key]: value }).error?.issues[0]?.message
  if (fault !== undefined) {
    ctx.issues.push({
      code: 'custom',
      input: text,
      message:
        key === '__proto__'
          ? fault
          : `is not a label as a header writes it, key=value, as team=payments. ${fault}`,
    })
  }
})

/**
 * A day, `2026-11-01`, or a date and a time with its offset, `2026-11-01T10:00:00Z`. A day is read as midnight in UTC.
 *
 * Years outside `0001..9999` in UTC are refused. Zod and JavaScript read `0000`
 * (and `0001-01-01T00:00:00+05:00`, which shifts into `0000` in UTC) as well as
 * `9999-12-31T23:59:59-05:00` (which shifts into `+010000`, rejected by
 * PostgreSQL as a 22009 timezone error): any of those reached the store and was
 * a 500 (found in the reviews of R1.7 and R1.13).
 */
export const dayOrTime = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })], {
    error: () =>
      'is neither a day, 2026-11-01, nor a date and a time with its offset, 2026-11-01T10:00:00Z',
  })
  .check((ctx) => {
    const year = new Date(ctx.value).getUTCFullYear()
    if (ctx.value.startsWith('0000') || year < 1) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message: 'names the year 0000, which the store does not keep. Its first year is 0001',
      })
    } else if (year > 9999) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message: 'is past the year 9999 in UTC, which the store does not keep',
      })
    }
  })

/** The most a text match may be long, in characters. */
export const MAX_MATCH_LENGTH = 200

/** What matches the title or the summary of a document: text that appears in either, whatever the case. */
const textMatch = storable(
  z
    .string()
    .max(MAX_MATCH_LENGTH, `is longer than ${MAX_MATCH_LENGTH} characters`)
    .check((ctx) => {
      if (ctx.value.trim() === '') {
        ctx.issues.push({ code: 'custom', input: ctx.value, message: 'is empty' })
      }
    }),
)

/**
 * The filters of the listing, which the folders are counted under too
 * (architecture.md, section 9). Across two filters a document must meet both;
 * within a filter sent more than once, any of its values. The labels are the
 * exception: a document must have every label named, as a selector of
 * Kubernetes reads them.
 *
 * A route gives each of these its example, so they are exported one by one.
 */
export const listingParameters = {
  collection: anyOf(collectionAddress)
    .optional()
    .describe(
      'The address of a collection the document lives in, as applications/checkout. Sent more than once, any of them.',
    ),
  path: pathPrefix
    .optional()
    .describe(
      'A folder the document is under: its path starts with this. The documents of the folders below are listed too.',
    ),
  type: anyOf(z.enum(documentTypes))
    .optional()
    .describe(
      'The type of the document, as its header names it. Sent more than once, any of them.',
    ),
  status: anyOf(z.enum(statuses))
    .optional()
    .describe('The status of the document. Sent more than once, any of them.'),
  stage: anyOf(z.enum(stages))
    .optional()
    .describe(
      'The stage of the document. Sent more than once, any of them. A document that has no stage is listed under none.',
    ),
  owner: anyOf(slug)
    .optional()
    .describe('An owner of the document. Sent more than once, any of them.'),
  tag: anyOf(tag)
    .optional()
    .describe('A tag of the document. Sent more than once, a document with any of them.'),
  label: anyOf(labelSelector)
    .optional()
    .describe(
      'A label the document has, as key=value: team=payments. Sent more than once, a document with every one of them.',
    ),
  classification: anyOf(z.enum(classifications))
    .optional()
    .describe('The classification of the document. Sent more than once, any of them.'),
  milestone: anyOf(
    storable(
      z
        .string()
        .min(1, 'is empty')
        // A milestone that is blank is empty, as the header refuses it. A check and not a trim: a schema that changes what it reads loses its example (anyOf). The issue carries `continue`, as the checks of a length do: a branch of a union hands its own issue over only when none of them aborts, and without it the second value of a filter was refused in the words of the union and not at its place.
        .check((ctx) => {
          // The check runs after the length whether or not it reported, and says nothing then.
          if (ctx.issues.length === 0 && ctx.value.trim() === '') {
            ctx.issues.push({
              code: 'custom',
              input: ctx.value,
              message: 'is empty',
              continue: true,
            })
          }
        })
        .max(MAX_MILESTONE_LENGTH, `is longer than ${MAX_MILESTONE_LENGTH} characters`),
    ),
  )
    .optional()
    .describe(
      'The milestone of the document, as its header writes it. Sent more than once, any of them.',
    ),
  updated_after: dayOrTime
    .optional()
    .describe(
      'The document was updated at this time or after it. A day counts from its midnight in UTC.',
    ),
  updated_before: dayOrTime
    .optional()
    .describe('The document was updated before this time. A day stops at its midnight in UTC.'),
  q: textMatch
    .optional()
    .describe('Text that appears in the title or the summary of the document, whatever the case.'),
  include_deleted: flag
    .optional()
    .describe(
      'true to list the documents that are deleted too, with the time of their deletion. A caller needs the docs:delete scope.',
    ),
  only_deleted: flag
    .optional()
    .describe('true to list only the documents that are deleted. It needs include_deleted=true.'),
} as const

/** The names of the filters, for an example of each. */
export type ListingParameter = keyof typeof listingParameters

// ---- The order ----

/**
 * The fields a list is sorted by: the four of FR-L3, `path`, and the three the
 * table of the portal sorts by (ui.md, section 6.3).
 */
export const listingSortFields = [
  'updated',
  'created',
  'title',
  'milestone',
  'path',
  'type',
  'status',
  'stage',
] as const
export type ListingSortField = (typeof listingSortFields)[number]

export const sortDirections = ['asc', 'desc'] as const
export type SortDirection = (typeof sortDirections)[number]

const FIELDS: ReadonlySet<string> = new Set(listingSortFields)

/** Whether a field is listed the newest first when its direction is left out. */
const NEWEST_FIRST: ReadonlySet<string> = new Set(['updated', 'created'])

/** How a list is ordered. */
export interface ListingSort {
  readonly field: ListingSortField
  readonly direction: SortDirection
}

/** The order as a client writes it: `title:asc`. Without a direction, the newest first for the two times and ascending for the rest. */
export const sortParameter = z
  .string()
  .check((ctx) => {
    if (sortIn(ctx.value) === undefined) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message: `is not a field a list sorts by, with its direction. Write one of ${listingSortFields.join(', ')}, followed by :asc or :desc, as title:asc`,
      })
    }
  })
  .describe(
    `The field to sort by and its direction, as updated:desc or title:asc. The fields are ${listingSortFields.join(', ')}. Without a direction, the newest first for updated and created, and ascending for the rest; updated:desc when the parameter is left out. Documents that are equal are ordered by their id.`,
  )

/** The order a parameter names; `undefined` when it names none. The default when nothing is sent. */
export function sortIn(value: string | undefined): ListingSort | undefined {
  const text = value ?? 'updated:desc'
  const separator = text.indexOf(':')
  const field = separator === -1 ? text : text.slice(0, separator)
  if (!FIELDS.has(field)) return undefined
  const direction =
    separator === -1 ? (NEWEST_FIRST.has(field) ? 'desc' : 'asc') : text.slice(separator + 1)
  return direction === 'asc' || direction === 'desc'
    ? { field: field as ListingSortField, direction }
    : undefined
}

/** How an order is written in a request and in a cursor: `updated:desc`. */
export function spelled(sort: ListingSort): string {
  return `${sort.field}:${sort.direction}`
}

/**
 * How each field is compared. By bytes, so that the order is the same under
 * every collation of the database, as the list of collections is (section 9.1);
 * `title` and `milestone` without regard to the case of their letters, since
 * people write them. A document that has no `milestone`, or no `stage`, comes
 * last, whatever the direction.
 */
export const sortKeys: Record<
  ListingSortField,
  { readonly time: boolean; readonly nullable: boolean; readonly foldCase: boolean }
> = {
  updated: { time: true, nullable: false, foldCase: false },
  created: { time: true, nullable: false, foldCase: false },
  title: { time: false, nullable: false, foldCase: true },
  milestone: { time: false, nullable: true, foldCase: true },
  path: { time: false, nullable: false, foldCase: false },
  type: { time: false, nullable: false, foldCase: false },
  status: { time: false, nullable: false, foldCase: false },
  stage: { time: false, nullable: true, foldCase: false },
}

// ---- The cursor ----

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The most a cursor may be long: a page that ends with a document of the longest path. */
export const MAX_CURSOR_LENGTH = 4096

/**
 * Where a page ended: the value of the sorted field in the last document of
 * the page, and the id of that document (architecture.md, section 9: keyset
 * pagination). `key` is `null` when that document has no milestone, or no stage.
 */
export interface ListingPosition {
  readonly key: string | null
  readonly id: string
}

export const NOT_A_CURSOR =
  'is not a cursor this service gave. Send the next_cursor of an answer as it is'

/** The cursor that names where a page ended: the last document of the page, in the order of the request. */
export function cursorAfter(sort: ListingSort, last: SortableDocument, id: string): string {
  return cursorOf({ sort: spelled(sort), key: sortKeyOf(last, sort.field), id })
}

/** A time as `toISOString()` writes it: four digits of the year, the millisecond, and UTC. */
const TIME_OF_A_CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/**
 * Whether the key of a cursor is a time as the service writes one: to the
 * millisecond and in UTC, as `toISOString()` writes it. Every time of a
 * document is a `Date` of JavaScript that the service set, so the key of a
 * cursor the service gave is always of this form, and no other is read as a
 * time. Zod reads more as a time than the store keeps, and a key it read
 * reached the store: an offset beyond 15:59 and the year 0000 were a 500
 * (found in the review of R1.7).
 */
export function timeOfACursor(key: string): boolean {
  if (!TIME_OF_A_CURSOR.test(key) || key.startsWith('0000')) return false
  const time = new Date(key)
  return !Number.isNaN(time.getTime()) && time.toISOString() === key
}

/**
 * Where a cursor says a page ended, for the order of the request; `undefined`
 * when it is no cursor of this service, or one made for another order. A
 * cursor is the client's to send back, so it is read as anything a client
 * could write: a value the store could not compare would be a 500.
 */
export function positionIn(cursor: string, sort: ListingSort): ListingPosition | undefined {
  const value = valueInCursor(cursor)
  if (value === undefined || value.sort !== spelled(sort)) return undefined
  const { key, id } = value
  if (typeof id !== 'string' || !UUID.test(id)) return undefined
  const where: ListingPosition = { key: null, id: id.toLowerCase() }
  if (key === null) return sortKeys[sort.field].nullable ? where : undefined
  // Text is compared with a column, so it must be what a column can hold: a null character was a 500 too.
  if (typeof key !== 'string' || key.length > MAX_CURSOR_LENGTH || unstorable(key) !== undefined) {
    return undefined
  }
  if (sortKeys[sort.field].time && !timeOfACursor(key)) return undefined
  return { key, id: where.id }
}

// ---- What the service is asked ----

/** What becomes of the documents that are deleted (FR-L6). */
export type DeletedFilter = 'exclude' | 'include' | 'only'

/** The filters, read: each as the service compares it. */
export interface ListingFilter {
  /** The addresses of the collections the document may live in. */
  readonly collections?: readonly string[]
  /** A folder, without the slash at either end. */
  readonly path?: string
  readonly types?: readonly DocumentType[]
  readonly statuses?: readonly Status[]
  readonly stages?: readonly Stage[]
  readonly owners?: readonly string[]
  readonly tags?: readonly string[]
  /** One object per label named. The document must have them all. */
  readonly labels?: readonly Record<string, string>[]
  readonly classifications?: readonly (typeof classifications)[number][]
  readonly milestones?: readonly string[]
  readonly updatedAfter?: Date
  readonly updatedBefore?: Date
  /** The text match on the title and the summary, without the spaces at its ends. */
  readonly text?: string
  readonly deleted: DeletedFilter
}

/** The filters as a query names them: each parameter as it was sent, and absent when it was not. */
export type ListingQueryShape = {
  readonly [K in ListingParameter]?: z.output<(typeof listingParameters)[K]>
}

/** What is wrong in the filters when two of them disagree; `undefined` when they agree. */
export function disagreementIn(query: {
  updated_after?: string
  updated_before?: string
  include_deleted?: string
  only_deleted?: string
}): { path: string[]; message: string } | undefined {
  if (query.only_deleted === 'true' && query.include_deleted !== 'true') {
    return {
      path: ['only_deleted'],
      message:
        'asks for the documents that are deleted, which are listed only with include_deleted=true, by a caller who may delete',
    }
  }
  if (
    query.updated_after !== undefined &&
    query.updated_before !== undefined &&
    new Date(query.updated_after) >= new Date(query.updated_before)
  ) {
    return {
      path: ['updated_before'],
      message:
        'is not after updated_after, so no document can be between them. The time before is left out of the range',
    }
  }
  return undefined
}

/** What a check of an object receives: the value read so far, and the issues it adds to. */
interface QueryContext {
  readonly value: unknown
  readonly issues: z.core.$ZodRawIssue[]
}

/** The check of a query of the listing: its filters must agree. */
export function filtersAgree(ctx: QueryContext): void {
  const fault = disagreementIn(ctx.value as Parameters<typeof disagreementIn>[0])
  if (fault === undefined) return
  ctx.issues.push({ code: 'custom', input: ctx.value, path: fault.path, message: fault.message })
}

/** The check of the query of the folders: a collection or a folder, and the folder inside the collection. */
export function folderAgrees(ctx: QueryContext): void {
  const { collection, path } = ctx.value as { collection?: string; path?: string }
  const folder = path === undefined ? undefined : prefixIn(path)
  if (collection === undefined && folder === undefined) {
    ctx.issues.push({
      code: 'custom',
      input: ctx.value,
      message:
        'names no folder. Send collection for the folders of a collection, or path for those of a folder',
    })
    return
  }
  if (
    collection !== undefined &&
    folder !== undefined &&
    folder !== collection &&
    !folder.startsWith(`${collection}/`)
  ) {
    ctx.issues.push({
      code: 'custom',
      input: path,
      path: ['path'],
      message: `is not in the collection ${collection}`,
    })
  }
}

const list = (sent: Sent | undefined): string[] | undefined =>
  Array.isArray(sent) ? [...sent] : sent === undefined ? undefined : [sent]

/** The filters of a query as the service compares them. */
export function listingFilterIn(query: ListingQueryShape): ListingFilter {
  const collections = list(query.collection)
  const label = list(query.label)
  const named =
    label?.map((one) => {
      const separator = one.indexOf('=')
      return { [one.slice(0, separator)]: one.slice(separator + 1) }
    }) ?? []
  return {
    ...(collections === undefined ? {} : { collections }),
    ...(query.path === undefined ? {} : { path: prefixIn(query.path) }),
    ...(query.type === undefined ? {} : { types: list(query.type) as DocumentType[] }),
    ...(query.status === undefined ? {} : { statuses: list(query.status) as Status[] }),
    ...(query.stage === undefined ? {} : { stages: list(query.stage) as Stage[] }),
    ...(query.owner === undefined ? {} : { owners: list(query.owner) }),
    ...(query.tag === undefined ? {} : { tags: list(query.tag) }),
    ...(label === undefined ? {} : { labels: named }),
    ...(query.classification === undefined
      ? {}
      : { classifications: list(query.classification) as (typeof classifications)[number][] }),
    ...(query.milestone === undefined ? {} : { milestones: list(query.milestone) }),
    ...(query.updated_after === undefined ? {} : { updatedAfter: new Date(query.updated_after) }),
    ...(query.updated_before === undefined
      ? {}
      : { updatedBefore: new Date(query.updated_before) }),
    ...(query.q === undefined ? {} : { text: query.q.trim() }),
    deleted:
      query.only_deleted === 'true'
        ? 'only'
        : query.include_deleted === 'true'
          ? 'include'
          : 'exclude',
  }
}

/** A page of the listing as the service is asked for it. */
export interface ListingRequest {
  readonly filter: ListingFilter
  readonly sort: ListingSort
  readonly limit: number
  readonly cursor?: string
  /** Whether the answer says how many documents the filters match. */
  readonly count: boolean
}

/** A document as a list shows it: the document, with the time of its deletion. */
export type ListedDocument = DocumentView & { readonly deleted_at: string | null }

/** One page of the listing. */
export interface ListedDocuments {
  readonly documents: readonly ListedDocument[]
  /** The cursor of the page after; `null` after the last. */
  readonly next_cursor: string | null
  /** How many documents the filters match, when it was asked for; `null` otherwise. */
  readonly count: number | null
}

/** The folders under a prefix, as the service is asked for them. */
export interface FoldersRequest {
  /** The folder, without the slash at either end: the path asked for, or the collection. */
  readonly prefix: string
  readonly filter: ListingFilter
}

/** A folder of the answer, with the number of documents under it. */
export interface ListedFolder {
  readonly path: string
  readonly count: number
}

/** The folders directly under a folder, or under a collection. */
export interface FolderList {
  readonly path: string
  readonly folders: readonly ListedFolder[]
}

// ---- The queries ----

/** How many documents a page holds unless a client asks for fewer or more. */
export const limitParameter = z.coerce
  .number()
  .int('must be a whole number')
  .min(1, 'must be 1 or more')
  .max(MAX_PAGE_SIZE, `may be at most ${MAX_PAGE_SIZE}`)
  .optional()
  .describe(
    `How many documents to return. ${DEFAULT_PAGE_SIZE} when left out; ${MAX_PAGE_SIZE} at most.`,
  )

export const cursorParameter = z
  .string()
  .min(1, 'is empty')
  .max(MAX_CURSOR_LENGTH, `is longer than ${MAX_CURSOR_LENGTH} characters`)
  .optional()
  .describe(
    'Where a page ended, as the answer gave it in next_cursor. The next page starts after the last document of that one, in the same order. A first page sends none.',
  )

/** Everything `GET /v1/documents` reads. A parameter it does not name is refused. */
export const listDocumentsQuery = z
  .strictObject({
    ...listingParameters,
    sort: sortParameter.optional(),
    limit: limitParameter,
    cursor: cursorParameter,
    count: flag
      .optional()
      .describe(
        'true for the answer to say how many documents the filters match, on this page and all the others.',
      ),
  })
  .check(filtersAgree)
  .meta({ ref: 'ListDocumentsQuery' })

export type ListDocumentsQuery = z.output<typeof listDocumentsQuery>

/** The collection, as the query of the folders names it: one, where the listing may name several. */
const oneCollection = collectionAddress
  .optional()
  .describe(
    'The collection whose folders are listed: the address of a collection, as applications/checkout.',
  )

/** The folder as the query of the folders names it: the one whose subfolders are listed. */
const folderParameter = pathPrefix
  .optional()
  .describe(
    'The folder whose subfolders are listed. It must be the collection, or a folder under it: applications/checkout, or applications/checkout/prd.',
  )

/** Everything `GET /v1/documents/folders` reads: the filters of the listing, a collection, and a folder under it. */
export const listFoldersQuery = z
  .strictObject({
    collection: oneCollection,
    path: folderParameter,
    type: listingParameters.type,
    status: listingParameters.status,
    stage: listingParameters.stage,
    owner: listingParameters.owner,
    tag: listingParameters.tag,
    label: listingParameters.label,
    classification: listingParameters.classification,
    milestone: listingParameters.milestone,
    updated_after: listingParameters.updated_after,
    updated_before: listingParameters.updated_before,
    q: listingParameters.q,
    include_deleted: listingParameters.include_deleted,
    only_deleted: listingParameters.only_deleted,
  })
  .check(filtersAgree)
  .check(folderAgrees)
  .meta({ ref: 'ListFoldersQuery' })

export type ListFoldersQuery = z.output<typeof listFoldersQuery>

/** Whether a parameter of a query may be sent more than once: it is a filter that reads a list. */
function takesSeveral(schema: { _zod: { def: { type: string } } }): boolean {
  let current: { _zod: { def: { type: string } } } | undefined = schema
  const inner = () =>
    current?._zod.def as
      | {
          type: string
          innerType?: { _zod: { def: { type: string } } }
          options?: { _zod: { def: { type: string } } }[]
        }
      | undefined
  while (current !== undefined && inner()?.type === 'optional') current = inner()?.innerType
  if (current === undefined || inner()?.type !== 'union') return false
  return (inner()?.options ?? []).some((option) => option._zod.def.type === 'array')
}

type AnySchema = { _zod: { def: { type: string } } }

export const repeatedIn = (query: { shape: object }): readonly string[] =>
  Object.entries(query.shape)
    .filter(([, shape]) => takesSeveral(shape as AnySchema))
    .map(([name]) => name)

/**
 * The parameters of `GET /v1/documents` a client may send more than once;
 * every other one is read once. Read from the query itself, so that the two
 * cannot disagree.
 */
export const listingMayRepeat: readonly string[] = repeatedIn(listDocumentsQuery)

/** The same for `GET /v1/documents/folders`, where the collection is one. */
export const foldersMayRepeat: readonly string[] = repeatedIn(listFoldersQuery)

/** The folder whose subfolders are listed: the path asked for, or the collection. */
export function folderIn(query: ListFoldersQuery): string {
  return query.path === undefined ? (query.collection as string) : prefixIn(query.path)
}

/** The examples of the parameters of a query of the listing, one for each parameter the reference is to show one for. */
export type ListingExamples = Partial<Record<keyof typeof listDocumentsQuery.shape, unknown>>
export type FoldersExamples = Partial<Record<keyof typeof listFoldersQuery.shape, unknown>>

/**
 * A query as a route validates it: the same query, with an example beside each
 * parameter `examples` names, which the reference shows and a test sends.
 *
 * Zod lets an object that carries checks grow only through `safeExtend`, which
 * leaves the checks behind, so they are given again. An example changes
 * nothing in what the query reads, and a route that took its example from
 * here cannot drift from the query: forget a parameter, or a rule that spans
 * two of them.
 */
export function showing<Q extends z.ZodObject<z.ZodRawShape>>(
  query: Q,
  examples: Partial<Record<keyof Q['shape'], unknown>>,
  checks: readonly ((ctx: QueryContext) => void)[],
): Q {
  const shape = Object.fromEntries(
    Object.entries(query.shape).map(([name, schema]) => [
      name,
      Object.hasOwn(examples, name)
        ? requestExample(schema as z.ZodType, examples[name as keyof typeof examples])
        : schema,
    ]),
  ) as Q['shape']
  return query.safeExtend(shape).check(...checks) as unknown as Q
}

/** `GET /v1/documents` as a route validates it, with an example on each parameter. */
export const listDocumentsQueryShowing = (examples: ListingExamples) =>
  showing(listDocumentsQuery, examples, [filtersAgree])

/** `GET /v1/documents/folders` as a route validates it, with an example on each parameter. */
export const listFoldersQueryShowing = (examples: FoldersExamples) =>
  showing(listFoldersQuery, examples, [filtersAgree, folderAgrees])

// ---- The answers ----

/** A document as a list shows it (FR-L6): the document, with the time of its deletion when it is deleted. */
export const listedDocumentSchema = z
  .intersection(
    documentSchema,
    z.object({
      deleted_at: z.iso
        .datetime()
        .nullable()
        .describe('When the document was deleted. Null while it is not.'),
    }),
  )
  .meta({ ref: 'ListedDocument' })

/** One page of documents (FR-L4). */
export const documentListSchema = z
  .object({
    documents: z
      .array(listedDocumentSchema)
      .describe('The documents of this page, in the order asked for.'),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        'What to send as cursor for the page after, when more documents follow. Null after the last.',
      ),
    count: z
      .number()
      .int()
      .nullable()
      .describe(
        'How many documents the filters match, on this page and all the others. Null unless count=true was sent.',
      ),
  })
  .meta({ ref: 'DocumentList' })

/** A folder and the number of documents under it (FR-L7). */
export const listedFolderSchema = z
  .object({
    path: z
      .string()
      .describe('The folder, as the path of a document writes it: applications/checkout/prd.'),
    count: z
      .number()
      .int()
      .describe('How many documents are under the folder, those in the folders below included.'),
  })
  .meta({ ref: 'ListedFolder' })

/** The folders directly under a folder, or under a collection (FR-L7). */
export const folderListSchema = z
  .object({
    path: z
      .string()
      .describe('The folder whose subfolders are listed: the path asked for, or the collection.'),
    folders: z
      .array(listedFolderSchema)
      .describe(
        'The folders directly under it, ordered by their bytes. A folder with no document under it is not listed.',
      ),
  })
  .meta({ ref: 'FolderList' })

// ---- Comparing, for a list kept in memory ----

/** The parts of a document that the order reads. */
export interface SortableDocument {
  readonly path: string
  readonly created_at: string
  readonly updated_at: string
  readonly header: {
    readonly title: string
    readonly type: string
    readonly status: string
    readonly stage?: string | null
    readonly milestone?: string | null
  }
}

/** The value a field of the order has for a document: what two documents are compared by, and what a cursor names. */
export function sortKeyOf(document: SortableDocument, field: ListingSortField): string | null {
  switch (field) {
    case 'updated':
      return document.updated_at
    case 'created':
      return document.created_at
    case 'title':
      return document.header.title
    case 'milestone':
      return document.header.milestone ?? null
    case 'path':
      return document.path
    case 'type':
      return document.header.type
    case 'status':
      return document.header.status
    case 'stage':
      return document.header.stage ?? null
  }
}

/** The place a document has in an order: what a page ends with when it is its last. */
export function positionAfter(
  sort: ListingSort,
  document: SortableDocument,
  id: string,
): ListingPosition {
  return { key: sortKeyOf(document, sort.field), id }
}

/** How two values of a field compare in the order: below zero when the first comes first. Text is compared by its units, which for ASCII is by its bytes. */
function compareKeys(
  rule: { readonly time: boolean; readonly foldCase: boolean },
  left: string,
  right: string,
): number {
  const a = rule.time ? Date.parse(left) : rule.foldCase ? left.toLowerCase() : left
  const b = rule.time ? Date.parse(right) : rule.foldCase ? right.toLowerCase() : right
  return a < b ? -1 : a > b ? 1 : 0
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Whether `document` comes after the place a cursor names, in the order of a
 * request. This is the rule the store applies, written once more for a list
 * kept in memory (the stand-in of the tests), which the integration tests hold
 * to the store.
 */
export function comesAfter(
  sort: ListingSort,
  document: SortableDocument,
  id: string,
  position: ListingPosition,
): boolean {
  const rule = sortKeys[sort.field]
  const sign = sort.direction === 'asc' ? 1 : -1
  const afterId = sign * compareIds(id, position.id) > 0
  const key = sortKeyOf(document, sort.field)
  // Documents without a milestone, or without a stage, come last, ordered by their id.
  if (position.key === null) return key === null && afterId
  if (key === null) return true
  const byKey = sign * compareKeys(rule, key, position.key)
  return byKey > 0 || (byKey === 0 && afterId)
}

/**
 * How two documents are ordered, for a list kept in memory: below zero when
 * the first comes first.
 */
export function compareUnder(
  sort: ListingSort,
  left: SortableDocument,
  leftId: string,
  right: SortableDocument,
  rightId: string,
): number {
  const position = positionAfter(sort, right, rightId)
  if (comesAfter(sort, left, leftId, position)) return 1
  return comesAfter(sort, right, rightId, positionAfter(sort, left, leftId)) ? -1 : 0
}
