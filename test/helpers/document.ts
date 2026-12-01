import type { Principal } from '../../src/domain/auth/principal'
import { cursorOf, valueInCursor } from '../../src/domain/cursor'
import {
  collectionOf,
  DEFAULT_PAGE_SIZE,
  type DocumentChanges,
  type DocumentView,
  etagOf,
  faultsOfOtherFile,
  fileOf,
  ifMatchSatisfied,
  mergePatch,
  type NewDocument,
  type Replacement,
  type ResolvedDocument,
  type Restoration,
  type Reversion,
  referenceIn,
  type VersionList,
  type VersionView,
  type WrittenDocument,
} from '../../src/domain/documents'
import type { ContentLinksMode, DocumentLinksView, DocumentLinkView } from '../../src/domain/links'
import {
  comesAfter,
  compareUnder,
  cursorAfter,
  folderIn,
  type ListDocumentsQuery,
  type ListFoldersQuery,
  type ListingFilter,
  type ListingSort,
  listingFilterIn,
  NOT_A_CURSOR,
  positionIn,
  sortIn,
} from '../../src/domain/listing'
import { problems } from '../../src/domain/problems'
import {
  type CollectionState,
  type HeaderContext,
  processMarkdownHeader,
  processObjectHeader,
  readFile,
  type StoredHeader,
  sameAuthoredHeader,
  withoutServiceFields,
} from '../../src/markdown/header'
import { rewriteLinks } from '../../src/markdown/rewrite'
import type { DocumentService, VersionFound } from '../../src/services/document/service'
import { PUBLIC_BASE_URL } from './app'

type Called = { by: Principal; requestId: string }
/** A write on one document: who wrote, and the `If-Match` the request carried. */
type OnDocument = Called & { id: string; ifMatch: string | undefined }

export interface FakeDocumentCalls {
  create: (Called & { input: NewDocument })[]
  /** Every identifier the service was asked to read, in order. */
  get: string[]
  /** Every identifier whose content was asked for, in order. */
  content: string[]
  /** Every content request with the links mode asked for, in order. */
  contentLinks: { id: string; links: ContentLinksMode | undefined }[]
  /** Every identifier whose outgoing links were asked for, in order. */
  links: string[]
  /** Every reference the service was asked to resolve, in order. */
  resolve: string[]
  replace: (OnDocument & { replacement: Replacement })[]
  patch: (OnDocument & { changes: DocumentChanges })[]
  revert: (OnDocument & { reversion: Reversion })[]
  /** Every deletion, with the `If-Match` of the request. */
  delete: OnDocument[]
  /** Every restoring, with the path it names when it names one. */
  restore: (OnDocument & { restoration: Restoration })[]
  /** Every identifier whose versions were asked for, with the page asked for. */
  versions: { id: string; page: { limit?: number; cursor?: string } | undefined }[]
  /** Every version asked for, by identifier and number, and whether its content was asked for. */
  version: [id: string, revision: number, content: boolean][]
  /** Every query of the listing, and every query of the folders, as the route passed it. */
  list: ListDocumentsQuery[]
  folders: ListFoldersQuery[]
}

/** A version the stand-in holds: what its list answers, the header it had, and its file. */
export interface FakeVersion {
  view: Omit<VersionView, 'header'>
  header: VersionView['header']
  content: Uint8Array
}

/** A document the stand-in holds: what it answers, the file of its current version, and its versions, the first first. */
export interface FakeDocument {
  view: DocumentView
  content: Uint8Array
  versions: FakeVersion[]
  links?: DocumentLinkView[]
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
/** `NOW` as a header writes it. */
const NOW_STAMPED = '2026-11-29T12:00:00Z'

/**
 * An in-memory stand-in for the service of documents, for tests that need no
 * database. It keeps the rules that shape an answer: a path is not taken
 * twice, the header is read by the real header module, a document is found by
 * its id, its path or a former path, a write checks `If-Match`, a write that
 * changes nothing writes nothing, and each write keeps a version; a document
 * is deleted softly and comes back, and a move gives it its path as a former
 * path. What it has no store for, it does not do: nothing is written to
 * PostgreSQL or to the object store, no audit event is written, a change of
 * the header leaves the file of a Markdown document as it is, and the audit
 * trail is not kept. It records what the application asks of it.
 */
export function fakeDocumentService(initial: readonly FakeDocument[] = []) {
  const rows = new Map<string, FakeDocument>()
  /** The documents that are deleted, by id. One of them is not found, as in the service. */
  const deleted = new Set<string>()
  /** When each deleted document was deleted, for the listing of an administrator. */
  const deletedAt = new Map<string, string>()
  const calls: FakeDocumentCalls = {
    create: [],
    get: [],
    content: [],
    contentLinks: [],
    links: [],
    resolve: [],
    replace: [],
    patch: [],
    revert: [],
    delete: [],
    restore: [],
    versions: [],
    version: [],
    list: [],
    folders: [],
  }
  const index: FakeIndex = { missing: new Set(), archived: new Set(), missingDocuments: new Set() }
  let counter = 0

  /** Adds a document, or puts one back as the test holds it: a document a test adds is one that is not deleted. */
  const add = (document: FakeDocument): FakeDocument => {
    rows.set(document.view.id, document)
    deleted.delete(document.view.id)
    deletedAt.delete(document.view.id)
    return document
  }
  for (const document of initial) add(document)

  const live = (document: FakeDocument): boolean => !deleted.has(document.view.id)

  /** Whether a document meets the filters of a listing, by the rules the store applies: any of the values of a filter sent more than once, and every label named. */
  const meets = (document: FakeDocument, filter: ListingFilter): boolean => {
    const { view } = document
    const { header } = view
    const isDeleted = deleted.has(view.id)
    if (filter.deleted === 'exclude' && isDeleted) return false
    if (filter.deleted === 'only' && !isDeleted) return false
    if (
      filter.collections !== undefined &&
      !filter.collections.some(
        (address) => !index.missing.has(address) && address === collectionOf(view.path),
      )
    ) {
      return false
    }
    if (filter.path !== undefined && !view.path.startsWith(`${filter.path}/`)) return false
    if (filter.types !== undefined && !filter.types.includes(header.type)) return false
    if (filter.statuses !== undefined && !filter.statuses.includes(header.status)) return false
    if (
      filter.stages !== undefined &&
      !(header.stage !== undefined && filter.stages.includes(header.stage))
    ) {
      return false
    }
    if (
      filter.owners !== undefined &&
      !filter.owners.some((owner) => header.owners.includes(owner))
    )
      return false
    if (filter.tags !== undefined && !filter.tags.some((tag) => header.tags.includes(tag)))
      return false
    if (
      filter.labels !== undefined &&
      !filter.labels.every((label) =>
        Object.entries(label).every(([key, value]) => header.labels[key] === value),
      )
    ) {
      return false
    }
    if (
      filter.classifications !== undefined &&
      !filter.classifications.includes(header.classification)
    ) {
      return false
    }
    if (
      filter.milestones !== undefined &&
      !(header.milestone !== undefined && filter.milestones.includes(header.milestone))
    ) {
      return false
    }
    if (
      filter.updatedAfter !== undefined &&
      Date.parse(view.updated_at) < filter.updatedAfter.getTime()
    )
      return false
    if (
      filter.updatedBefore !== undefined &&
      Date.parse(view.updated_at) >= filter.updatedBefore.getTime()
    ) {
      return false
    }
    if (filter.text !== undefined) {
      const text = filter.text.toLowerCase()
      if (
        !header.title.toLowerCase().includes(text) &&
        !(header.summary ?? '').toLowerCase().includes(text)
      ) {
        return false
      }
    }
    return true
  }
  const byPath = (path: string) =>
    [...rows.values()].find((document) => live(document) && document.view.path === path)
  const byAlias = (alias: string) =>
    [...rows.values()].find((document) => live(document) && document.view.aliases.includes(alias))
  const stateOf = (address: string): CollectionState => {
    if (index.missing.has(address)) return 'missing'
    return index.archived.has(address) ? 'archived' : 'active'
  }
  const sha256 = (content: Uint8Array) =>
    new Bun.CryptoHasher('sha256').update(content).digest('hex')
  const nextId = () => {
    counter += 1
    return `00000000-0000-7000-8000-${String(counter).padStart(12, '0')}`
  }

  /** What the service holds about a document, for the header module. */
  const storedOf = (view: DocumentView): StoredHeader => ({
    id: view.id,
    created: view.header.created,
    updated: view.header.updated,
    revision: view.revision,
    status: view.header.status,
    ...(view.header.approved_by === undefined ? {} : { approvedBy: view.header.approved_by }),
    ...(view.header.approved_at === undefined ? {} : { approvedAt: view.header.approved_at }),
    authors: view.header.authors,
    aliases: view.aliases,
  })

  /** What the header module is told of a write: who writes, and the document as it is stored. */
  const contextOf = (
    by: Principal,
    path: string,
    stored: StoredHeader | undefined,
  ): HeaderContext => ({
    actor: by.name,
    path,
    now: NOW,
    newId: nextId,
    ...(by.kind === 'human' ? { approval: { by: by.name, at: NOW } } : {}),
    ...(stored === undefined ? {} : { stored }),
    references: {
      collection: stateOf,
      document: (reference: string) => !index.missingDocuments.has(reference),
    },
  })

  /** As in the service, a service client cannot set the status to approved (FR-U7). The refusal says where the status is when it is in a file. */
  const refuseApprovalBy = (
    by: Principal,
    status: unknown,
    stored: string | undefined,
    at?: { line: number; column: number },
  ): void => {
    if (by.kind !== 'service' || status !== 'approved' || stored === 'approved') return
    throw problems.approvalRefused({
      path: 'status',
      message:
        'is set to approved, which only a person can do. A service client cannot approve a document',
      ...(at ?? {}),
    })
  }

  /** A document that is not there, or is deleted, is a 404, and one at another revision than `If-Match` names is a 412. */
  const forWriting = (id: string, ifMatch: string | undefined): FakeDocument => {
    const found = rows.get(id)
    if (found === undefined || !live(found)) throw problems.notFound('document')
    if (!ifMatchSatisfied(ifMatch, etagOf(found.view))) {
      throw problems.preconditionFailed(
        `If-Match does not hold the ETag of the current revision. The document is at revision ${found.view.revision}, whose ETag is ${etagOf(found.view)}. Read it again, and send that ETag`,
      )
    }
    return found
  }

  /** A new version of a document: what the write made, kept with the versions the document had. */
  const addVersion = (
    document: FakeDocument,
    version: {
      header: VersionView['header']
      content: Uint8Array
      by: Principal
      changeNote?: string
    },
  ): WrittenDocument => {
    const revision = document.view.revision + 1
    const header = { ...version.header, revision, updated: NOW_STAMPED } as VersionView['header']
    const content = version.content
    const sha = sha256(content)
    document.view = {
      ...document.view,
      header,
      revision,
      sha256: sha,
      size_bytes: content.byteLength,
      updated_at: stamp,
    }
    document.content = content
    document.versions.push({
      view: {
        revision,
        author: version.by.name,
        author_client_id: version.by.kind === 'service' ? version.by.clientId : null,
        created_at: stamp,
        change_note: version.changeNote ?? null,
        sha256: sha,
        size_bytes: content.byteLength,
      },
      header,
      content,
    })
    return { document: document.view, warnings: [] }
  }

  /** The header of a write as the real header module reads it: the file of a Markdown document, or a header sent as JSON. */
  const readHeader = (
    by: Principal,
    document: FakeDocument,
    sent: { content: Uint8Array; header?: unknown },
  ) => {
    const file = fileOf(document.view.path)
    if (file === undefined) throw new Error(`The route let a path through: ${document.view.path}`)
    const context = contextOf(by, document.view.path, storedOf(document.view))
    return file.kind === 'markdown'
      ? processMarkdownHeader(sent.content, context)
      : processObjectHeader(sent.header, context)
  }

  /** The version of a document with a number, or what is missing for there to be one. */
  const versionOf = <T>(
    id: string,
    revision: number,
    found: (version: FakeVersion, document: FakeDocument) => T,
  ): VersionFound<T> => {
    const document = rows.get(id)
    if (document === undefined || !live(document)) return { missing: 'document' }
    const version = document.versions.find((candidate) => candidate.view.revision === revision)
    return version === undefined ? { missing: 'version' } : { value: found(version, document) }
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
      const id = nextId()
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
      const sha = sha256(content)
      const document: DocumentView = {
        id,
        path: input.path,
        collection: collectionOf(input.path),
        media_type: file.mediaType,
        size_bytes: content.byteLength,
        sha256: sha,
        revision: 1,
        index_status: 'pending',
        indexed_revision: null,
        aliases: [],
        created_at: stamp,
        updated_at: stamp,
        header: result.header,
      }
      add({
        view: document,
        content,
        versions: [
          {
            view: {
              revision: 1,
              author: by.name,
              author_client_id: by.kind === 'service' ? by.clientId : null,
              created_at: stamp,
              change_note: null,
              sha256: sha,
              size_bytes: content.byteLength,
            },
            header: result.header,
            content,
          },
        ],
      })
      return { document, warnings: result.warnings }
    },

    async get(id) {
      calls.get.push(id)
      const found = rows.get(id)
      return found !== undefined && live(found) ? found.view : undefined
    },

    async content(id, options) {
      calls.content.push(id)
      calls.contentLinks.push({ id, links: options?.links })
      const found = rows.get(id)
      if (found === undefined || !live(found)) return undefined
      const mode = options?.links ?? 'original'
      if (mode === 'resolved' && found.links !== undefined && found.links.length > 0) {
        const rewritten = rewriteLinks(
          found.content,
          found.links.map((link) => ({
            kind: link.kind,
            targetKind: link.target_kind,
            fragment: link.fragment,
            resolvedDocumentId: link.resolved_document_id,
            resolvedAssetId: link.resolved_asset_id,
            resolvedAssetName: link.resolved_asset_name,
            startOffset: link.start_offset,
            endOffset: link.end_offset,
          })),
          PUBLIC_BASE_URL,
          found.view.id,
        )
        return {
          view: found.view,
          body: rewritten,
          sizeBytes: rewritten.byteLength,
        }
      }
      return {
        view: found.view,
        body: found.content,
        sizeBytes: found.content.byteLength,
      }
    },

    async links(id): Promise<DocumentLinksView | undefined> {
      calls.links.push(id)
      const found = rows.get(id)
      if (found === undefined || !live(found)) return undefined
      return {
        document_id: found.view.id,
        current_revision: found.view.revision,
        index_status: found.view.index_status,
        indexed_revision: found.view.indexed_revision,
        links: found.links ?? [],
      }
    },

    async resolve(reference) {
      calls.resolve.push(reference)
      const target = referenceIn(reference)
      const found =
        'id' in target
          ? rows.get(target.id)
          : (byPath(target.path) ?? (target.path === '' ? undefined : byAlias(target.path)))
      if (found === undefined || !live(found)) return undefined
      const resolved: ResolvedDocument = {
        document: found.view,
        resolved_by: 'id' in target ? 'id' : found.view.path === target.path ? 'path' : 'alias',
      }
      return resolved
    },

    async replace(id, replacement, by, requestId, ifMatch) {
      calls.replace.push({ id, ifMatch, replacement, by, requestId })
      const document = forWriting(id, ifMatch)
      // A file that is the one stored changes nothing, as in the service (FR-V4).
      if (sha256(replacement.content) === document.view.sha256) {
        return { document: document.view, warnings: [] }
      }
      // Whether the header says approved is read before the module refuses it in its own words.
      const inFile =
        fileOf(document.view.path)?.kind === 'markdown' ? readFile(replacement.content) : undefined
      refuseApprovalBy(
        by,
        inFile === undefined
          ? (replacement.header as { status?: unknown } | null)?.status
          : inFile.status,
        document.view.header.status,
        inFile?.statusAt,
      )
      const result = await readHeader(by, document, replacement)
      if (!result.ok) throw problems.headerValidation(result.issues)
      return addVersion(document, {
        header: result.header,
        content: result.content ?? replacement.content,
        by,
        changeNote: replacement.changeNote,
      })
    },

    async patch(id, changes, by, requestId, ifMatch) {
      calls.patch.push({ id, ifMatch, changes, by, requestId })
      const document = forWriting(id, ifMatch)
      // A move, as in the service: the path must be free among the documents that are not deleted, name the same kind of file, and the path the document had becomes a former path of it, and stops being one of any other document.
      const file = fileOf(document.view.path)
      if (file === undefined) throw new Error(`The route let a path through: ${document.view.path}`)
      const path = changes.path
      if (path !== undefined && path !== document.view.path) {
        const faults = faultsOfOtherFile(path, file, 'move')
        if (faults.length > 0) throw problems.requestValidation(faults)
        const taken = byPath(path)
        if (taken !== undefined) {
          throw problems.conflict(
            `A document that is not deleted has this path already: ${path}. Choose another path`,
          )
        }
        const former = document.view.path
        const hadItAsFormer = byAlias(path)
        if (hadItAsFormer !== undefined) {
          hadItAsFormer.view = {
            ...hadItAsFormer.view,
            aliases: hadItAsFormer.view.aliases.filter((alias) => alias !== path),
          }
        }
        document.view = {
          ...document.view,
          path,
          collection: collectionOf(path),
          aliases: [...document.view.aliases.filter((alias) => alias !== path), former],
          // The collection of the header follows the path.
          header: { ...document.view.header, collection: collectionOf(path) },
        }
      }
      // As in the service, the change is merged into the header without the fields the service owns: a move changes its former paths, which the document had otherwise repeated.
      const merged = mergePatch(withoutServiceFields(document.view.header), changes.header ?? {})
      refuseApprovalBy(by, (merged as { status?: unknown }).status, document.view.header.status)
      const result = await processObjectHeader(
        merged,
        contextOf(by, document.view.path, storedOf(document.view)),
      )
      if (!result.ok) throw problems.headerValidation(result.issues)
      // A change that changes nothing writes nothing (FR-V4).
      if (sameAuthoredHeader(result.header, document.view.header)) {
        return { document: document.view, warnings: result.warnings }
      }
      return addVersion(document, {
        header: result.header,
        content: document.content,
        by,
        changeNote: changes.changeNote,
      })
    },

    async versions(id, page) {
      calls.versions.push({ id, page })
      const document = rows.get(id)
      if (document === undefined || !live(document)) return undefined
      const limit = page?.limit ?? 50
      let below: number | undefined
      if (page?.cursor !== undefined) {
        const named = valueInCursor(page.cursor)?.revision
        if (typeof named !== 'number' || !Number.isInteger(named) || named < 1) {
          throw problems.requestValidation([
            {
              path: 'query.cursor',
              message:
                'is not a cursor this service gave. Send the next_cursor of an answer as it is',
            },
          ])
        }
        below = named
      }
      const eligible = [...document.versions]
        .reverse()
        .filter((version) => below === undefined || version.view.revision < below)
      const shown = eligible.slice(0, limit)
      const last = shown.at(-1)?.view.revision
      const list: VersionList = {
        current_revision: document.view.revision,
        versions: shown.map((version) => version.view),
        next_cursor:
          eligible.length > limit && last !== undefined ? cursorOf({ revision: last }) : null,
      }
      return list
    },

    async version(id, revision) {
      calls.version.push([id, revision, false])
      return versionOf(id, revision, (version) => ({ ...version.view, header: version.header }))
    },

    async versionContent(id, revision) {
      calls.version.push([id, revision, true])
      return versionOf(id, revision, (version, document) => ({
        version: { ...version.view, header: version.header },
        path: document.view.path,
        body: new Blob([version.content]).stream(),
      }))
    },

    async revert(id, reversion, by, requestId, ifMatch) {
      calls.revert.push({ id, ifMatch, reversion, by, requestId })
      const document = forWriting(id, ifMatch)
      const old = document.versions.find((version) => version.view.revision === reversion.revision)
      if (old === undefined) throw problems.notFound('version')
      // The current version written again changes nothing.
      if (old.view.revision === document.view.revision) {
        return { document: document.view, warnings: [] }
      }
      refuseApprovalBy(by, old.header.status, document.view.header.status)
      return addVersion(document, {
        header: old.header,
        content: old.content,
        by,
        changeNote: reversion.changeNote,
      })
    },

    async delete(id, by, requestId, ifMatch) {
      calls.delete.push({ id, by, requestId, ifMatch })
      const found = rows.get(id)
      if (found === undefined) throw problems.notFound('document')
      if (!live(found)) return 'already-deleted'
      if (!ifMatchSatisfied(ifMatch, etagOf(found.view))) {
        throw problems.preconditionFailed(
          `If-Match does not hold the ETag of the current revision. The document is at revision ${found.view.revision}, whose ETag is ${etagOf(found.view)}. Read it again, and send that ETag`,
        )
      }
      deleted.add(id)
      deletedAt.set(id, new Date().toISOString())
      return 'deleted'
    },

    async restore(id, restoration, by, requestId, ifMatch) {
      calls.restore.push({ id, by, requestId, ifMatch, restoration })
      const found = rows.get(id)
      if (found === undefined) throw problems.notFound('document')
      const expects = () => {
        if (!ifMatchSatisfied(ifMatch, etagOf(found.view))) {
          throw problems.preconditionFailed(
            `If-Match does not hold the ETag of the current revision. The document is at revision ${found.view.revision}, whose ETag is ${etagOf(found.view)}. Read it again, and send that ETag`,
          )
        }
      }
      // A document that is not deleted is answered as it is.
      if (live(found)) {
        expects()
        return { document: found.view }
      }
      expects()
      const path = restoration.path ?? found.view.path
      const taken = byPath(path)
      if (taken !== undefined) {
        throw problems.conflict(
          `A document that is not deleted has the path ${path} since this one was deleted: ${taken.view.id}`,
        )
      }
      if (path !== found.view.path) {
        // The path is the document's again, and no longer a former path of any other document. The one it was deleted from does not become a former path of it.
        const hadItAsFormer = byAlias(path)
        if (hadItAsFormer !== undefined) {
          hadItAsFormer.view = {
            ...hadItAsFormer.view,
            aliases: hadItAsFormer.view.aliases.filter((alias) => alias !== path),
          }
        }
        found.view = { ...found.view, path }
      }
      deleted.delete(id)
      deletedAt.delete(id)
      return { document: found.view }
    },

    async list(query) {
      calls.list.push(query)
      const sort = sortIn(query.sort) as ListingSort
      const position = query.cursor === undefined ? undefined : positionIn(query.cursor, sort)
      if (query.cursor !== undefined && position === undefined) {
        throw problems.requestValidation([{ path: 'query.cursor', message: NOT_A_CURSOR }])
      }
      const matching = [...rows.values()].filter((document) =>
        meets(document, listingFilterIn(query)),
      )
      const ordered = matching.sort((left, right) =>
        compareUnder(sort, left.view, left.view.id, right.view, right.view.id),
      )
      const after =
        position === undefined
          ? ordered
          : ordered.filter((document) =>
              comesAfter(sort, document.view, document.view.id, position),
            )
      const limit = query.limit ?? DEFAULT_PAGE_SIZE
      const shown = after.slice(0, limit)
      const last = shown.at(-1)
      return {
        documents: shown.map((document) => ({
          ...document.view,
          deleted_at: deletedAt.get(document.view.id) ?? null,
        })),
        next_cursor:
          after.length > limit && last !== undefined
            ? cursorAfter(sort, last.view, last.view.id)
            : null,
        count: query.count === 'true' ? matching.length : null,
      }
    },

    async folders(query) {
      calls.folders.push(query)
      const prefix = folderIn(query)
      // The path of this query names the folder, and is no filter of the documents counted under it.
      const { path: _path, ...filter } = listingFilterIn(query)
      const counts = new Map<string, number>()
      for (const document of rows.values()) {
        if (!meets(document, filter) || !document.view.path.startsWith(`${prefix}/`)) continue
        // A document in the folder itself has only its file name after the prefix, and makes no folder.
        const rest = document.view.path.slice(prefix.length + 1)
        if (!rest.includes('/')) continue
        const name = rest.split('/')[0] as string
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }
      const byName = [...counts].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      )
      return {
        path: prefix,
        folders: byName.map(([name, count]) => ({ path: `${prefix}/${name}`, count })),
      }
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

/** A document as the tests make one: a copy of the example document, with the file it stores and the one version it has. */
export function aDocument(
  overrides: Partial<DocumentView> = {},
  content: Uint8Array = EXAMPLE_BYTES,
): FakeDocument {
  const view: DocumentView = {
    ...EXAMPLE_DOCUMENT,
    size_bytes: content.byteLength,
    sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex'),
    ...overrides,
  }
  return {
    view,
    content,
    versions: [
      {
        view: {
          revision: view.revision,
          author: view.header.authors[0] ?? 'my-pipeline',
          author_client_id: null,
          created_at: view.created_at,
          change_note: null,
          sha256: view.sha256,
          size_bytes: view.size_bytes,
        },
        header: view.header,
        content,
      },
    ],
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
