import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

/** A service client and its token. Only the hash of the token is stored (FR-U2). */
export const clients = pgTable(
  'clients',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    scopes: text('scopes').array().notNull(),
    /** SHA-256 of the token, as hex. */
    tokenHash: text('token_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('clients_token_hash_key').on(table.tokenHash),
    // A live client's name is unique, so that audit entries name one client. A revoked name can be used again.
    uniqueIndex('clients_live_name_key').on(table.name).where(sql`${table.revokedAt} is null`),
  ],
)
