import { newId } from '../../domain/ids'
import type { Executor } from './index'
import { type AuditDetail, auditEvents } from './schema'

export interface AuditEventInput {
  /** The service client that acted. Absent for a human account. */
  clientId?: string
  /** The name of the account or of the client. */
  actor: string
  action: string
  documentId?: string
  revision?: number
  requestId: string
  detail?: AuditDetail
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
