/**
 * What the indexer derives from a document (architecture.md, section 6.3):
 * its sections, its links and its chunks. Derived data is rebuilt for every
 * revision that is indexed, and is never edited.
 *
 * Like the rest of `domain/`, this depends on nothing but what the header
 * module and Zod define, because the portal is to share it.
 */

// ---- Sections ----

/** A heading of a document, and what follows it down to the next heading of its level or above: one row of the outline. */
export interface SectionRow {
  /** The place of the heading in the document, from 1. */
  readonly ord: number
  /** From 1 to 6. */
  readonly depth: number
  /** The text of the heading as a reader sees it, in one line. */
  readonly headingText: string
  /** The anchor GitHub gives the heading (prd.md, FR-K4: a fragment of a link is checked against these). */
  readonly slug: string
  /** Where the section starts in the stored file, at its heading: a byte offset. */
  readonly startOffset: number
  /** Where the section ends: the start of the next heading of its level or above, or the end of the file. */
  readonly endOffset: number
}

// ---- Links ----

/**
 * Where a reference is written. The target of a link by reference stands in
 * its definition, which has the row: a use such as `[text][id]` has none,
 * since there is nothing to rewrite where the text stands.
 */
export const linkKinds = ['link', 'image', 'definition', 'autolink', 'wiki', 'html'] as const
export type LinkKind = (typeof linkKinds)[number]

/**
 * What a target names (architecture.md, section 6.4). An `id`, a `path` and
 * a `fragment` are resolved inside the service: a document by its id, a
 * document by its path or a former path, and a part of the document that
 * holds the link. Everything with a scheme of its own, and a
 * protocol-relative address, is `external` and is never looked up.
 */
export const targetKinds = ['external', 'fragment', 'id', 'path'] as const
export type TargetKind = (typeof targetKinds)[number]

/** A reference with its position (FR-K2): one row of `document_links`, before its target is resolved. */
export interface LinkRow {
  readonly kind: LinkKind
  /** The target as the file writes it. This is what the rewriting of links replaces. */
  readonly rawTarget: string
  /** The target as the parser reads it: character references and backslash escapes decoded. */
  readonly target: string
  readonly targetKind: TargetKind
  /** What follows the first `#` of the target; null when it has none. */
  readonly fragment: string | null
  /** Where the target stands in the stored file: byte offsets, the end one past its last byte. */
  readonly startOffset: number
  readonly endOffset: number
  /** The line and the column of the target in the file, from 1. The column counts UTF-16 units, as an issue of a header does. */
  readonly line: number
  readonly column: number
}

/** A link whose target was looked up in the store. */
export interface ResolvedLink extends LinkRow {
  /**
   * The document that is not deleted and has this id, has this path, or had
   * it. Null when none does, and for a target that names an asset or no
   * document. How it was found is read from the document at any time after:
   * its id, its path, or a path it no longer has.
   */
  readonly resolvedDocumentId: string | null
  /**
   * The live asset of the referring document whose name matches the target
   * (architecture.md, section 6.4). Null when the target resolves to a
   * document, is external/fragment, or matches no live asset.
   */
  readonly resolvedAssetId: string | null
}

// ---- Chunks ----

/**
 * Where the text of a chunk comes from. `document` is the file of the
 * document; `header` is a document with no text of its own, whose chunk
 * holds its title and summary alone (a PDF, a spreadsheet). A text asset
 * indexed with its document is `asset:<name>`, which R2.8 adds (FR-A7).
 */
export const chunkSources = ['document', 'header'] as const
export type ChunkSource = (typeof chunkSources)[number]

/** A piece of the text of a document, small enough to be searched and embedded. */
export interface ChunkRow {
  /** The section the chunk stands in: `ord` of a row of the outline. Null for the text before the first heading. */
  readonly sectionOrd: number | null
  /** The headings above the chunk, outermost first, as `Install › Configuration`. Empty before the first heading. */
  readonly headingPath: string
  /** The text as a reader sees it, without the markup. Empty for a chunk of the header alone. */
  readonly text: string
  /** How many tokens the text has, by the tokenizer the indexer counts with (D-10). */
  readonly tokenCount: number
  readonly source: ChunkSource
}

/**
 * What one revision of the file of a document gives the search index
 * (architecture.md, section 6.3). The indexer derives it from the file alone
 * (R1.8), and the store replaces the rows of the document with it (FR-I4).
 *
 * The title and the summary are not part of it: they are the columns of the
 * document, and the store adds them to every chunk when it computes the
 * search vector. A document whose file is not text, a PDF or a spreadsheet,
 * has no chunk here and is indexed by its title and summary alone.
 */
export interface DerivedDocument {
  readonly sections: readonly SectionRow[]
  readonly links: readonly LinkRow[]
  /** Empty for a file that is not text, and for one with no text. */
  readonly chunks: readonly ChunkRow[]
  /** The file is not UTF-8. The offsets of a file like this cannot be trusted, so nothing was taken from it, and it is indexed by its title and summary alone. */
  readonly unreadable?: 'not-utf8'
}

/**
 * The most a heading path is long, in characters. A chunk of a section under
 * headings that fill half the file would repeat them; the innermost ones are
 * kept, which are the ones that say where the chunk is.
 */
export const MAX_HEADING_PATH_LENGTH = 512

/** What stands between two headings of a path. */
export const HEADING_SEPARATOR = ' › '

/** What stands before the innermost headings of a path that was cut, to say that others stand before them. */
const ELLIPSIS = `…${HEADING_SEPARATOR}`

/** The path of the headings above a chunk: `Install › Configuration`, outermost first. */
export function headingPath(headings: readonly string[]): string {
  const path = headings.join(HEADING_SEPARATOR)
  if (path.length <= MAX_HEADING_PATH_LENGTH) return path
  // The innermost headings stay, and an ellipsis says that others stand before them.
  let kept = MAX_HEADING_PATH_LENGTH - ELLIPSIS.length
  // The cut falls inside a character outside the Basic Multilingual Plane: the character is left out whole, since half of one is no character the store can keep.
  const first = path.charCodeAt(path.length - kept)
  if (first >= 0xdc00 && first <= 0xdfff) kept -= 1
  return ELLIPSIS + path.slice(-kept)
}

/** The id of a chunk (architecture.md, section 5.2): the same on every index of the same revision, so that a vector can name it. */
export function chunkId(documentId: string, revision: number, ord: number): string {
  return `${documentId}:${revision}:${ord}`
}

/**
 * The text-search configuration a document is indexed and searched with, by
 * the `language` of its header (D-08; FR-S9 is R2's to extend). English
 * stems its words; every other language is read with `simple`, which keeps
 * each word as it is and drops nothing.
 */
export function textSearchConfig(language: string): 'english' | 'simple' {
  return language.toLowerCase().split('-')[0] === 'en' ? 'english' : 'simple'
}
