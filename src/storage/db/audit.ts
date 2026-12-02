import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import type { AuditAction, AuditFilter, AuditPosition } from '../../domain/audit'
import type { Principal } from '../../domain/auth/principal'
import { newId } from '../../domain/ids'
import type { Executor } from './index'
import { type AuditDetail, auditEvents } from './schema'

export interface AuditEventInput {
  /** The service client that acted. Absent for a human account. */
  clientId?: string
  /** The name of the account or of the client. */
  actor: string
  /** What was done. One of the actions the audit log records, which the type of this field keeps to the list. */
  action: AuditAction
  documentId?: string
  revision?: number
  requestId: string
  detail?: AuditDetail
}

/** The columns every audit event shares, from the principal that acted (FR-U3). */
export function auditEventFrom(
  by: Principal,
  requestId: string,
  action: AuditAction,
  detail: AuditDetail,
): AuditEventInput {
  return {
    clientId: by.kind === 'service' ? by.clientId : undefined,
    actor: by.name,
    action,
    requestId,
    detail,
  }
}

/** Appends one event. Audit events are never changed or removed. */
export async function recordAuditEvent(db: Executor, event: AuditEventInput): Promise<void> {
  await db.insert(auditEvents).values({
    id: newId(),
    clientId: event.clientId,
    actor: event.actor,
    action: event.action,
    documentId: event.documentId,
    revision: event.revision,
    requestId: event.requestId,
    detail: event.detail ?? {},
  })
}

/**
 * The audit log in the store (R1.13; architecture.md, section 9.8): one page
 * of the events that meet the filters, the newest first.
 *
 * A statement is built apart from being run, so that a test can read its plan.
 */

/** What a page of the audit log asks. */
export interface AuditListPage {
  readonly where: AuditFilter
  /** The page starts after the event a cursor names; absent for a first page. */
  readonly position?: AuditPosition
  /** How many events the page holds, at most. */
  readonly limit: number
}

/**
 * The time of an event as the store keeps it and prints it: to the
 * microsecond, and in UTC. It is what the cursor of the page after names, for
 * a `Date` of JavaScript would cut it to the millisecond and the walk would
 * skip the events that share it (architecture.md, section 9.8).
 */
const storedTime = (): SQL<string> =>
  sql<string>`to_char(${auditEvents.ts} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

/** The conditions of the filters. `true` when there are none. */
export function auditConditions(where: AuditFilter): SQL {
  const conditions: SQL[] = []
  if (where.documentId !== undefined) conditions.push(eq(auditEvents.documentId, where.documentId))
  if (where.clientId !== undefined) conditions.push(eq(auditEvents.clientId, where.clientId))
  if (where.actors !== undefined) conditions.push(inArray(auditEvents.actor, [...where.actors]))
  if (where.actions !== undefined) {
    conditions.push(inArray(auditEvents.action, [...where.actions]))
  }
  if (where.from !== undefined)
    conditions.push(sql`${auditEvents.ts} >= ${where.from}::timestamptz`)
  if (where.to !== undefined) conditions.push(sql`${auditEvents.ts} < ${where.to}::timestamptz`)
  return and(...conditions) ?? sql`true`
}

/**
 * The events that come after the place a page ended: one comparison of the
 * time with the identifier behind it. The store reads the time of it as a
 * bound on the index, which is what makes a page cost no more than its size
 * whatever came before it (architecture.md, section 9.8).
 */
export function afterAuditPosition(position: AuditPosition): SQL {
  return sql`(row(${auditEvents.ts}, ${auditEvents.id}) < row(${position.ts}::timestamptz, ${position.id}::uuid))`
}

/** An event as the service reads it: what the API shows, and the time as the store keeps it. */
export interface AuditEventRecord {
  readonly id: string
  readonly ts: Date
  /** The same time as the store prints it, to the microsecond. A cursor names it. */
  readonly stored: string
  readonly clientId: string | null
  readonly actor: string
  readonly action: AuditAction
  readonly documentId: string | null
  readonly revision: number | null
  readonly requestId: string
  readonly detail: AuditDetail
}

/** The statement of one page of the audit log, the newest first: by time, and those of one time by identifier, so that no two events are equal. */
export function auditStatement(db: Executor, page: AuditListPage) {
  const conditions = auditConditions(page.where)
  return db
    .select({
      id: auditEvents.id,
      ts: auditEvents.ts,
      stored: storedTime(),
      clientId: auditEvents.clientId,
      actor: auditEvents.actor,
      action: auditEvents.action,
      documentId: auditEvents.documentId,
      revision: auditEvents.revision,
      requestId: auditEvents.requestId,
      detail: auditEvents.detail,
    })
    .from(auditEvents)
    .where(
      page.position === undefined ? conditions : and(conditions, afterAuditPosition(page.position)),
    )
    .orderBy(desc(auditEvents.ts), desc(auditEvents.id))
    .limit(page.limit)
}

/** One page of the audit log, in the order of the list. */
export async function listAuditEvents(
  db: Executor,
  page: AuditListPage,
): Promise<AuditEventRecord[]> {
  return (await auditStatement(db, page)).map((row) => ({
    ...row,
    action: row.action as AuditAction,
  }))
}
