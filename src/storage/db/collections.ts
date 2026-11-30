import { and, asc, eq, isNull, type SQLWrapper, sql } from 'drizzle-orm'
import type { Classification, CollectionKind } from '../../markdown/header/schema'
import type { Executor } from './index'
import { collections } from './schema'

export interface CollectionRecord {
  id: string
  kind: CollectionKind
  slug: string
  name: string
  description: string | null
  owners: string[]
  /** When the collection was archived. Null while it is active. */
  archivedAt: Date | null
  /** What a document of the collection takes when its header names no classification. Null when the collection sets none. */
  defaultClassification: Classification | null
  labels: Record<string, string>
  createdAt: Date
  updatedAt: Date
}

type CollectionRow = typeof collections.$inferSelect

/** The columns a change may write. */
export type CollectionRecordChanges = Partial<
  Pick<CollectionRecord, 'name' | 'description' | 'owners' | 'defaultClassification' | 'labels'>
>

function toRecord(row: CollectionRow): CollectionRecord {
  return {
    id: row.id,
    kind: row.kind,
    slug: row.slug,
    name: row.name,
    description: row.description,
    owners: row.owners,
    archivedAt: row.archivedAt,
    defaultClassification: row.defaultClassification,
    labels: row.labels,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** Inserts a collection. A collection of the same kind and slug, archived or not, makes PostgreSQL raise its unique-violation error. */
export async function insertCollection(
  db: Executor,
  input: {
    id: string
    kind: CollectionKind
    slug: string
    name: string
    description: string | null
    owners: string[]
    defaultClassification: Classification | null
    labels: Record<string, string>
  },
): Promise<CollectionRecord> {
  const rows = await db.insert(collections).values(input).returning()
  const row = rows[0]
  if (row === undefined) throw new Error('Inserting a collection returned no row')
  return toRecord(row)
}

/**
 * A column ordered by its bytes. That is one order under every collation of
 * the database, which a sort by the column alone is not: under `en_US.utf8` a
 * hyphen counts for nothing at first, so `awseu` comes before `aws-eu-west-1`,
 * and under `C` after it. The table has few rows, so they are sorted each time;
 * its index serves the lookups.
 */
const byBytes = (column: SQLWrapper) => sql`${column} collate "C"`

/** Every collection, or those of one kind: archived ones included, ordered by kind and then by slug. */
export async function listCollections(
  db: Executor,
  kind?: CollectionKind,
): Promise<CollectionRecord[]> {
  const rows = await db
    .select()
    .from(collections)
    .where(kind === undefined ? undefined : eq(collections.kind, kind))
    .orderBy(asc(byBytes(collections.kind)), asc(byBytes(collections.slug)))
  return rows.map(toRecord)
}

export type CollectionLock = 'for update' | 'for share'

/**
 * The collection of a kind with a slug, archived or not.
 *
 * Locked when `lock` is given, until the transaction ends. `for update` is
 * for a change: what a transaction read is what it then changes, whoever else
 * wrote in between. `for share` is for a document that is being placed in the
 * collection: an archive under way is waited for, so that the document is not
 * created in the moment the collection is archived, and one that follows
 * waits for this write, so that it finds the document in the collection it
 * closes (architecture.md, section 9.2).
 */
export async function findCollection(
  db: Executor,
  kind: CollectionKind,
  slug: string,
  options: { lock?: CollectionLock } = {},
): Promise<CollectionRecord | undefined> {
  const found = db
    .select()
    .from(collections)
    .where(and(eq(collections.kind, kind), eq(collections.slug, slug)))
    .limit(1)
  const rows = await (options.lock === undefined
    ? found
    : options.lock === 'for update'
      ? found.for('update')
      : found.for('share'))
  return rows[0] === undefined ? undefined : toRecord(rows[0])
}

/** Writes the columns a change names, and stamps the time of the change. `undefined` when no collection has the id. */
export async function updateCollection(
  db: Executor,
  id: string,
  changes: CollectionRecordChanges,
): Promise<CollectionRecord | undefined> {
  const rows = await db
    .update(collections)
    .set({ ...changes, updatedAt: sql`now()` })
    .where(eq(collections.id, id))
    .returning()
  return rows[0] === undefined ? undefined : toRecord(rows[0])
}

/** Archives a collection that is active. One archived before is left as it is. */
export async function archiveCollection(
  db: Executor,
  id: string,
): Promise<{ result: 'archived' | 'already-archived' | 'missing'; record?: CollectionRecord }> {
  const rows = await db
    .update(collections)
    .set({ archivedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(collections.id, id), isNull(collections.archivedAt)))
    .returning()
  const archived = rows[0]
  if (archived !== undefined) return { result: 'archived', record: toRecord(archived) }
  const existing = await db.select().from(collections).where(eq(collections.id, id)).limit(1)
  if (existing[0] === undefined) return { result: 'missing' }
  return { result: 'already-archived', record: toRecord(existing[0]) }
}
