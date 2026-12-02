import {
  type AuditListRequest,
  type AuditView,
  auditCursorAfter,
  auditMicrosIn,
  auditPositionIn,
  auditTimeIn,
  NOT_AN_AUDIT_CURSOR,
} from '../../src/domain/audit'
import { DEFAULT_PAGE_SIZE } from '../../src/domain/documents'
import { problems } from '../../src/domain/problems'
import { EXAMPLES } from '../../src/routes/openapi'
import type { AuditService } from '../../src/services/audit/service'

/** An event as the stand-in holds it: what the API shows, and the time as the store would keep it. */
export interface FakeAuditEvent extends AuditView {
  readonly stored: string
}

export interface FakeAudit {
  service: AuditService
  /** The events the stand-in holds, in no order: the list orders them as the store does. */
  events: FakeAuditEvent[]
  /** Every list the stand-in was asked for. */
  calls: AuditListRequest[]
}

/** The events of the examples, each with the time the store would print for it. */
const ofExamples = EXAMPLES.auditList.answer.events.map((event) => ({
  ...event,
  stored: auditTimeIn(event.ts),
}))

/**
 * A stand-in for the audit service, which holds events in memory: the two of
 * the examples unless a test gives others. It applies the rules of the list as
 * the real service does: the filters, the newest first by the time as the
 * store keeps it and then by the identifier, and the page after a cursor.
 */
export function fakeAuditService(initial: readonly FakeAuditEvent[] = ofExamples): FakeAudit {
  const fake: FakeAudit = {
    events: [...initial],
    calls: [],
    service: {
      async list(request: AuditListRequest) {
        fake.calls.push(request)
        const position = request.cursor === undefined ? undefined : auditPositionIn(request.cursor)
        if (request.cursor !== undefined && position === undefined) {
          throw problems.requestValidation([{ path: 'query.cursor', message: NOT_AN_AUDIT_CURSOR }])
        }
        const limit = request.limit ?? DEFAULT_PAGE_SIZE
        const { documentId, clientId, actors, actions, from, to } = request.filter
        const fromMicros = from === undefined ? undefined : auditMicrosIn(from)
        const toMicros = to === undefined ? undefined : auditMicrosIn(to)
        const matching = fake.events
          .filter((event) => {
            const at = auditMicrosIn(event.stored)
            return (
              (documentId === undefined || event.document_id === documentId.toLowerCase()) &&
              (clientId === undefined || event.client_id === clientId.toLowerCase()) &&
              (actors === undefined || actors.includes(event.actor)) &&
              (actions === undefined || actions.includes(event.action)) &&
              (fromMicros === undefined || at >= fromMicros) &&
              (toMicros === undefined || at < toMicros)
            )
          })
          // The newest first. The time as the store prints it orders as text, since it is always the same width; two events of one time are ordered by their identifier.
          .sort(newestFirst)
        const afterPosition = (event: FakeAuditEvent): boolean =>
          position === undefined ||
          // Later in the list than the place the cursor names: the time is earlier, or the same and the identifier smaller.
          event.stored < position.ts ||
          (event.stored === position.ts && event.id.toLowerCase() < position.id)
        const rest = matching.filter(afterPosition)
        const page = rest.slice(0, limit)
        const last = page.at(-1)
        return {
          events: page.map(({ stored: _stored, ...event }) => ({ ...event })),
          next_cursor:
            rest.length > limit && last !== undefined
              ? auditCursorAfter({ ts: last.stored, id: last.id })
              : null,
        }
      },
    },
  }
  return fake
}

/** Below zero when the first event comes first in the list: the newest first, and those of one time by their identifier. */
function newestFirst(a: FakeAuditEvent, b: FakeAuditEvent): number {
  return a.stored === b.stored ? compareIds(b.id, a.id) : compareIds(b.stored, a.stored)
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** An event as the stand-in holds it, with what a test names and the rest as an update of the document of the examples. */
export function anAuditEvent(
  fields: Partial<FakeAuditEvent> & Pick<FakeAuditEvent, 'id'>,
): FakeAuditEvent {
  const base = ofExamples[0] as FakeAuditEvent
  const merged: FakeAuditEvent = { ...base, ...fields }
  // A time named to the millisecond is kept as the store would: to the microsecond, unless an exact stored time was supplied.
  return fields.stored !== undefined || fields.ts === undefined
    ? merged
    : { ...merged, stored: auditTimeIn(fields.ts) }
}
