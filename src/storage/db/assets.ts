import { and, asc, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import type { Executor } from './index'
import { type AssetRow, type AssetVersionRow, assets, assetVersions } from './schema'

/** An asset as the service reads it. */
export interface AssetRecord {
  id: string
  documentId: string
  name: string
  contentType: string
  currentVersion: number
  sha256: string
  sizeBytes: number
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

/** One immutable version of an asset, as the service reads it. */
export interface AssetVersionRecord {
  assetId: string
  version: number
  sha256: string
  sizeBytes: number
  contentType: string
  author: string
  authorClientId: string | null
  createdAt: Date
}

export type NewAssetRecord = Omit<AssetRecord, 'deletedAt'>

function toAssetRecord(row: AssetRow): AssetRecord {
  return {
    id: row.id,
    documentId: row.documentId,
    name: row.name,
    contentType: row.contentType,
    currentVersion: row.currentVersion,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toAssetVersionRecord(row: AssetVersionRow): AssetVersionRecord {
  return {
    assetId: row.assetId,
    version: row.version,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    contentType: row.contentType,
    author: row.author,
    authorClientId: row.authorClientId,
    createdAt: row.createdAt,
  }
}

/** Inserts a new live asset. PostgreSQL enforces `unique (document_id, name) where deleted_at is null`. */
export async function insertAsset(db: Executor, record: NewAssetRecord): Promise<AssetRecord> {
  const rows = await db.insert(assets).values(record).returning()
  const inserted = rows[0]
  if (inserted === undefined) throw new Error('Inserting an asset returned no row')
  return toAssetRecord(inserted)
}

/** Appends an immutable version row for an asset (FR-A4). */
export async function insertAssetVersion(
  db: Executor,
  record: AssetVersionRecord,
): Promise<AssetVersionRecord> {
  const rows = await db.insert(assetVersions).values(record).returning()
  const inserted = rows[0]
  if (inserted === undefined) throw new Error('Inserting an asset version returned no row')
  return toAssetVersionRecord(inserted)
}

/** Finds an asset by `id`, deleted or not, optionally locking its row `for update`. */
export async function findAssetById(
  db: Executor,
  id: string,
  options: { lock?: 'for update' } = {},
): Promise<AssetRecord | undefined> {
  const query = db.select().from(assets).where(eq(assets.id, id)).limit(1)
  const rows = await (options.lock === undefined ? query : query.for('update'))
  return rows[0] === undefined ? undefined : toAssetRecord(rows[0])
}

/** Finds a live (`deleted_at is null`) asset of `documentId` by its `name`. */
export async function findLiveAsset(
  db: Executor,
  documentId: string,
  name: string,
  options: { lock?: 'for update' } = {},
): Promise<AssetRecord | undefined> {
  const query = db
    .select()
    .from(assets)
    .where(and(eq(assets.documentId, documentId), eq(assets.name, name), isNull(assets.deletedAt)))
    .limit(1)
  const rows = await (options.lock === undefined ? query : query.for('update'))
  return rows[0] === undefined ? undefined : toAssetRecord(rows[0])
}

/**
 * Lists assets of `documentId`, ordered by name in byte order (`collate "C"`),
 * live assets before deleted ones, with `id` as stable tie-breaker.
 */
export async function listAssetsByDocument(
  db: Executor,
  documentId: string,
  options: { includeDeleted?: boolean; onlyDeleted?: boolean } = {},
): Promise<AssetRecord[]> {
  const filter = options.onlyDeleted
    ? and(eq(assets.documentId, documentId), isNotNull(assets.deletedAt))
    : options.includeDeleted
      ? eq(assets.documentId, documentId)
      : and(eq(assets.documentId, documentId), isNull(assets.deletedAt))
  const rows = await db
    .select()
    .from(assets)
    .where(filter)
    .orderBy(
      sql`${assets.name} collate "C" asc`,
      sql`${assets.deletedAt} is not null asc`,
      asc(assets.id),
    )
  return rows.map(toAssetRecord)
}

/** Updates a live asset's current version fields when its file is replaced (FR-A4). */
export async function updateAssetContent(
  db: Executor,
  id: string,
  changes: {
    contentType: string
    currentVersion: number
    sha256: string
    sizeBytes: number
    updatedAt: Date
  },
): Promise<AssetRecord> {
  const rows = await db
    .update(assets)
    .set(changes)
    .where(and(eq(assets.id, id), isNull(assets.deletedAt)))
    .returning()
  const updated = rows[0]
  if (updated === undefined) throw new Error(`Updating asset ${id} returned no row`)
  return toAssetRecord(updated)
}

/** Renames a live asset without creating a new version. */
export async function renameAssetRecord(
  db: Executor,
  id: string,
  changes: { name: string; updatedAt: Date },
): Promise<AssetRecord> {
  const rows = await db
    .update(assets)
    .set(changes)
    .where(and(eq(assets.id, id), isNull(assets.deletedAt)))
    .returning()
  const updated = rows[0]
  if (updated === undefined) throw new Error(`Renaming asset ${id} returned no row`)
  return toAssetRecord(updated)
}

/** Soft-deletes a live asset (FR-A5). Keeps its row and all `asset_versions` for retention. */
export async function softDeleteAsset(db: Executor, id: string, at: Date): Promise<boolean> {
  const rows = await db
    .update(assets)
    .set({ deletedAt: at })
    .where(and(eq(assets.id, id), isNull(assets.deletedAt)))
    .returning({ id: assets.id })
  return rows.length === 1
}

/** Restores a soft-deleted asset at `name` (FR-A5). */
export async function restoreAssetRecord(
  db: Executor,
  id: string,
  name: string,
): Promise<AssetRecord | undefined> {
  const rows = await db
    .update(assets)
    .set({ name, deletedAt: null })
    .where(and(eq(assets.id, id), isNotNull(assets.deletedAt)))
    .returning()
  return rows[0] === undefined ? undefined : toAssetRecord(rows[0])
}

/** Lists versions of an asset, newest first, bounded by `limit` and optional `below` version cursor. */
export async function listAssetVersions(
  db: Executor,
  assetId: string,
  page: { limit: number; below?: number },
): Promise<AssetVersionRecord[]> {
  const where =
    page.below === undefined
      ? eq(assetVersions.assetId, assetId)
      : and(eq(assetVersions.assetId, assetId), lt(assetVersions.version, page.below))
  const rows = await db
    .select()
    .from(assetVersions)
    .where(where)
    .orderBy(desc(assetVersions.version))
    .limit(page.limit)
  return rows.map(toAssetVersionRecord)
}

/** Finds a specific version of an asset. */
export async function findAssetVersion(
  db: Executor,
  assetId: string,
  version: number,
): Promise<AssetVersionRecord | undefined> {
  const rows = await db
    .select()
    .from(assetVersions)
    .where(and(eq(assetVersions.assetId, assetId), eq(assetVersions.version, version)))
    .limit(1)
  return rows[0] === undefined ? undefined : toAssetVersionRecord(rows[0])
}
