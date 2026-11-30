import type { Principal } from '../../domain/auth/principal'
import {
  addressOf,
  type CollectionChanges,
  type CollectionInput,
  type CollectionView,
} from '../../domain/collections'
import { newId } from '../../domain/ids'
import { problems } from '../../domain/problems'
import type { CollectionState } from '../../markdown/header'
import { type CollectionKind, collectionAddressIn } from '../../markdown/header/schema'
import { auditEventFrom, recordAuditEvent } from '../../storage/db/audit'
import {
  archiveCollection,
  type CollectionRecord,
  type CollectionRecordChanges,
  findCollection,
  insertCollection,
  listCollections,
  updateCollection,
} from '../../storage/db/collections'
import { isUniqueViolation } from '../../storage/db/errors'
import type { Database } from '../../storage/db/index'

export interface CollectionService {
  /** Every collection, or those of one kind, archived ones included, ordered by kind and then by slug. */
  list(filter?: { kind?: CollectionKind }): Promise<CollectionView[]>
  /** The collection of a kind with a slug, archived or not. */
  get(kind: CollectionKind, slug: string): Promise<CollectionView | undefined>
  /** Creates a collection. The slug of a collection is never reused, so one that exists already, or was archived, is a conflict. */
  create(input: CollectionInput, by: Principal, requestId: string): Promise<CollectionView>
  /**
   * Changes what the patch names and leaves the rest. A patch that would change
   * nothing writes nothing: no row, no audit event. `undefined` when no
   * collection has the kind and the slug.
   *
   * The row is locked from the reading to the writing. The last write wins,
   * but "nothing" and the `from` of every change are judged against what the
   * collection holds right before this write, whoever wrote in between.
   */
  update(
    kind: CollectionKind,
    slug: string,
    changes: CollectionChanges,
    by: Principal,
    requestId: string,
  ): Promise<CollectionView | undefined>
  /** Archives a collection. Its documents stay, and it takes no new one (FR-C2). */
  archive(
    kind: CollectionKind,
    slug: string,
    by: Principal,
    requestId: string,
  ): Promise<'archived' | 'already-archived' | 'missing'>
  /**
   * The state of a collection by its address, such as `applications/checkout`,
   * for the question the header module asks of its index (FR-H8, FR-C2). An
   * address that is not one of a collection is `missing`.
   */
  stateOf(address: string): Promise<CollectionState>
}

export interface CollectionDependencies {
  database: Database
}

function toView(record: CollectionRecord): CollectionView {
  return {
    id: record.id,
    kind: record.kind,
    slug: record.slug,
    address: addressOf(record.kind, record.slug),
    name: record.name,
    description: record.description,
    owners: record.owners,
    default_classification: record.defaultClassification,
    labels: record.labels,
    status: record.archivedAt === null ? 'active' : 'archived',
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    archived_at: record.archivedAt?.toISOString() ?? null,
  }
}

/** How an audit event names a collection. */
function named(record: CollectionRecord): Record<string, string> {
  return {
    id: record.id,
    kind: record.kind,
    slug: record.slug,
    address: addressOf(record.kind, record.slug),
  }
}

/** What a patch changes, column by column: only what differs from what the collection holds. */
function changesOf(
  existing: CollectionRecord,
  changes: CollectionChanges,
): CollectionRecordChanges {
  const written: CollectionRecordChanges = {}
  if (changes.name !== undefined && changes.name !== existing.name) written.name = changes.name
  if (changes.description !== undefined) {
    const next = changes.description ?? null
    if (next !== existing.description) written.description = next
  }
  if (changes.owners !== undefined && !sameList(changes.owners, existing.owners)) {
    written.owners = changes.owners
  }
  if (changes.default_classification !== undefined) {
    const next = changes.default_classification ?? null
    if (next !== existing.defaultClassification) written.defaultClassification = next
  }
  if (changes.labels !== undefined) {
    const next = changes.labels ?? {}
    if (!sameLabels(next, existing.labels)) written.labels = next
  }
  return written
}

const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index])

/** Whether two sets of labels are the same, whatever the order of their keys. */
function sameLabels(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => right[key] === left[key])
}

/** The column of a change, as the API names it. */
const apiNames = {
  name: 'name',
  description: 'description',
  owners: 'owners',
  defaultClassification: 'default_classification',
  labels: 'labels',
} as const satisfies Record<keyof CollectionRecordChanges, string>

/** What a change did, field by field, for the audit log. */
function differences(
  before: CollectionRecord,
  after: CollectionRecord,
  written: CollectionRecordChanges,
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const column of Object.keys(written) as (keyof CollectionRecordChanges)[]) {
    changes[apiNames[column]] = { from: before[column] ?? null, to: after[column] ?? null }
  }
  return changes
}

/** Why a slug cannot be taken, in the words of the collection that holds it. */
async function slugTaken(db: Database['db'], kind: CollectionKind, slug: string): Promise<string> {
  const address = addressOf(kind, slug)
  // A unique violation means a collection of this kind has the slug. Whether that one is archived is what the answer says.
  const existing = await findCollection(db, kind, slug)
  return existing?.archivedAt != null
    ? `The collection ${address} is archived, and the slug of a collection is never reused. Choose another slug`
    : `A collection with this slug exists already: ${address}. Choose another slug`
}

/**
 * Collections (FR-C1, FR-C2, FR-C4). A collection is the context a document
 * lives in; every write on one is audited, like every other write (FR-U3).
 */
export function createCollectionService(deps: CollectionDependencies): CollectionService {
  const db = deps.database.db

  return {
    async list(filter) {
      return (await listCollections(db, filter?.kind)).map(toView)
    },

    async get(kind, slug) {
      const record = await findCollection(db, kind, slug)
      return record === undefined ? undefined : toView(record)
    },

    async create(input, by, requestId) {
      const id = newId()
      try {
        const record = await db.transaction(async (tx) => {
          const inserted = await insertCollection(tx, {
            id,
            kind: input.kind,
            slug: input.slug,
            name: input.name,
            description: input.description ?? null,
            owners: input.owners,
            defaultClassification: input.default_classification ?? null,
            labels: input.labels ?? {},
          })
          await recordAuditEvent(
            tx,
            auditEventFrom(by, requestId, 'collection.created', {
              collection: named(inserted),
              name: inserted.name,
              description: inserted.description,
              owners: inserted.owners,
              default_classification: inserted.defaultClassification,
              labels: inserted.labels,
            }),
          )
          return inserted
        })
        return toView(record)
      } catch (error) {
        // Read after the failed transaction has rolled back: a transaction that PostgreSQL refused answers nothing more.
        if (isUniqueViolation(error))
          throw problems.conflict(await slugTaken(db, input.kind, input.slug))
        throw error
      }
    },

    async update(kind, slug, changes, by, requestId) {
      return db.transaction(async (tx) => {
        // Locked until the transaction ends: what is compared here is what the collection holds right before the write.
        const existing = await findCollection(tx, kind, slug, { lock: 'for update' })
        if (existing === undefined) return undefined
        const written = changesOf(existing, changes)
        if (Object.keys(written).length === 0) return toView(existing)
        const updated = await updateCollection(tx, existing.id, written)
        if (updated === undefined) return undefined
        await recordAuditEvent(
          tx,
          auditEventFrom(by, requestId, 'collection.updated', {
            collection: named(updated),
            changes: differences(existing, updated, written),
          }),
        )
        return toView(updated)
      })
    },

    async archive(kind, slug, by, requestId) {
      return db.transaction(async (tx) => {
        const existing = await findCollection(tx, kind, slug)
        if (existing === undefined) return 'missing'
        const outcome = await archiveCollection(tx, existing.id)
        if (outcome.result === 'archived' && outcome.record !== undefined) {
          await recordAuditEvent(
            tx,
            auditEventFrom(by, requestId, 'collection.archived', {
              collection: named(outcome.record),
            }),
          )
        }
        return outcome.result
      })
    },

    async stateOf(address) {
      const parsed = collectionAddressIn(address)
      if (parsed === undefined) return 'missing'
      const record = await findCollection(db, parsed.kind, parsed.slug)
      if (record === undefined) return 'missing'
      return record.archivedAt === null ? 'active' : 'archived'
    },
  }
}
