import type { Principal } from '../../src/domain/auth/principal'
import {
  addressOf,
  type CollectionChanges,
  type CollectionInput,
  type CollectionView,
} from '../../src/domain/collections'
import { problems } from '../../src/domain/problems'
import {
  type CollectionKind,
  type CollectionSegment,
  collectionKindBySegment,
} from '../../src/markdown/header/schema'
import type { CollectionService } from '../../src/services/collection/service'

type Called = { by: Principal; requestId: string }

export interface FakeCollectionCalls {
  create: (Called & { input: CollectionInput })[]
  update: (Called & { kind: CollectionKind; slug: string; changes: CollectionChanges })[]
  archive: (Called & { kind: CollectionKind; slug: string })[]
  /** Every address the index was asked about, in order. */
  asked: string[]
}

const keyOf = (kind: CollectionKind, slug: string) => `${kind}/${slug}`
const stamp = '2026-11-29T12:00:00.000Z'

/**
 * An in-memory stand-in for the service of collections, for tests that need no
 * database. It keeps the rules that shape an answer: a slug is never reused,
 * and an archived collection takes none of the changes of status. It records
 * what the application asks of it.
 */
export function fakeCollectionService(initial: readonly CollectionView[] = []) {
  const rows = new Map<string, CollectionView>()
  const calls: FakeCollectionCalls = { create: [], update: [], archive: [], asked: [] }
  let counter = 0

  const add = (view: CollectionView): CollectionView => {
    rows.set(keyOf(view.kind, view.slug), view)
    return view
  }
  for (const view of initial) add(view)

  const service: CollectionService = {
    async list(filter) {
      return [...rows.values()]
        .filter((view) => filter?.kind === undefined || view.kind === filter.kind)
        .sort((left, right) =>
          left.kind === right.kind
            ? left.slug.localeCompare(right.slug)
            : left.kind.localeCompare(right.kind),
        )
    },

    async get(kind, slug) {
      return rows.get(keyOf(kind, slug))
    },

    async create(input, by, requestId) {
      // As in the service, a collection of the same kind and slug is a conflict, archived or not.
      if (rows.has(keyOf(input.kind, input.slug))) {
        throw problems.conflict(
          `A collection with this slug exists already: ${addressOf(input.kind, input.slug)}. Choose another slug`,
        )
      }
      calls.create.push({ input, by, requestId })
      counter += 1
      return add({
        id: `00000000-0000-7000-8000-${String(counter).padStart(12, '0')}`,
        kind: input.kind,
        slug: input.slug,
        address: addressOf(input.kind, input.slug),
        name: input.name,
        description: input.description ?? null,
        owners: input.owners,
        default_classification: input.default_classification ?? null,
        labels: input.labels ?? {},
        status: 'active',
        created_at: stamp,
        updated_at: stamp,
        archived_at: null,
      })
    },

    async update(kind, slug, changes, by, requestId) {
      calls.update.push({ kind, slug, changes, by, requestId })
      const existing = rows.get(keyOf(kind, slug))
      if (existing === undefined) return undefined
      const next: CollectionView = {
        ...existing,
        name: changes.name ?? existing.name,
        description: changes.description === undefined ? existing.description : changes.description,
        owners: changes.owners ?? existing.owners,
        default_classification:
          changes.default_classification === undefined
            ? existing.default_classification
            : changes.default_classification,
        labels: changes.labels === undefined ? existing.labels : (changes.labels ?? {}),
        updated_at: stamp,
      }
      rows.set(keyOf(kind, slug), next)
      return next
    },

    async archive(kind, slug, by, requestId) {
      calls.archive.push({ kind, slug, by, requestId })
      const existing = rows.get(keyOf(kind, slug))
      if (existing === undefined) return 'missing'
      if (existing.status === 'archived') return 'already-archived'
      rows.set(keyOf(kind, slug), { ...existing, status: 'archived', archived_at: stamp })
      return 'archived'
    },

    async stateOf(address) {
      calls.asked.push(address)
      const [segment, slug] = address.split('/') as [CollectionSegment, string]
      if (slug === undefined || segment === undefined || !(segment in collectionKindBySegment)) {
        return 'missing'
      }
      const view = rows.get(keyOf(collectionKindBySegment[segment], slug))
      if (view === undefined) return 'missing'
      return view.status === 'archived' ? 'archived' : 'active'
    },
  }

  return { service, calls, add }
}

/** A collection as the tests make one: the example of the reference, or a copy of it under another slug. */
export function aCollection(overrides: Partial<CollectionView> = {}): CollectionView {
  return {
    id: '00000000-0000-7000-8000-000000000001',
    kind: 'application',
    slug: 'checkout',
    address: 'applications/checkout',
    name: 'Checkout',
    description: 'The checkout service.',
    owners: ['payments-platform'],
    default_classification: 'confidential',
    labels: { team: 'payments' },
    status: 'active',
    created_at: '2026-11-29T12:00:00.000Z',
    updated_at: '2026-11-29T12:00:00.000Z',
    archived_at: null,
    ...overrides,
  }
}
