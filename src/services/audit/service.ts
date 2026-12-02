import {
  type AuditListRequest,
  type AuditPage,
  type AuditPosition,
  auditCursorAfter,
  auditPositionIn,
  NOT_AN_AUDIT_CURSOR,
} from '../../domain/audit'
import { DEFAULT_PAGE_SIZE } from '../../domain/documents'
import { problems } from '../../domain/problems'
import { type AuditEventRecord, listAuditEvents } from '../../storage/db/audit'
import type { Database } from '../../storage/db/index'

/**
 * The audit log as administrators read it (prd.md, FR-U4; architecture.md,
 * section 9.8): the events that meet the filters of a request, one page of
 * them. The writes that make the events are in the services of each part.
 */

export interface AuditService {
  /**
   * A page of events, the newest first. A cursor this service did not give is
   * a 400 about `query.cursor`.
   */
  list(request: AuditListRequest): Promise<AuditPage>
}

export interface AuditDependencies {
  database: Database
}

function toView(record: AuditEventRecord) {
  return {
    id: record.id,
    // To the millisecond, as every time of this API is written. The cursor of the page after names the time as the store keeps it.
    ts: record.ts.toISOString(),
    client_id: record.clientId,
    actor: record.actor,
    action: record.action,
    document_id: record.documentId,
    revision: record.revision,
    request_id: record.requestId,
    detail: record.detail,
  }
}

export function createAuditService(deps: AuditDependencies): AuditService {
  return {
    async list(request: AuditListRequest): Promise<AuditPage> {
      const before = request.cursor === undefined ? undefined : auditPositionIn(request.cursor)
      if (request.cursor !== undefined && before === undefined) {
        throw problems.requestValidation([{ path: 'query.cursor', message: NOT_AN_AUDIT_CURSOR }])
      }
      const limit = request.limit ?? DEFAULT_PAGE_SIZE
      const position: AuditPosition | undefined = before
      // One event more than the page holds says whether another page follows, and is not returned.
      const rows = await listAuditEvents(deps.database.db, {
        where: request.filter,
        ...(position === undefined ? {} : { position }),
        limit: limit + 1,
      })
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        events: page.map(toView),
        next_cursor:
          rows.length > limit && last !== undefined
            ? auditCursorAfter({ ts: last.stored, id: last.id })
            : null,
      }
    },
  }
}
