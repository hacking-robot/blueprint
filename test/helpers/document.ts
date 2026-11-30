import type { Principal } from '../../src/domain/auth/principal'
import {
  collectionOf,
  type DocumentView,
  fileOf,
  type NewDocument,
  type ResolvedDocument,
  referenceIn,
} from '../../src/domain/documents'
import { problems } from '../../src/domain/problems'
import {
  type CollectionState,
  processMarkdownHeader,
  processObjectHeader,
} from '../../src/markdown/header'
import type { DocumentService } from '../../src/services/document/service'

type Called = { by: Principal; requestId: string }

export interface FakeDocumentCalls {
  create: (Called & { input: NewDocument })[]
  /** Every identifier the service was asked to read, in order. */
  get: string[]
  /** Every identifier whose content was asked for, in order. */
  content: string[]
  /** Every reference the service was asked to resolve, in order. */
  resolve: string[]
}

/** A document the stand-in holds: what it answers, and the file it stores. */
export interface FakeDocument {
  view: DocumentView
  content: Uint8Array
}

/**
 * What the stand-in knows of the world, for the header module it runs: the
 * collections that do not exist or are archived, by address, and the
 * documents that do not exist, by the reference the module asks about. Everything else exists and is active.
 */
export interface FakeIndex {
  missing: Set<string>
  archived: Set<string>
  missingDocuments: Set<string>
}

const stamp = '2026-11-29T12:00:00.000Z'
const NOW = new Date('2026-11-29T12:00:00.000Z')

/**
 * An in-memory stand-in for the service of documents, for tests that need no
 * database. It keeps the rules that shape an answer: a path is not taken
 * twice, the header is read by the real header module, and a document is
 * found by its id, its path or a former path. What it has no store for, it
 * does not do: nothing is written to PostgreSQL or to the object store, and
 * the bytes of a file are not looked at. It records what the application
 * asks of it.
 */
export function fakeDocumentService(initial: readonly FakeDocument[] = []) {
  const rows = new Map<string, FakeDocument>()
  const calls: FakeDocumentCalls = { create: [], get: [], content: [], resolve: [] }
  const index: FakeIndex = { missing: new Set(), archived: new Set(), missingDocuments: new Set() }
  let counter = 0

  const add = (document: FakeDocument): FakeDocument => {
    rows.set(document.view.id, document)
    return document
  }
  for (const document of initial) add(document)

  const byPath = (path: string) =>
    [...rows.values()].find((document) => document.view.path === path)
  const byAlias = (alias: string) =>
    [...rows.values()].find((document) => document.view.aliases.includes(alias))
  const stateOf = (address: string): CollectionState => {
    if (index.missing.has(address)) return 'missing'
    return index.archived.has(address) ? 'archived' : 'active'
  }

  const service: DocumentService = {
    async create(input, by, requestId) {
      calls.create.push({ input, by, requestId })
      // As in the service, a path that a document has is a conflict.
      const taken = byPath(input.path)
      if (taken !== undefined) {
        throw problems.conflict(
          `A document that is not deleted has this path already: ${input.path}. Choose another path`,
        )
      }
      counter += 1
      const id = `00000000-0000-7000-8000-${String(counter).padStart(12, '0')}`
      const file = fileOf(input.path)
      if (file === undefined) throw new Error(`The route let a path through: ${input.path}`)
      const context = {
        actor: by.name,
        path: input.path,
        now: NOW,
        newId: () => id,
        ...(by.kind === 'human' ? { approval: { by: by.name, at: NOW } } : {}),
        references: {
          collection: stateOf,
          document: (reference: string) => !index.missingDocuments.has(reference),
        },
      }
      const result =
        file.kind === 'markdown'
          ? await processMarkdownHeader(input.content, context)
          : await processObjectHeader(input.header, context)
      if (!result.ok) throw problems.headerValidation(result.issues)
      const content = result.content ?? input.content
      const document: DocumentView = {
        id,
        path: input.path,
        collection: collectionOf(input.path),
        media_type: file.mediaType,
        size_bytes: content.byteLength,
        sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex'),
        revision: 1,
        index_status: 'pending',
        indexed_revision: null,
        aliases: [],
        created_at: stamp,
        updated_at: stamp,
        header: result.header,
      }
      add({ view: document, content })
      return { document, warnings: result.warnings }
    },

    async get(id) {
      calls.get.push(id)
      return rows.get(id)?.view
    },

    async content(id) {
      calls.content.push(id)
      const found = rows.get(id)
      if (found === undefined) return undefined
      return { view: found.view, body: new Blob([found.content]).stream() }
    },

    async resolve(reference) {
      calls.resolve.push(reference)
      const target = referenceIn(reference)
      const found =
        'id' in target
          ? rows.get(target.id)
          : (byPath(target.path) ?? (target.path === '' ? undefined : byAlias(target.path)))
      if (found === undefined) return undefined
      const resolved: ResolvedDocument = {
        document: found.view,
        resolved_by: 'id' in target ? 'id' : found.view.path === target.path ? 'path' : 'alias',
      }
      return resolved
    },
  }

  return { service, calls, add, index }
}

/** A file the tests store as a document: a short header that passes, and a body. */
export const EXAMPLE_CONTENT = [
  '---',
  'title: "Checkout v2: asynchronous payment reconciliation"',
  'type: prd',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'prd:',
  '  priority: P1',
  '---',
  '',
  '# Checkout v2: asynchronous payment reconciliation',
  '',
  'Reconcile the payments of a day against the ledger.',
].join('\n')

const EXAMPLE_BYTES = new TextEncoder().encode(EXAMPLE_CONTENT)

/** A document as the tests make one: a copy of the example document, with the file it stores. */
export function aDocument(
  overrides: Partial<DocumentView> = {},
  content: Uint8Array = EXAMPLE_BYTES,
): FakeDocument {
  return {
    view: {
      ...EXAMPLE_DOCUMENT,
      size_bytes: content.byteLength,
      sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex'),
      ...overrides,
    },
    content,
  }
}

/** The document the tests start from: `EXAMPLE_CONTENT` as a service would describe it once stored. */
export const EXAMPLE_DOCUMENT: DocumentView = {
  id: '00000000-0000-7000-8000-0000000000d1',
  path: 'applications/checkout/prd/checkout-v2.md',
  collection: 'applications/checkout',
  media_type: 'text/markdown',
  size_bytes: EXAMPLE_BYTES.byteLength,
  sha256: new Bun.CryptoHasher('sha256').update(EXAMPLE_BYTES).digest('hex'),
  revision: 1,
  index_status: 'pending',
  indexed_revision: null,
  aliases: [],
  created_at: stamp,
  updated_at: stamp,
  header: {
    schema_version: 1,
    title: 'Checkout v2: asynchronous payment reconciliation',
    type: 'prd',
    collection: 'applications/checkout',
    status: 'draft',
    owners: ['payments-platform'],
    authors: ['my-pipeline'],
    reviewers: [],
    tags: [],
    labels: {},
    classification: 'confidential',
    language: 'en',
    links: [],
    related: [],
    supersedes: [],
    id: '00000000-0000-7000-8000-0000000000d1',
    created: '2026-11-29',
    updated: '2026-11-29T12:00:00Z',
    revision: 1,
    aliases: [],
    prd: { priority: 'P1', applications: [], infrastructure: [], stakeholders: [] },
  },
}
