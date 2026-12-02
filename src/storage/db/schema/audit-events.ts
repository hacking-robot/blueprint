import { sql } from 'drizzle-orm'
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { clients } from './clients'
import { documents } from './documents'

/** What a detail of an audit event may hold. */
export type AuditDetail = Record<string, unknown>

/**
 * Who did what, when. Rows are only ever inserted (FR-U3, FR-U4). A human
 * actor has a name and no client; a service actor has both. `document_id`
 * names a document that exists, as `client_id` names a client: a foreign
 * key enforces each.
 *
 * The indexes serve the query of the audit log (architecture.md, section 9.8),
 * which lists by time and filters by document, by client, by actor and by
 * action: each index leads with what a filter names and goes on with the
 * time, so that a page is read from it in the order of the list.
 */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey(),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    clientId: uuid('client_id').references(() => clients.id),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    documentId: uuid('document_id').references(() => documents.id),
    revision: integer('revision'),
    requestId: text('request_id').notNull(),
    detail: jsonb('detail').$type<AuditDetail>().notNull().default(sql`'{}'::jsonb`),
  },
  (table) => [
    index('audit_events_document_idx').on(table.documentId, table.ts),
    index('audit_events_client_idx').on(table.clientId, table.ts),
    index('audit_events_ts_idx').on(table.ts),
    index('audit_events_actor_idx').on(table.actor, table.ts),
    index('audit_events_action_idx').on(table.action, table.ts),
  ],
)
