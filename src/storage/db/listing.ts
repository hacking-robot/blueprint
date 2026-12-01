import {
  and,
  arrayOverlaps,
  asc,
  eq,
  gte,
  ilike,
  inArray,
  lt,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import {
  type DeletedFilter,
  type ListingFilter,
  type ListingPosition,
  type ListingSort,
  type ListingSortField,
  sortKeys,
} from '../../domain/listing'
import { collectionAddressIn } from '../../markdown/header/schema'
import { type DocumentRecord, toDocumentRecord } from './documents'
import type { Executor } from './index'
import { collections, documentAliases, documents } from './schema'

/**
 * The listing in the store (R1.7; architecture.md, section 9.2): one page of
 * documents in the order asked for, how many a filter matches, the folders
 * under a prefix, and the former paths of the documents of a page.
 *
 * A statement is built apart from being run, so that a test can read its plan.
 */

/** The filters as the store compares them. */
export interface ListingWhere {
  readonly filter: ListingFilter
  /** The ids of the collections the filter names: none when no such collection exists. `undefined` when the filter names no collection. */
  readonly collectionIds: readonly string[] | undefined
}

/** One page of the listing. */
export interface ListingPage {
  readonly where: ListingWhere
  readonly sort: ListingSort
  /** Where the page before ended; `undefined` for a first page. */
  readonly position: ListingPosition | undefined
  /** How many documents the page holds, at most. */
  readonly limit: number
}

/**
 * Whether a path is under a folder: it starts with the folder and a slash, so
 * that `applications/checkout` is not the folder of
 * `applications/checkout-v2/prd/x.md`. The two bounds are the first path that
 * is under the folder and the first that is past everything under it (`/` is
 * followed by `0` in ASCII).
 *
 * Compared by bytes, with an explicit collation. Under the collation of a
 * database that is not `C`, the same bounds compared by that collation matched
 * nothing among 100,000 documents (architecture.md, section 14).
 */
export function under(prefix: string): SQL {
  return sql`(${documents.path} collate "C" >= ${`${prefix}/`} and ${documents.path} collate "C" < ${`${prefix}0`})`
}

/** What a text match becomes for LIKE: the text between two wildcards, with the wildcards and their escape taken as themselves. */
export function matching(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`
}

/** The conditions of the filters. `true` when there are none. */
export function listingConditions({ filter, collectionIds }: ListingWhere): SQL {
  const conditions: SQL[] = []
  const live: Record<DeletedFilter, SQL | undefined> = {
    exclude: sql`${documents.deletedAt} is null`,
    include: undefined,
    only: sql`${documents.deletedAt} is not null`,
  }
  if (live[filter.deleted] !== undefined) conditions.push(live[filter.deleted] as SQL)
  // A collection that does not exist matches no document, as a path that no document has.
  if (collectionIds !== undefined) {
    conditions.push(
      collectionIds.length === 0 ? sql`false` : inArray(documents.collectionId, [...collectionIds]),
    )
  }
  if (filter.path !== undefined) conditions.push(under(filter.path))
  if (filter.types !== undefined) conditions.push(inArray(documents.type, [...filter.types]))
  if (filter.statuses !== undefined) {
    conditions.push(
      filter.statuses.length === 0 ? sql`false` : inArray(documents.status, [...filter.statuses]),
    )
  }
  if (filter.stages !== undefined) conditions.push(inArray(documents.stage, [...filter.stages]))
  if (filter.milestones !== undefined) {
    conditions.push(inArray(documents.milestone, [...filter.milestones]))
  }
  if (filter.classifications !== undefined) {
    conditions.push(inArray(documents.classification, [...filter.classifications]))
  }
  // Any of the owners, and any of the tags; every one of the labels.
  if (filter.owners !== undefined) {
    conditions.push(arrayOverlaps(documents.owners, [...filter.owners]))
  }
  if (filter.tags !== undefined) conditions.push(arrayOverlaps(documents.tags, [...filter.tags]))
  for (const label of filter.labels ?? []) {
    conditions.push(sql`${documents.labels} @> ${JSON.stringify(label)}::jsonb`)
  }
  if (filter.updatedAfter !== undefined) {
    conditions.push(gte(documents.updatedAt, filter.updatedAfter))
  }
  if (filter.updatedBefore !== undefined) {
    conditions.push(lt(documents.updatedAt, filter.updatedBefore))
  }
  if (filter.text !== undefined) {
    const pattern = matching(filter.text)
    conditions.push(or(ilike(documents.title, pattern), ilike(documents.summary, pattern)) as SQL)
  }
  return and(...conditions) ?? sql`true`
}

/** The column a field is read from. */
function columnOf(field: ListingSortField) {
  switch (field) {
    case 'updated':
      return documents.updatedAt
    case 'created':
      return documents.createdAt
    case 'title':
      return documents.title
    case 'milestone':
      return documents.milestone
    case 'path':
      return documents.path
    case 'type':
      return documents.type
    case 'status':
      return documents.status
    case 'stage':
      return documents.stage
  }
}

/**
 * The expression a field is compared by: the column for a time; text compared
 * by bytes, without regard to the case of its letters where the rule says so.
 * Where a field has an index, this is the expression the index is on, so that
 * a page and its cursor are read from the index.
 */
function keyOf(field: ListingSortField): SQL {
  const column = columnOf(field)
  if (sortKeys[field].time) return sql`${column}`
  // Only text that can hold capital letters is read without regard to it.
  return sortKeys[field].foldCase
    ? sql`(lower(${column}) collate "C")`
    : sql`(${column} collate "C")`
}

/**
 * The documents that come after the place a page ended, in the order of the
 * request. It is one comparison of the key with the id behind it, which the
 * store reads as a condition on an index (architecture.md, section 9.2).
 *
 * A document without a milestone, or without a stage, comes last whatever the
 * direction. Ascending, that is "has no milestone" first in the comparison;
 * descending, where the order is reversed, "has a milestone" keeps them last.
 * Inside that group the id alone orders the documents.
 */
export function afterPosition(sort: ListingSort, position: ListingPosition): SQL {
  const key = keyOf(sort.field)
  const id = documents.id
  const rule = sortKeys[sort.field]
  const ascending = sort.direction === 'asc'
  const sign = sql.raw(ascending ? '>' : '<')
  // The key the cursor names is compared as the column is: a time as a time, and text by its characters, without regard to the case of its letters where the rule says so. The cursor names the value as it is stored, so it is read as the column is read (a title named `ADR 12` was compared with the lower-cased column, and its own page came back for ever: found by the integration tests of R1.7).
  const named: SQL = rule.time
    ? sql`${position.key}::timestamptz`
    : rule.foldCase
      ? sql`(lower(${position.key}::text) collate "C")`
      : sql`${position.key}::text collate "C"`
  if (!rule.nullable) {
    return sql`(row(${key}, ${id}) ${sign} row(${named}, ${position.id}::uuid))`
  }
  const column = columnOf(sort.field)
  if (position.key === null) {
    return sql`(${column} is null and ${id} ${sign} ${position.id}::uuid)`
  }
  return ascending
    ? sql`(row(${column} is null, ${key}, ${id}) > row(false, ${named}, ${position.id}::uuid))`
    : sql`(row(${column} is not null, ${key}, ${id}) < row(true, ${named}, ${position.id}::uuid))`
}

/** The order of a listing: the field, then the id, so that no two documents are equal. */
export function orderOf(sort: ListingSort): SQL[] {
  const direction = sql.raw(sort.direction)
  const key = keyOf(sort.field)
  const id = documents.id
  if (!sortKeys[sort.field].nullable) return [sql`${key} ${direction}`, sql`${id} ${direction}`]
  // The flag comes first and sorts the way the key does, which keeps the documents without a milestone last in both directions.
  const column = columnOf(sort.field)
  return [
    sort.direction === 'asc' ? sql`${column} is null asc` : sql`${column} is not null desc`,
    sql`${key} ${direction}`,
    sql`${id} ${direction}`,
  ]
}

/** The statement of one page of the listing, one document more than the page holds when more follow. */
export function listingStatement(db: Executor, page: ListingPage) {
  const conditions = listingConditions(page.where)
  return db
    .select()
    .from(documents)
    .where(
      page.position === undefined
        ? conditions
        : and(conditions, afterPosition(page.sort, page.position)),
    )
    .orderBy(...orderOf(page.sort))
    .limit(page.limit)
}

/** One page of the listing, in the order asked for. */
export async function listDocuments(db: Executor, page: ListingPage): Promise<DocumentRecord[]> {
  return (await listingStatement(db, page)).map(toDocumentRecord)
}

/** How many documents the filters match. */
export async function countDocuments(db: Executor, where: ListingWhere): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(documents)
    .where(listingConditions(where))
  return rows[0]?.count ?? 0
}

/**
 * The statement of the folders directly under a prefix: the segment that
 * follows the prefix, and how many documents are under each.
 *
 * A document that is in the folder itself has only its file name after the
 * prefix: it makes no folder. Only a path with another slash after the prefix
 * is under a folder of the prefix (the stand-in of the tests found the file
 * names listed as folders).
 */
export function foldersStatement(db: Executor, prefix: string, where: ListingWhere) {
  // What follows the folder and its slash; its first segment is the folder under it.
  const rest = sql<string>`substr(${documents.path}, length(${`${prefix}/`}) + 1)`
  // The name is worked out once, in a reading of its own. Named twice in one statement, Drizzle gave the two a different placeholder, and PostgreSQL refused the GROUP BY: a 500 on the route, which the integration tests found and the stand-in could not.
  const subfolders = db
    .select({ name: sql<string>`split_part(${rest}, '/', 1)`.as('name') })
    .from(documents)
    .where(and(under(prefix), sql`position('/' in ${rest}) > 0`, listingConditions(where)))
    .as('subfolders')
  return db
    .select({ name: subfolders.name, count: sql<number>`count(*)::int` })
    .from(subfolders)
    .groupBy(subfolders.name)
}

/** The folders directly under a prefix, unordered, with the number of documents under each. */
export async function listFolders(
  db: Executor,
  prefix: string,
  where: ListingWhere,
): Promise<{ name: string; count: number }[]> {
  return foldersStatement(db, prefix, where)
}

/**
 * The former paths of each of several documents, in the order in which each
 * left them. A page asks for all of its documents at once.
 */
export async function aliasesOf(
  db: Executor,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const aliases = new Map<string, string[]>()
  if (ids.length === 0) return aliases
  const rows = await db
    .select({ documentId: documentAliases.documentId, alias: documentAliases.alias })
    .from(documentAliases)
    .where(inArray(documentAliases.documentId, [...ids]))
    .orderBy(asc(documentAliases.createdAt), asc(documentAliases.alias))
  for (const row of rows) {
    aliases.set(row.documentId, [...(aliases.get(row.documentId) ?? []), row.alias])
  }
  return aliases
}

/** The ids of the collections that exist among addresses; each address is one a filter has already accepted. */
export async function collectionIdsIn(
  db: Executor,
  addresses: readonly string[],
): Promise<string[]> {
  const named = addresses.flatMap((address) => {
    const found = collectionAddressIn(address)
    return found === undefined ? [] : [found]
  })
  if (named.length === 0) return []
  const rows = await db
    .select({ id: collections.id })
    .from(collections)
    .where(
      or(
        ...named.map(({ kind, slug }) =>
          and(eq(collections.kind, kind), eq(collections.slug, slug)),
        ),
      ),
    )
  return rows.map((row) => row.id)
}
