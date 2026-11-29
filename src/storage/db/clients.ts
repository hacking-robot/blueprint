import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Executor } from './index'
import { clients } from './schema'

export interface ClientRecord {
  id: string
  name: string
  scopes: string[]
  createdAt: Date
  revokedAt: Date | null
  lastUsedAt: Date | null
}

type ClientRow = typeof clients.$inferSelect

function toRecord(row: ClientRow): ClientRecord {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
  }
}

/** Inserts a client. A live client of the same name makes PostgreSQL raise its unique-violation error. */
export async function insertClient(
  db: Executor,
  input: { id: string; name: string; scopes: string[]; tokenHash: string },
): Promise<ClientRecord> {
  const rows = await db.insert(clients).values(input).returning()
  const row = rows[0]
  if (row === undefined) throw new Error('Inserting a client returned no row')
  return toRecord(row)
}

/** The client a token belongs to, when the token is known and the client is not revoked. */
export async function findClientByTokenHash(
  db: Executor,
  tokenHash: string,
): Promise<ClientRecord | undefined> {
  const rows = await db
    .select()
    .from(clients)
    .where(and(eq(clients.tokenHash, tokenHash), isNull(clients.revokedAt)))
    .limit(1)
  return rows[0] === undefined ? undefined : toRecord(rows[0])
}

/** Every client, the most recently created first, the revoked ones included. */
export async function listClients(db: Executor): Promise<ClientRecord[]> {
  const rows = await db.select().from(clients).orderBy(desc(clients.createdAt))
  return rows.map(toRecord)
}

export async function markClientUsed(db: Executor, id: string): Promise<void> {
  await db.update(clients).set({ lastUsedAt: sql`now()` }).where(eq(clients.id, id))
}

/** Revokes a client that is live. A client revoked before is left as it is. */
export async function revokeClient(
  db: Executor,
  id: string,
): Promise<{ result: 'revoked' | 'already-revoked' | 'missing'; client?: ClientRecord }> {
  const rows = await db
    .update(clients)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(clients.id, id), isNull(clients.revokedAt)))
    .returning()
  const revoked = rows[0]
  if (revoked !== undefined) return { result: 'revoked', client: toRecord(revoked) }
  const existing = await db.select().from(clients).where(eq(clients.id, id)).limit(1)
  if (existing[0] === undefined) return { result: 'missing' }
  return { result: 'already-revoked', client: toRecord(existing[0]) }
}
