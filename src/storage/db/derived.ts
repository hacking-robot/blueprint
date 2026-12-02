import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { assetNameIn } from '../../domain/assets'
import {
  type ChunkRow,
  chunkId,
  type DerivedDocument,
  type LinkRow,
  type ResolvedLink,
  type SectionRow,
  textSearchConfig,
} from '../../domain/derived'
import { pathTargetIn } from '../../domain/documents'
import type { Executor } from './index'
import {
  assets,
  documentAliases,
  documentChunks,
  documentLinks,
  documentSections,
  documents,
} from './schema'

/**
 * The rows the indexer derives from a document (architecture.md, sections
 * 5.1 and 6.3): its outline, its references and its chunks. One indexing
 * replaces all the rows of the document, in the transaction of the caller.
 *
 * The rows are written for the current revision of the document only
 * (FR-I4). The revision is checked under the lock of the document, the same
 * lock a write takes, so a write that makes a newer version waits for the
 * indexing to end, and an indexing that starts after the write sees the new
 * revision and writes nothing. A reader is still given only the chunks of
 * the revision the document is at, since the jobs of two revisions may be
 * done by two workers at once.
 */

/** What an indexing of a revision is asked to write. */
export interface DerivedRevision {
  readonly documentId: string
  /** The revision the file was read from. */
  readonly revision: number
  readonly derived: DerivedDocument
}

/** How many rows a statement writes at most, and how many values one lookup names at most. PostgreSQL takes 65,535 parameters in a statement, and a chunk takes fourteen. */
const ROWS_A_STATEMENT = 1000

/**
 * Replaces the derived rows of a document with those of a revision.
 *
 * - `written`: the rows of the revision stand in the tables, and the rows of
 *   the revision before are gone.
 * - `superseded`: the document has left that revision, so nothing was
 *   written; the rows it has are those the newer revision will get.
 * - `deleted`: the document is deleted, so nothing was written. Its file and
 *   its rows stay as the deletion left them, and a restoring queues a job of
 *   its own (R1.6).
 * - `missing`: no document has the id.
 *
 * The target of every link is looked up here, once, among the documents
 * that are not deleted (architecture.md, section 6.4): by its id, by its
 * path, or by a path it had before. A document created later is not found
 * by a link written before it (FR-K5 recomputes referrers, in R2).
 */
export async function replaceDerived(
  db: Executor,
  input: DerivedRevision,
): Promise<'written' | 'superseded' | 'deleted' | 'missing'> {
  const { documentId, revision, derived } = input
  // The lock is held until the transaction ends, as the lock of a write is.
  const rows = await db
    .select({
      path: documents.path,
      language: documents.language,
      title: documents.title,
      summary: documents.summary,
      currentRevision: documents.currentRevision,
      deletedAt: documents.deletedAt,
    })
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1)
    .for('update')
  const document = rows[0]
  if (document === undefined) return 'missing'
  // A deletion sets only `deleted_at`, so this is also what a deletion that landed while the file was being read looks like.
  if (document.deletedAt !== null) return 'deleted'
  if (document.currentRevision !== revision) return 'superseded'

  const links = await resolveLinks(db, documentId, document.path, derived.links)
  await db.delete(documentChunks).where(eq(documentChunks.documentId, documentId))
  await db.delete(documentLinks).where(eq(documentLinks.documentId, documentId))
  await db.delete(documentSections).where(eq(documentSections.documentId, documentId))

  const stamped = derived.sections.map((section) => ({ documentId, revision, ...section }))
  for (const batch of batches(stamped)) await db.insert(documentSections).values([...batch])

  const resolved = links.map((link, index) => ({ documentId, revision, ord: index + 1, ...link }))
  for (const batch of batches(resolved)) await db.insert(documentLinks).values([...batch])

  const config = textSearchConfig(document.language)
  const chunks = derived.chunks.length === 0 ? [headerChunk()] : derived.chunks
  const vectors = chunks.map((chunk, index) => ({
    documentId,
    revision,
    ord: index + 1,
    id: chunkId(documentId, revision, index + 1),
    sectionOrd: chunk.sectionOrd,
    headingPath: chunk.headingPath,
    text: chunk.text,
    tokenCount: chunk.tokenCount,
    source: chunk.source,
    searchVector: searchVector(config, document.title, document.summary, chunk),
  }))
  for (const batch of batches(vectors)) await db.insert(documentChunks).values([...batch])
  return 'written'
}

/** The one chunk of a document with no text of its file: its title and its summary, and nothing else. */
function headerChunk(): ChunkRow {
  return { sectionOrd: null, headingPath: '', text: '', tokenCount: 0, source: 'header' }
}

/**
 * The words of a chunk as PostgreSQL indexes them (D-08): the title of the
 * document with the weight A, its summary and the path of headings with B,
 * and the text of the chunk with C. Computed by the store when the row is
 * written, with the configuration of the document's language.
 */
function searchVector(config: string, title: string, summary: string | null, chunk: ChunkRow) {
  return sql`setweight(to_tsvector(${config}::regconfig, ${title}), 'A')
    || setweight(to_tsvector(${config}::regconfig, ${`${chunk.headingPath}\n${summary ?? ''}`}), 'B')
    || setweight(to_tsvector(${config}::regconfig, ${chunk.text}), 'C')`
}

/**
 * Looks up what each link names. Every id is asked for once and every path
 * once, whatever the number of links that name them, and in batches, as the
 * rows are written: a document may name more targets than a statement takes
 * parameters, a file of 66,000 links to as many documents being under the
 * limit of 2 MiB.
 *
 * A path that holds a null character once its percent-encoding is decoded, as
 * one written `%00` does, is not asked for: no document can have such a path,
 * and the store refuses the character in a parameter. The link resolves to
 * nothing.
 */
async function resolveLinks(
  db: Executor,
  documentId: string,
  documentPath: string,
  links: readonly LinkRow[],
): Promise<ResolvedLink[]> {
  const ids = new Set<string>()
  const assetNames = new Set<string>()
  for (const link of links) {
    if (link.targetKind === 'id') ids.add(link.target.split('#', 1)[0]?.toLowerCase() ?? '')
    else if (link.targetKind === 'path') {
      const candidate = assetNameIn(link.target)
      if (candidate !== undefined) assetNames.add(candidate)
    }
  }
  const byAssetName = new Map<string, string>()
  for (const batch of batches([...assetNames])) {
    const rows = await db
      .select({ id: assets.id, name: assets.name })
      .from(assets)
      .where(
        and(
          eq(assets.documentId, documentId),
          isNull(assets.deletedAt),
          inArray(assets.name, batch),
        ),
      )
    for (const row of rows) byAssetName.set(row.name, row.id)
  }

  const paths = new Set<string>()
  for (const link of links) {
    if (link.targetKind !== 'path') continue
    const candidate = assetNameIn(link.target)
    if (candidate !== undefined && byAssetName.has(candidate)) continue
    const path = pathTargetIn(link.target, documentPath)
    if (!path.includes('\u0000')) paths.add(path)
  }
  const byId = new Set<string>()
  const byPath = new Map<string, string>()
  for (const batch of batches([...ids])) {
    const rows = await db
      .select({ id: documents.id })
      .from(documents)
      .where(and(isNull(documents.deletedAt), inArray(documents.id, batch)))
    for (const row of rows) byId.add(row.id)
  }
  // A path that no live document has may be one a live document had.
  for (const batch of batches([...paths])) {
    const current = await db
      .select({ id: documents.id, path: documents.path })
      .from(documents)
      .where(and(isNull(documents.deletedAt), inArray(documents.path, batch)))
    for (const row of current) byPath.set(row.path, row.id)
    const former = await db
      .select({ alias: documentAliases.alias, id: documents.id })
      .from(documentAliases)
      .innerJoin(documents, eq(documentAliases.documentId, documents.id))
      .where(and(isNull(documents.deletedAt), inArray(documentAliases.alias, batch)))
    // The document that has the path wins over one that had it, as a read of a document resolves.
    for (const row of former) {
      if (!byPath.has(row.alias)) byPath.set(row.alias, row.id)
    }
  }
  return links.map((link) => {
    if (link.targetKind === 'id') {
      const id = link.target.split('#', 1)[0]?.toLowerCase() ?? ''
      return { ...link, resolvedDocumentId: byId.has(id) ? id : null, resolvedAssetId: null }
    }
    if (link.targetKind === 'path') {
      // Step 1 (architecture.md, section 6.4): a live asset of the referring document wins over a sibling document path.
      const candidate = assetNameIn(link.target)
      const assetId = candidate === undefined ? undefined : byAssetName.get(candidate)
      if (assetId !== undefined) {
        return { ...link, resolvedDocumentId: null, resolvedAssetId: assetId }
      }
      const docId = byPath.get(pathTargetIn(link.target, documentPath))
      return { ...link, resolvedDocumentId: docId ?? null, resolvedAssetId: null }
    }
    return { ...link, resolvedDocumentId: null, resolvedAssetId: null }
  })
}

/**
 * Re-resolves `path` links of an already-indexed document's current revision
 * after one of its assets is uploaded, renamed, deleted or restored. Keeps
 * `document_links.resolved_asset_id` (and any document-path fallback) exact
 * without forcing a full re-parse and re-chunk of the parent document.
 */
export async function syncDocumentAssetLinks(
  db: Executor,
  document: {
    readonly id: string
    readonly path: string
    readonly currentRevision: number
    readonly indexStatus: string
    readonly indexedRevision: number | null
  },
): Promise<void> {
  if (document.indexStatus !== 'indexed' || document.indexedRevision !== document.currentRevision) {
    return
  }
  const existing = await db
    .select(linkColumns)
    .from(documentLinks)
    .where(
      and(
        eq(documentLinks.documentId, document.id),
        eq(documentLinks.revision, document.currentRevision),
        eq(documentLinks.targetKind, 'path'),
      ),
    )
    .orderBy(asc(documentLinks.ord))
  if (existing.length === 0) return

  const resolved = await resolveLinks(db, document.id, document.path, existing)
  // One statement for every group of links that resolve alike now, in batches of a thousand: a
  // document may hold tens of thousands of links to one asset, and one statement per link held
  // the lock of the document for 1.5 s for ten thousand (the second review of R1.12).
  const groups = new Map<
    string,
    { resolvedAssetId: string | null; resolvedDocumentId: string | null; ords: number[] }
  >()
  for (let i = 0; i < existing.length; i++) {
    const prev = existing[i]
    const next = resolved[i]
    if (prev === undefined || next === undefined) continue
    if (
      prev.resolvedAssetId === next.resolvedAssetId &&
      prev.resolvedDocumentId === next.resolvedDocumentId
    ) {
      continue
    }
    const key = `${next.resolvedAssetId ?? ''}\u0000${next.resolvedDocumentId ?? ''}`
    const group = groups.get(key) ?? {
      resolvedAssetId: next.resolvedAssetId,
      resolvedDocumentId: next.resolvedDocumentId,
      ords: [],
    }
    group.ords.push(prev.ord)
    groups.set(key, group)
  }
  for (const { resolvedAssetId, resolvedDocumentId, ords } of groups.values()) {
    for (const batch of batches(ords)) {
      await db
        .update(documentLinks)
        .set({ resolvedAssetId, resolvedDocumentId })
        .where(
          and(eq(documentLinks.documentId, document.id), inArray(documentLinks.ord, [...batch])),
        )
    }
  }
}

/** The rows of a document, in batches a statement can take; and the values of one lookup in the same batches, a value being a parameter too. */
function* batches<T>(rows: readonly T[]): Generator<readonly T[]> {
  for (let at = 0; at < rows.length; at += ROWS_A_STATEMENT)
    yield rows.slice(at, at + ROWS_A_STATEMENT)
}

// ---- Reading ----

/** A section as it is stored. */
export interface StoredSection extends SectionRow {
  readonly documentId: string
  readonly revision: number
}

/** A chunk as it is stored, without its search vector, which only PostgreSQL reads. */
export interface StoredChunk extends ChunkRow {
  readonly id: string
  readonly documentId: string
  readonly revision: number
  readonly ord: number
}

const sectionColumns = {
  documentId: documentSections.documentId,
  revision: documentSections.revision,
  ord: documentSections.ord,
  depth: documentSections.depth,
  headingText: documentSections.headingText,
  slug: documentSections.slug,
  startOffset: documentSections.startOffset,
  endOffset: documentSections.endOffset,
}

const linkColumns = {
  documentId: documentLinks.documentId,
  revision: documentLinks.revision,
  ord: documentLinks.ord,
  kind: documentLinks.kind,
  rawTarget: documentLinks.rawTarget,
  target: documentLinks.target,
  targetKind: documentLinks.targetKind,
  fragment: documentLinks.fragment,
  resolvedDocumentId: documentLinks.resolvedDocumentId,
  resolvedAssetId: documentLinks.resolvedAssetId,
  startOffset: documentLinks.startOffset,
  endOffset: documentLinks.endOffset,
  line: documentLinks.line,
  column: documentLinks.column,
}

const chunkColumns = {
  id: documentChunks.id,
  documentId: documentChunks.documentId,
  revision: documentChunks.revision,
  ord: documentChunks.ord,
  sectionOrd: documentChunks.sectionOrd,
  headingPath: documentChunks.headingPath,
  text: documentChunks.text,
  tokenCount: documentChunks.tokenCount,
  source: documentChunks.source,
}

/** The outline of a document as the indexer wrote it: its headings in the order of the file. */
export async function listSections(db: Executor, documentId: string): Promise<StoredSection[]> {
  return db
    .select(sectionColumns)
    .from(documentSections)
    .where(eq(documentSections.documentId, documentId))
    .orderBy(asc(documentSections.ord))
}

/** The links of a document as the indexer wrote them, in the order of the file. */
export async function listLinks(
  db: Executor,
  documentId: string,
): Promise<(ResolvedLink & { readonly ord: number })[]> {
  return db
    .select(linkColumns)
    .from(documentLinks)
    .where(eq(documentLinks.documentId, documentId))
    .orderBy(asc(documentLinks.ord))
}

/** A link of a document's current revision joined against live (non-deleted) target documents and assets. */
export interface LiveLinkRow extends ResolvedLink {
  readonly ord: number
  readonly revision: number
  /** Current path of the resolved live document, or null when unresolved or deleted. */
  readonly resolvedDocumentPath: string | null
  /** Current title of the resolved live document, or null when unresolved or deleted. */
  readonly resolvedDocumentTitle: string | null
  /** Current name of the resolved live asset, or null when unresolved or deleted. */
  readonly resolvedAssetName: string | null
}

const targetDocument = alias(documents, 'target_document')
const targetAsset = alias(assets, 'target_asset')

/**
 * The links of a document at `revision`, in file order, with each resolved
 * document or asset target verified to be live (`deleted_at IS NULL`). A link
 * whose target was soft-deleted after indexing comes back with null resolution
 * fields (architecture.md, section 6.4).
 */
export async function listLiveLinks(
  db: Executor,
  documentId: string,
  revision: number,
): Promise<LiveLinkRow[]> {
  return db
    .select({
      ord: documentLinks.ord,
      revision: documentLinks.revision,
      kind: documentLinks.kind,
      rawTarget: documentLinks.rawTarget,
      target: documentLinks.target,
      targetKind: documentLinks.targetKind,
      fragment: documentLinks.fragment,
      startOffset: documentLinks.startOffset,
      endOffset: documentLinks.endOffset,
      line: documentLinks.line,
      column: documentLinks.column,
      resolvedDocumentId: targetDocument.id,
      resolvedDocumentPath: targetDocument.path,
      resolvedDocumentTitle: targetDocument.title,
      resolvedAssetId: targetAsset.id,
      resolvedAssetName: targetAsset.name,
    })
    .from(documentLinks)
    .leftJoin(
      targetDocument,
      and(
        eq(documentLinks.resolvedDocumentId, targetDocument.id),
        isNull(targetDocument.deletedAt),
      ),
    )
    .leftJoin(
      targetAsset,
      and(
        eq(documentLinks.resolvedAssetId, targetAsset.id),
        eq(targetAsset.documentId, documentLinks.documentId),
        isNull(targetAsset.deletedAt),
      ),
    )
    .where(and(eq(documentLinks.documentId, documentId), eq(documentLinks.revision, revision)))
    .orderBy(asc(documentLinks.ord))
}

/** Live asset identifiers referenced by `documentId` at `revision` (FR-A6). */
export async function referencedAssetIds(
  db: Executor,
  documentId: string,
  revision: number,
): Promise<Set<string>> {
  const rows = await db
    .select({ assetId: targetAsset.id })
    .from(documentLinks)
    .innerJoin(
      targetAsset,
      and(
        eq(documentLinks.resolvedAssetId, targetAsset.id),
        eq(targetAsset.documentId, documentLinks.documentId),
        isNull(targetAsset.deletedAt),
      ),
    )
    .where(and(eq(documentLinks.documentId, documentId), eq(documentLinks.revision, revision)))
  return new Set(rows.map((row) => row.assetId))
}

/** The chunks of a document as the indexer wrote them, in the order of the file. */
export async function listChunks(db: Executor, documentId: string): Promise<StoredChunk[]> {
  return db
    .select(chunkColumns)
    .from(documentChunks)
    .where(eq(documentChunks.documentId, documentId))
    .orderBy(asc(documentChunks.ord))
}
