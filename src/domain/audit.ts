import { z } from 'zod'
import { cursorOf, valueInCursor } from './cursor'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './documents'
import { anyOf, dayOrTime, repeatedIn, showing } from './listing'
import { storable } from './text'

/**
 * The audit log as administrators read it (prd.md, FR-U3 and FR-U4;
 * architecture.md, section 9.8): the actions the service records, what
 * `GET /v1/audit` is asked, how its answer looks, and the rule of its cursor,
 * which the service and the stand-in of the tests both apply. Like the schemas
 * of a document, these depend on nothing but Zod.
 */

// ---- The actions ----

/**
 * Every action the audit log records. Each write of the service names one of
 * these, and the type of an event's action is this list: an action written
 * that is not here does not compile. The reference lists them, so a client
 * reads from it what it may ask for.
 */
export const auditActions = [
  'collection.created',
  'collection.updated',
  'collection.archived',
  'client.created',
  'client.revoked',
  'document.created',
  'document.updated',
  'document.moved',
  'document.reverted',
  'document.deleted',
  'document.restored',
  'document.approval_refused',
  'asset.created',
  'asset.updated',
  'asset.renamed',
  'asset.deleted',
  'asset.restored',
  'job.retried',
] as const
export type AuditAction = (typeof auditActions)[number]

// ---- What the API shows ----

/** One event as the API shows it: a row of the audit log. */
export const auditEventSchema = z
  .object({
    id: z.string().uuid().describe('The identifier of the event.'),
    ts: z.iso
      .datetime()
      .describe(
        'When it happened, by the clock of the database: the moment the write that made the event began.',
      ),
    client_id: z
      .string()
      .uuid()
      .nullable()
      .describe('The service client that acted. Null for a human account, which has none.'),
    actor: z.string().describe('The name of the account or of the service client that acted.'),
    action: z.enum(auditActions).describe('What was done.'),
    document_id: z
      .string()
      .uuid()
      .nullable()
      .describe(
        'The document the event is about. Null when it is about none: a collection, a client or a job.',
      ),
    revision: z
      .number()
      .int()
      .nullable()
      .describe(
        'The revision the document was at after the write. Null when the event is about no revision.',
      ),
    request_id: z
      .string()
      .describe(
        'The identifier of the request that made the event, as its answer carried in X-Request-Id.',
      ),
    detail: z
      .record(z.string(), z.unknown())
      .describe(
        'What the event says of itself, which depends on its action: the path of a document, the fields of its header that changed, a change of status as `status: { from, to }`, who approved and when, the name of an asset, the error a job died of.',
      ),
  })
  .meta({ ref: 'AuditEvent' })

export type AuditView = z.infer<typeof auditEventSchema>

/** One page of the audit log. */
export const auditListSchema = z
  .object({
    events: z.array(auditEventSchema).describe('The events of this page, the newest first.'),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        'What to send as cursor for the page after, when more events follow. Null after the last.',
      ),
  })
  .meta({ ref: 'AuditList' })

export interface AuditPage {
  readonly events: readonly AuditView[]
  /** The cursor of the page after; `null` after the last. */
  readonly next_cursor: string | null
}

// ---- The cursor ----

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A moment as the store keeps the time of an event and prints it: to the
 * microsecond, and in UTC.
 *
 * The time of an event is written by the clock of the database, which keeps
 * microseconds, where every other time of this API is set from JavaScript, to
 * the millisecond. A `Date` of JavaScript loses them. Measured on the store: of
 * 200 events inside one millisecond, a walk whose cursor named the time as a
 * `Date` keeps it showed 7, and one that named the time as the store keeps it
 * showed all 200, none twice. So a cursor carries the text the store gives.
 */
const STORED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

/** The most a cursor may be long: the time of an event and its identifier. */
export const MAX_AUDIT_CURSOR_LENGTH = 256

export const NOT_AN_AUDIT_CURSOR =
  'is not a cursor this service gave. Send the next_cursor of an answer as it is'

/** Where a page ended: the time of its last event as the store keeps it, and that event's identifier. */
export interface AuditPosition {
  readonly ts: string
  readonly id: string
}

/** The cursor that names where a page ended. Events are listed the newest first by their time, and those of one time by their identifier. */
export function auditCursorAfter(position: AuditPosition): string {
  return cursorOf({ ts: position.ts, id: position.id })
}

/**
 * Whether a text is a time as the store keeps one: six digits of the fraction,
 * a date and a time that are one, and not the year 0000, which the store does
 * not keep. The store is only asked to compare a text that passed this.
 */
export function storedTimeIn(text: string): boolean {
  if (!STORED_TIME.test(text) || text.startsWith('0000')) return false
  const time = new Date(text)
  return !Number.isNaN(time.getTime()) && time.toISOString().slice(0, 20) === text.slice(0, 20)
}

/**
 * Where a cursor says a page ended; `undefined` when it is no cursor of this
 * service. A cursor is the client's to send back, so it is read as anything a
 * client could write: a time the store could not compare would be a 500, and
 * one cut to the millisecond would skip the events that share the last
 * millisecond of the page before.
 */
export function auditPositionIn(cursor: string): AuditPosition | undefined {
  const value = valueInCursor(cursor)
  if (value === undefined) return undefined
  const { ts, id } = value
  if (typeof ts !== 'string' || !storedTimeIn(ts)) return undefined
  if (typeof id !== 'string' || !UUID.test(id)) return undefined
  return { ts, id: id.toLowerCase() }
}

// ---- What the service is asked ----

/** The filters, read: each as the service compares it. */
export interface AuditFilter {
  readonly documentId?: string
  readonly clientId?: string
  /** Any of the actors named. */
  readonly actors?: readonly string[]
  /** Any of the actions named. */
  readonly actions?: readonly AuditAction[]
  /** Inclusive lower bound, normalised to UTC microseconds (`YYYY-MM-DDTHH:MM:SS.UUUUUUZ`). */
  readonly from?: string
  /** Exclusive upper bound, normalised to UTC microseconds (`YYYY-MM-DDTHH:MM:SS.UUUUUUZ`). */
  readonly to?: string
}

const DAY_OR_TIME_PARTS =
  /^(\d{4,6})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2})))?$/

interface ExactInstant {
  /** Whole UTC seconds since the Unix epoch. */
  readonly seconds: bigint
  /** Fractional digits of the second with trailing zeros dropped, for exact comparison. */
  readonly fraction: string
}

/** Drops trailing zero digits in linear time (a `/0+$/` regex backtracks quadratically on long runs of zeros ending in a non-zero digit). */
function trimTrailingZeros(digits: string): string {
  let end = digits.length
  while (end > 0 && digits.charCodeAt(end - 1) === 48) end -= 1
  return end === digits.length ? digits : digits.slice(0, end)
}

/**
 * Parses a valid `dayOrTime` string (or a normalised `auditTimeIn` string,
 * including year `10000` when `9999-12-31T23:59:59.999999…Z` ceils upward)
 * into its exact UTC instant without passing through JavaScript `Date`'s
 * millisecond truncation.
 */
function exactInstantIn(text: string): ExactInstant {
  const match = DAY_OR_TIME_PARTS.exec(text)
  if (match === null) {
    throw new Error(`Not a day or an ISO-8601 timestamp with offset: ${JSON.stringify(text)}`)
  }
  const [
    ,
    year = '',
    month = '',
    day = '',
    hour = '00',
    minute = '00',
    second = '00',
    rawFraction = '',
    zone,
    sign,
    offHour,
    offMinute,
  ] = match
  // Parse the calendar date/time as UTC (Date.UTC maps 0001 to 1901; ES expanded years > 4 digits take a leading `+` and 6 digits).
  const isoYear = year.length === 4 ? year : `+${year.padStart(6, '0')}`
  const baseMs = Date.parse(`${isoYear}-${month}-${day}T${hour}:${minute}:${second}Z`)
  if (Number.isNaN(baseMs)) {
    throw new Error(`Not a valid calendar instant: ${JSON.stringify(text)}`)
  }
  let offsetSeconds = 0n
  if (zone !== undefined && zone !== 'Z') {
    const minutes = BigInt(Number(offHour) * 60 + Number(offMinute))
    offsetSeconds = (sign === '+' ? 1n : -1n) * minutes * 60n
  }
  return {
    seconds: BigInt(baseMs / 1000) - offsetSeconds,
    fraction: trimTrailingZeros(rawFraction),
  }
}

function compareInstants(left: ExactInstant, right: ExactInstant): number {
  if (left.seconds !== right.seconds) return left.seconds < right.seconds ? -1 : 1
  return left.fraction < right.fraction ? -1 : left.fraction > right.fraction ? 1 : 0
}

/**
 * Converts a valid `dayOrTime` string to an integer number of UTC microseconds
 * since the Unix epoch, rounding sub-microsecond digits upward. Because
 * `audit_events.ts` holds whole microseconds, both `ts >= x` and `ts < x` are
 * exact against `ceil(x)` in microseconds.
 */
export function auditMicrosIn(text: string): bigint {
  const { seconds, fraction } = exactInstantIn(text)
  const micros = BigInt(fraction.slice(0, 6).padEnd(6, '0'))
  // Trailing zeros are already dropped, so any digit past position 6 is non-zero.
  return seconds * 1_000_000n + micros + (fraction.length > 6 ? 1n : 0n)
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0')

/**
 * Formats a valid `dayOrTime` string as a UTC microsecond timestamp
 * (`YYYY-MM-DDTHH:MM:SS.UUUUUUZ`) for PostgreSQL `timestamptz` comparison.
 * Keeps microsecond bounds exact and normalises offsets (including those beyond
 * ±15:59) to UTC so they never fail PostgreSQL's timezone parser.
 */
export function auditTimeIn(text: string): string {
  const totalMicros = auditMicrosIn(text)
  const rem = ((totalMicros % 1_000_000n) + 1_000_000n) % 1_000_000n
  const wholeSeconds = (totalMicros - rem) / 1_000_000n
  const date = new Date(Number(wholeSeconds) * 1000)
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}` +
    `T${pad(date.getUTCHours(), 2)}:${pad(date.getUTCMinutes(), 2)}:${pad(date.getUTCSeconds(), 2)}` +
    `.${pad(Number(rem), 6)}Z`
  )
}

export interface AuditListRequest {
  readonly filter: AuditFilter
  /** The cursor of the page before, as the answer gave it. */
  readonly cursor?: string
  /** How many events a page holds; the default of the service when left out. */
  readonly limit?: number
}

// ---- The query parameters ----

const identifier = z.string().uuid('must be a UUID')

/** The most an actor may be long as a filter names it: the name of an account or of a client, or that of a client made by a script. */
export const MAX_ACTOR_LENGTH = 128

/**
 * The name of an actor as the log keeps it. It is no slug on purpose: the
 * script that makes the first client records the person at the keyboard as
 * `cli:` and the name of their account of the operating system, which a slug
 * refuses. A filter by actor that could not name them would leave out the
 * making of every client. So any text the store keeps is read, and a name
 * that matches nothing answers an empty page.
 */
const actorName = storable(
  z
    .string()
    .min(1, 'is empty')
    .max(MAX_ACTOR_LENGTH, `is longer than ${MAX_ACTOR_LENGTH} characters`),
)

/**
 * The filters of the audit log. Across two filters an event must meet both;
 * within a filter sent more than once, any of its values.
 *
 * A route gives each of these its example, so they are exported one by one.
 */
export const auditParameters = {
  document: identifier
    .optional()
    .describe(
      'Only the events about one document, by its id: its activity, with its deletions and its restorations.',
    ),
  client: identifier
    .optional()
    .describe(
      'Only the events of one service client, by its id. A human account has no client: name it in actor.',
    ),
  actor: anyOf(actorName)
    .optional()
    .describe(
      'Only the events of the account or of the service client with this name, as an event shows it. Sent more than once, any of them.',
    ),
  action: anyOf(z.enum(auditActions))
    .optional()
    .describe('Only the events of this kind. Sent more than once, any of them.'),
  from: dayOrTime
    .optional()
    .describe('Events at this time or after it. A day counts from its midnight in UTC.'),
  to: dayOrTime
    .optional()
    .describe(
      'Events before this time, which is left out of the range. A day stops at its midnight in UTC.',
    ),
} as const

/** The names of the filters, for an example of each. */
export type AuditParameter = keyof typeof auditParameters

/** What is wrong in the filters when two of them disagree; `undefined` when they agree. */
export function auditDisagreementIn(query: {
  from?: string
  to?: string
}): { path: string[]; message: string } | undefined {
  if (
    query.from !== undefined &&
    query.to !== undefined &&
    compareInstants(exactInstantIn(query.to), exactInstantIn(query.from)) <= 0
  ) {
    return {
      path: ['to'],
      message:
        'is not after from, so no event can be between them. The time in to is left out of the range',
    }
  }
  return undefined
}

/** What a check of an object receives: the value read so far, and the issues it adds to. */
interface QueryContext {
  readonly value: unknown
  readonly issues: z.core.$ZodRawIssue[]
}

/** The check of the query of the audit log: its times must agree. */
export function auditAgrees(ctx: QueryContext): void {
  const fault = auditDisagreementIn(ctx.value as Parameters<typeof auditDisagreementIn>[0])
  if (fault === undefined) return
  ctx.issues.push({ code: 'custom', input: ctx.value, path: fault.path, message: fault.message })
}

const list = (sent: string | string[] | undefined): string[] | undefined =>
  Array.isArray(sent) ? [...sent] : sent === undefined ? undefined : [sent]

/** The filters of a query as the service compares them. */
export function auditFilterIn(query: {
  document?: string
  client?: string
  actor?: string | string[]
  action?: string | string[]
  from?: string
  to?: string
}): AuditFilter {
  const actors = list(query.actor)
  const actions = list(query.action)
  return {
    ...(query.document === undefined ? {} : { documentId: query.document }),
    ...(query.client === undefined ? {} : { clientId: query.client }),
    ...(actors === undefined ? {} : { actors }),
    ...(actions === undefined ? {} : { actions: actions as AuditAction[] }),
    ...(query.from === undefined ? {} : { from: auditTimeIn(query.from) }),
    ...(query.to === undefined ? {} : { to: auditTimeIn(query.to) }),
  }
}

/** Everything `GET /v1/audit` reads. A parameter it does not name is refused. */
export const listAuditQuery = z
  .strictObject({
    ...auditParameters,
    limit: z.coerce
      .number()
      .int('must be a whole number')
      .min(1, 'must be 1 or more')
      .max(MAX_PAGE_SIZE, `may be at most ${MAX_PAGE_SIZE}`)
      .optional()
      .describe(
        `How many events to return. ${DEFAULT_PAGE_SIZE} when left out; ${MAX_PAGE_SIZE} at most.`,
      ),
    cursor: z
      .string()
      .min(1, 'is empty')
      .max(MAX_AUDIT_CURSOR_LENGTH, `is longer than ${MAX_AUDIT_CURSOR_LENGTH} characters`)
      .optional()
      .describe(
        'Where a page ended, as the answer gave it in next_cursor. The next page starts after the last event of that one. A first page sends none.',
      ),
  })
  .check(auditAgrees)
  .meta({ ref: 'ListAuditQuery' })

export type ListAuditQuery = z.output<typeof listAuditQuery>

/** The parameters of `GET /v1/audit` a client may send more than once; every other one is read once. Read from the query itself, so that the two cannot disagree. */
export const auditMayRepeat: readonly string[] = repeatedIn(listAuditQuery)

/** The examples of the parameters of the query, one for each parameter the reference is to show one for. */
export type AuditExamples = Partial<Record<keyof typeof listAuditQuery.shape, unknown>>

/** `GET /v1/audit` as a route validates it: the same query, with an example beside each parameter `examples` names, which the reference shows and a test sends. */
export const listAuditQueryShowing = (examples: AuditExamples) =>
  showing(listAuditQuery, examples, [auditAgrees])
