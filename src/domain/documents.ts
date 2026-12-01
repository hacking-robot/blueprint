import { z } from 'zod'
import {
  collectionAddressIn,
  type EffectiveHeader,
  effectiveHeaderSchemas,
  KEY_NOT_KEPT,
} from '../markdown/header/schema'
import type { ProblemIssue } from './problems'
import { storable, wholeCharacters } from './text'

/**
 * What a document is, for the API and for the store (prd.md, section 6 and
 * FR-D1, FR-D2, FR-D7, FR-D8; architecture.md, section 9.2).
 *
 * A document is a file with a header, at a path inside a collection. A
 * Markdown file carries its header as frontmatter; a file of another allowed
 * type is given its header as JSON. Like the schemas of the header, these
 * depend on nothing but Zod, because the portal is to share them.
 */

// ---- The path ----

/** The most a path may be long, in characters. Every character is ASCII, so it is its length in bytes too. */
export const MAX_PATH_LENGTH = 1024
/** The most a segment of a path may be long. */
export const MAX_SEGMENT_LENGTH = 200

/** A segment of a path: letters, digits, `.`, `_` and `-`, starting with a letter or a digit. So no dot file, no `..`, no space. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * The path of a document: `<segment>/<collection slug>/…/file.ext`, as
 * `applications/checkout/prd/checkout-v2.md`, without a leading slash. The
 * first two segments are the address of its collection (prd.md, section 6).
 *
 * Fixed here where prd.md is silent: which characters a segment may hold. A
 * path is written in a header, in a link, in a URL and in the `Location` and
 * `Content-Disposition` headers of an answer, so it holds nothing that any of
 * them would have to escape.
 */
export const documentPath = z
  .string()
  .max(MAX_PATH_LENGTH, `is longer than ${MAX_PATH_LENGTH} characters`)
  .check((ctx) => {
    const path = ctx.value
    const refuse = (message: string) => {
      ctx.issues.push({ code: 'custom', input: path, message })
    }
    const segments = path.split('/')
    if (segments.length < 3) {
      return refuse(
        'names no file inside a collection. A path is the address of a collection, then the file: applications/checkout/architecture.md',
      )
    }
    for (const segment of segments) {
      const fault = segmentFault(segment)
      if (fault !== undefined) return refuse(fault)
    }
    if (collectionAddressIn(segments.slice(0, 2).join('/')) === undefined) {
      return refuse(
        'does not start with the address of a collection, as applications/checkout. The first part is initiatives, applications or infrastructure, and the second is the slug of a collection',
      )
    }
    // The dot of a file that starts with one, `.gitignore`, is not the dot of an extension.
    const name = segments.at(-1) ?? ''
    const dot = name.lastIndexOf('.')
    if (dot <= 0 || dot === name.length - 1) {
      return refuse(`names no file type: "${name}" has no extension, such as .md`)
    }
    const extension = name.slice(dot + 1)
    if (!isFileExtension(extension)) {
      return refuse(
        `ends in ".${extension}", which is not a file type a document may have. A document is one of: ${fileExtensions.join(', ')}`,
      )
    }
  })
  .describe(
    'Where the document lives, without a leading slash: the address of its collection, then folders and the file, as applications/checkout/prd/checkout-v2.md. Unique among the documents that are not deleted.',
  )

/** What is wrong with one segment of a path; `undefined` when a document can be kept under it. */
function segmentFault(segment: string): string | undefined {
  if (segment.length > MAX_SEGMENT_LENGTH) {
    return `has a segment longer than ${MAX_SEGMENT_LENGTH} characters: "${segment.slice(0, 40)}…"`
  }
  if (!SEGMENT.test(segment)) {
    return `has a segment that is not a name the service can keep: "${segment}". Use letters, digits, ".", "_" and "-", starting with a letter or a digit`
  }
  return undefined
}

/**
 * The prefix of the path of a documents: what a folder is named by (FR-L1,
 * FR-L7). The address of a collection (`applications/checkout`), a folder
 * under it (`applications/checkout/prd`), or a folder deeper down. One segment
 * alone names every collection of a kind (`applications`). A document is under
 * a prefix when its path starts with the prefix and a slash, so that
 * `applications/checkout` does not match `applications/checkout-v2`.
 *
 * A slash at the start and one at the end are tolerated, as a header writes a
 * path, and mean nothing.
 */
export const pathPrefix = storable(
  z.string().max(MAX_PATH_LENGTH, `is longer than ${MAX_PATH_LENGTH} characters`),
)
  .check((ctx) => {
    const trimmed = ctx.value.replace(/^\//, '').replace(/\/$/, '')
    if (trimmed === '') {
      ctx.issues.push({ code: 'custom', input: ctx.value, message: 'is empty' })
      return
    }
    for (const segment of trimmed.split('/')) {
      const fault = segmentFault(segment)
      if (fault !== undefined) {
        ctx.issues.push({ code: 'custom', input: ctx.value, message: fault })
        return
      }
    }
  })
  .describe(
    'A folder, as the path of a document writes it, without the file: the address of a collection, applications/checkout, or a folder under it, applications/checkout/prd. A document is under a folder when its path starts with the folder, and those of every folder below are under it too.',
  )

/** The prefix as the service compares it: without the slash at either end. */
export function prefixIn(path: string): string {
  return path.replace(/^\//, '').replace(/\/$/, '')
}

// ---- The file ----

/** How a file carries its header, and how it is read. */
export type FileKind = 'markdown' | 'text' | 'binary'

/**
 * The file types a document may have (FR-D7), by extension.
 *
 * Fixed here where prd.md says only that file types follow an allowlist. A
 * document is something people read next to its header: Markdown, text
 * formats and the formats an office suite writes. An image is an asset of a
 * document, not a document. Active content and programs are neither: HTML,
 * SVG and scripts are refused as assets are (FR-A2), and nothing here runs.
 */
export const documentFileTypes = {
  md: { kind: 'markdown', mediaType: 'text/markdown' },
  markdown: { kind: 'markdown', mediaType: 'text/markdown' },
  txt: { kind: 'text', mediaType: 'text/plain' },
  csv: { kind: 'text', mediaType: 'text/csv' },
  json: { kind: 'text', mediaType: 'application/json' },
  yaml: { kind: 'text', mediaType: 'application/yaml' },
  yml: { kind: 'text', mediaType: 'application/yaml' },
  pdf: { kind: 'binary', mediaType: 'application/pdf' },
  docx: {
    kind: 'binary',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  pptx: {
    kind: 'binary',
    mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  },
  xlsx: {
    kind: 'binary',
    mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
} as const satisfies Record<string, { kind: FileKind; mediaType: string }>

export type FileExtension = keyof typeof documentFileTypes

/** The extensions a document may have, in the order of the table. */
export const fileExtensions = Object.keys(documentFileTypes) as FileExtension[]

const EXTENSIONS: ReadonlySet<string> = new Set(fileExtensions)

export function isFileExtension(value: string): value is FileExtension {
  return EXTENSIONS.has(value)
}

/** The extension of a file name, when a document may have it; `undefined` when there is none, or when it is one the table does not hold. It is read with regard to case: `.MD` is not `.md`. */
export function extensionOf(name: string): FileExtension | undefined {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return undefined
  const extension = name.slice(dot + 1)
  return isFileExtension(extension) ? extension : undefined
}

export interface DocumentFile {
  readonly extension: FileExtension
  readonly kind: FileKind
  /** As the service stores and names it. A text type is served with its charset. */
  readonly mediaType: string
}

/** What kind of document the file at a path makes; `undefined` when its extension is not one a document may have. */
export function fileOf(path: string): DocumentFile | undefined {
  const extension = extensionOf(path.slice(path.lastIndexOf('/') + 1))
  if (extension === undefined) return undefined
  const { kind, mediaType } = documentFileTypes[extension]
  return { extension, kind, mediaType }
}

/**
 * Whether a path names the file a document has. A move or a restoring keeps
 * the file as it is, so the path must name the same type of file: `.md` and
 * `.markdown` are the same file, and `.md` and `.txt` are not. The issue is
 * named as a route names it, under `body`, and `what` says which of the two
 * keeps the file (the message of a restoring said "a move" until the review
 * of R1.6).
 */
export function faultsOfOtherFile(
  path: string,
  file: DocumentFile,
  what: 'move' | 'restoring',
): ProblemIssue[] {
  const target = fileOf(path)
  if (target !== undefined && target.kind === file.kind && target.mediaType === file.mediaType) {
    return []
  }
  return [
    {
      path: 'body.path',
      message:
        target === undefined
          ? 'names a file that is not of a type a document may have'
          : `names a .${target.extension} file, and the document is a .${file.extension} file. ${what === 'move' ? 'A move' : 'A restoring'} keeps the file as it is: end the path in .${file.extension}${file.kind === 'markdown' ? ' or .markdown' : ''}`,
    },
  ]
}

/** The address of the collection a document lives in: the first two segments of its path. */
export function collectionOf(path: string): string {
  return path.split('/').slice(0, 2).join('/')
}

/** How a stored document is served: the `Content-Type` of the answer, and its `Content-Disposition` when it is a download. */
export function servingOf(
  file: DocumentFile,
  path: string,
): {
  contentType: string
  disposition: string | undefined
} {
  const text = file.mediaType.startsWith('text/')
  return {
    contentType: text ? `${file.mediaType}; charset=utf-8` : file.mediaType,
    // Markdown and text are read in the browser. The rest is a download: nothing active is ever served inline (NFR-6).
    disposition:
      file.kind === 'binary'
        ? `attachment; filename="${path.slice(path.lastIndexOf('/') + 1)}"`
        : undefined,
  }
}

// ---- Creating ----

/** An issue of a header, as a write reports it (FR-H8): a field and what is wrong, with its place when the header is in a file. */
export const headerIssueSchema = z
  .object({
    path: z
      .string()
      .describe('The field, as a path from the header: status, prd.applications.1, labels.team.'),
    message: z.string(),
    line: z.number().int().optional(),
    column: z.number().int().optional(),
  })
  .meta({ ref: 'HeaderIssue' })

/** What creates a document, as the route hands it to the service once the rules above are checked. */
export interface NewDocument {
  readonly path: string
  /** The file, as it was sent. */
  readonly content: Uint8Array
  /** The header as JSON, for a document whose file holds none. */
  readonly header?: unknown
}

/** Where the parts of a new document come from, for the rules that need no store. */
export interface NewDocumentParts {
  /** Whether a header was sent as JSON. */
  readonly header: boolean
  /** Whether the file can travel as it is. It can in multipart; in JSON it is text. */
  readonly binary: boolean
}

/**
 * What is wrong with a new document before its header is read and before
 * anything is stored (FR-D1, FR-D7). The issues are named as the route names
 * them, under `body`, so that the two ways of sending a document, JSON and
 * multipart, report the same.
 *
 * A Markdown document carries its header in its file, so it sends none. A
 * document of any other type is given its header as JSON. A file of a binary
 * type travels only as multipart.
 */
export function faultsOfNewDocument(path: string, parts: NewDocumentParts): ProblemIssue[] {
  const issues: ProblemIssue[] = []
  const parsed = documentPath.safeParse(path)
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({ path: 'body.path', message: issue.message }))
  }
  const file = fileOf(path) as DocumentFile
  if (file.kind === 'markdown' && parts.header) {
    issues.push({
      path: 'body.header',
      message:
        'was sent, but a Markdown document carries its header in its file, as frontmatter. Send none',
    })
  }
  if (file.kind !== 'markdown' && !parts.header) {
    issues.push({
      path: 'body.header',
      message: `is required: a file of type .${file.extension} holds no header, so the document is given its header as JSON`,
    })
  }
  if (file.kind === 'binary' && !parts.binary) {
    issues.push({
      path: 'body.path',
      message: `ends in .${file.extension}, a file that is not text, so it cannot travel in a JSON body. Send the document as multipart/form-data`,
    })
  }
  return issues
}

/**
 * The largest request body the application reads. A document of the limit
 * takes six times its size at most to be written as JSON, since every byte
 * of it may become a six-character escape, and the envelope takes a little
 * more. A body over this is refused before it is buffered (D-02).
 */
export function requestBodyLimit(documentBytes: number): number {
  return 6 * documentBytes + 128 * 1024
}

/**
 * The largest body `Bun.serve` accepts at all: strictly above the application's
 * document and asset upload limits, and never below 64 MiB. Above it Bun
 * answers 413 on its own, without problem details.
 */
export function serverBodyLimit(documentBytes: number, assetBytes = 0): number {
  const assetLimit = assetBytes > 0 ? 4 * assetBytes + 128 * 1024 + 1024 * 1024 : 0
  return Math.max(64 * 1024 * 1024, requestBodyLimit(documentBytes) + 1024 * 1024, assetLimit)
}

// ---- Reading ----

/** The state of a document's index (FR-I2). Until the worker of R1.9 exists, every document is `pending`. */
export const indexStatuses = ['pending', 'indexing', 'indexed', 'failed'] as const
export type IndexStatus = (typeof indexStatuses)[number]

/**
 * The effective header of a document, for the reference (FR-H5): one of the
 * six schemas of the header module, by the `type` the header names.
 */
export const effectiveHeader = z
  .union([
    effectiveHeaderSchemas.prd,
    effectiveHeaderSchemas.architecture,
    effectiveHeaderSchemas.adr,
    effectiveHeaderSchemas.rfc,
    effectiveHeaderSchemas.runbook,
    effectiveHeaderSchemas.guide,
  ])
  .describe(
    'The effective header: what was sent, with its defaults and the fields the service stamps.',
  )

/** A document as the API shows it. */
export const documentSchema = z
  .object({
    id: z
      .string()
      .uuid()
      .describe(
        'Immutable, and never given to another document. A UUIDv7, which carries the time of its creation.',
      ),
    path: z.string(),
    collection: z
      .string()
      .describe(
        'The address of the collection the document lives in: the first two segments of its path.',
      ),
    media_type: z
      .string()
      .describe(
        'The type of the file, as the service names it. A Markdown document is text/markdown.',
      ),
    size_bytes: z
      .number()
      .int()
      .describe('The size of the file of the current revision, in bytes.'),
    sha256: z
      .string()
      .describe('The SHA-256 of the file of the current revision, as 64 hex characters.'),
    revision: z.number().int().describe('The number of the current version, from 1.'),
    index_status: z.enum(indexStatuses),
    indexed_revision: z
      .number()
      .int()
      .nullable()
      .describe('The revision the search index holds. Null while none is indexed.'),
    aliases: z
      .array(z.string())
      .describe('Former paths of the document, which still resolve to it.'),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    header: effectiveHeader,
  })
  .meta({ ref: 'Document' })

/** A document as the API shows it. The header is typed as the header module types it. */
export type DocumentView = Omit<z.output<typeof documentSchema>, 'header'> & {
  header: EffectiveHeader
}

/** What the service knows about the stored file of a document, for the route that serves it. */
export interface DocumentContent {
  readonly view: DocumentView
  /** The bytes of the current revision (or with resolved links rewritten), as a stream or buffer. */
  readonly body: ReadableStream<Uint8Array> | Uint8Array
  /** The byte length of `body`, which differs from `view.size_bytes` when `links=resolved` rewrites URLs. */
  readonly sizeBytes: number
}

/** What a write of a document answers (FR-H8): the document as it is after the write, and a warning for each document its header refers to that does not exist. A creation answers 201 with it, and a write on a document that exists 200. */
export const writtenDocumentSchema = z
  .object({
    document: documentSchema,
    warnings: z
      .array(headerIssueSchema)
      .describe('References to documents that do not exist. They do not stop the write.'),
  })
  .meta({ ref: 'WrittenDocument' })

/** An issue of a header, as a write reports it. */
export type HeaderWarning = z.output<typeof headerIssueSchema>

export type WrittenDocument = { document: DocumentView; warnings: readonly HeaderWarning[] }

/** The header of the create request in JSON: the path, the file as text, and the header when the file holds none. An unknown key is refused. */
export const createDocumentRequest = z
  .strictObject({
    path: documentPath,
    // Text that becomes the bytes of a file: half of a surrogate pair would be stored as another character (found in the review of R1.4).
    content: wholeCharacters(z.string()).describe(
      'The file, as text. A Markdown document is the whole file, its header included.',
    ),
    header: z
      .unknown()
      .optional()
      .describe(
        'The header of a document whose file is not Markdown, as JSON. It has the fields of a header, and no positions. A Markdown document sends none.',
      ),
  })
  .meta({ ref: 'CreateDocumentRequest' })

/**
 * The one thing a document is resolved by (FR-D8): its id, its path, or one of
 * its former paths. A text the store could not compare it with is refused
 * before it is asked for.
 */
export const documentReference = storable(
  z
    .string()
    .min(1, 'is empty')
    .max(MAX_PATH_LENGTH + 1),
).describe(
  'A document id, its path, or a former path of it. A path may start with a slash, as a header writes it, and anything from a # on is left out: it names a part of the document.',
)

/** How a reference was resolved. */
export const resolvedBy = ['id', 'path', 'alias'] as const
export type ResolvedBy = (typeof resolvedBy)[number]

/** The answer of a resolution (FR-D8): the document, and what its reference turned out to be. */
export const resolvedDocumentSchema = z
  .object({
    document: documentSchema,
    resolved_by: z
      .enum(resolvedBy)
      .describe(
        'What the reference was: the id of the document, its path, or a path it had before a move or a rename.',
      ),
  })
  .meta({ ref: 'ResolvedDocument' })

/** The answer of a resolution. */
export type ResolvedDocument = { document: DocumentView; resolved_by: ResolvedBy }

/** A reference a client sends, for the service: its id when it is written as one, and otherwise a path without its leading slash. A `#fragment` names a part of the document and is left out. */
export function referenceIn(reference: string): { id: string } | { path: string } {
  const fragment = reference.indexOf('#')
  const target = fragment === -1 ? reference : reference.slice(0, fragment)
  if (UUID.test(target)) return { id: target.toLowerCase() }
  return { path: target.startsWith('/') ? target.slice(1) : target }
}

/**
 * The path a link in the text of a document names, for looking it up (FR-K6;
 * architecture.md, section 6.4): a leading slash comes off, and a relative
 * path is resolved against the folder of the document that refers, as a
 * header resolves a reference. Anything from a `#` or a `?` on is left out:
 * a fragment names a part of the document, and a query names nothing the
 * service keeps. Percent-encoding is decoded where it is well formed.
 */
export function pathTargetIn(target: string, documentPath: string): string {
  const beforeFragment = target.split('#', 1)[0] ?? ''
  const name = decodedPercent(beforeFragment.split('?', 1)[0] ?? '')
  const absolute = name.startsWith('/')
    ? name.slice(1)
    : `${documentPath.slice(0, Math.max(0, documentPath.lastIndexOf('/')))}/${name}`
  const segments: string[] = []
  for (const segment of absolute.split('/')) {
    if (segment === '.' || segment === '') continue
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  return segments.join('/')
}

/** A text as it was written before it was percent-encoded. One that is not well formed is left as it is. */
function decodedPercent(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The `ETag` of a revision of a document: `"<id>-r<revision>"` (FR-X3). */
export function etagOf(document: { id: string; revision: number }): string {
  return `"${document.id}-r${document.revision}"`
}

// ---- Changing a document that exists ----

/** The most a change note may be long, in characters. */
export const MAX_CHANGE_NOTE_LENGTH = 500

/**
 * The largest number a version can have. The column that keeps it is an
 * integer of 32 bits, so a larger number is refused before the store is asked
 * (found in the review of R1.5: it was a 500).
 */
export const MAX_REVISION = 2_147_483_647

/** Why a version was made (FR-V1). It is kept with the version and shown in its list. Left out when there is nothing to say. */
export const changeNote = storable(z.string())
  .trim()
  .min(1, 'is empty. Leave it out, or write why the document was changed')
  .max(MAX_CHANGE_NOTE_LENGTH, `is longer than ${MAX_CHANGE_NOTE_LENGTH} characters`)
  .describe('Why the document was changed. Kept with the version this write makes.')

/**
 * Whether the `If-Match` a write carries is satisfied by the current revision
 * (FR-X3; RFC 9110, section 13.1.1). A write without the header is
 * unconditional. With it, the header must hold the `ETag` of the current
 * revision, in quotes or without, or `*`, which any revision satisfies: a
 * client that read a document sends back what it read, and a write that
 * landed in between makes the next one a 412. Anything else does not match,
 * by the rule of the header: a weak validator, `W/"…"`, never does.
 */
export function ifMatchSatisfied(header: string | undefined, etag: string): boolean {
  if (header === undefined) return true
  const bare = etag.replace(/^"|"$/g, '')
  return header.split(',').some((candidate) => {
    const held = candidate.trim()
    return held === '*' || held === etag || held === bare
  })
}

/** The first place where a value sent as a patch is wrong in its shape: a key called `__proto__`, or nesting deeper than a header may go. `undefined` when there is none. */
function faultInPatch(value: unknown): { path: string[]; message: string } | undefined {
  // Walked without recursion: a body can be nested more deeply than a header may be read.
  const pending: { value: unknown; path: string[] }[] = [{ value, path: [] }]
  for (let index = 0; index < pending.length; index++) {
    const { value: node, path } = pending[index] as { value: unknown; path: string[] }
    if (typeof node !== 'object' || node === null) continue
    if (path.length > MAX_PATCH_DEPTH) {
      return {
        path,
        message: `is nested deeper than ${MAX_PATCH_DEPTH} levels, which is more than a header may hold`,
      }
    }
    if (Object.hasOwn(node, '__proto__'))
      return { path: [...path, '__proto__'], message: KEY_NOT_KEPT }
    for (const [key, child] of Object.entries(node))
      pending.push({ value: child, path: [...path, key] })
  }
  return undefined
}

/** How deep a patch may nest: as deep as a header may (architecture.md, D-05). */
const MAX_PATCH_DEPTH = 64

/**
 * A JSON merge patch of a header (RFC 7396), for changing its fields without
 * resending the file (FR-D4). Each key names a field: a value replaces the
 * field, an object merges into a field that is a block, and `null` takes the
 * field out, so that it reads as it would when left out of a header. A list
 * replaces the list there.
 *
 * Zod leaves a key called `__proto__` out of a record without a word
 * (`KEY_NOT_KEPT`), so the value is also read as it was sent, which refuses
 * the key wherever it stands. In the reference, the field shows as `allOf` of
 * a record and an empty schema: what the check becomes there.
 */
export const headerPatch = z.record(z.string(), z.unknown()).and(
  z.unknown().check((ctx) => {
    const fault = faultInPatch(ctx.value)
    if (fault === undefined) return
    ctx.issues.push({ code: 'custom', input: ctx.value, path: fault.path, message: fault.message })
  }),
)

/**
 * The body that replaces the file of a document, as JSON (FR-D3). The file is
 * sent as a creation sends it, without the path, which the document has. A
 * file that is not text travels only as multipart.
 */
export const replaceContentRequest = z
  .strictObject({
    content: wholeCharacters(z.string()).describe(
      'The file, as text. A Markdown document is the whole file, its header included.',
    ),
    header: z
      .unknown()
      .optional()
      .describe(
        'The header of a document whose file is not Markdown, as JSON. A Markdown document sends none: its header is in its file.',
      ),
    change_note: changeNote.optional(),
  })
  .meta({ ref: 'ReplaceContentRequest' })

/**
 * What changes a document without sending its file again (FR-D4, FR-D5). The
 * body is a JSON merge patch of the document: `header`, merged into the
 * header the document has (RFC 7396), and `path`, which moves or renames it.
 * At least one field is needed, as for a collection.
 */
export const updateDocumentRequest = z
  .strictObject({
    path: documentPath
      .optional()
      .describe(
        'Where the document goes. Another name or another folder of the same collection moves or renames it and makes no version; another collection moves it and makes one, since the collection of its header follows the path. The path must be free among the documents that are not deleted, and name the same kind of file. The path it had resolves to the document from then on.',
      ),
    header: headerPatch
      .optional()
      .describe(
        'The fields of the header to change, as a JSON merge patch. A value replaces its field, an object merges into a block of the header, and null takes the field out, so that it takes its default. A list replaces the list there. The fields the service owns cannot change, and the collection follows the path: to change it, send path.',
      ),
    change_note: changeNote.optional(),
  })
  .check((ctx) => {
    if (Object.keys(ctx.value).length === 0) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message:
          'changes nothing. Send header, with the fields to change, or path, to move the document',
      })
    }
  })
  .meta({ ref: 'UpdateDocumentRequest' })

/** What brings a deleted document back (FR-D6). The body may be left out: the document then returns to the path it had. */
export const restoreDocumentRequest = z
  .strictObject({
    path: documentPath
      .optional()
      .describe(
        'Another path, for a document whose own is taken by a document that is not deleted. It must be in the collection the document was deleted from, and name the same kind of file. The path the document had does not become a former path of it.',
      ),
  })
  .meta({ ref: 'RestoreDocumentRequest' })

/** What writes an older version again (FR-V3). */
export const revertDocumentRequest = z
  .strictObject({
    revision: z
      .int({ message: 'must be a whole number' })
      .min(1, 'must be a whole number of 1 or more')
      .max(MAX_REVISION, `no version can have a number above ${MAX_REVISION}`)
      .describe('The version to write again. It must be one the document has.'),
    change_note: changeNote.optional(),
  })
  .meta({ ref: 'RevertDocumentRequest' })

/** What the service is asked to change: fields of the header, and where the document goes. */
export interface DocumentChanges {
  /** A JSON merge patch of the header. */
  readonly header?: Readonly<Record<string, unknown>>
  /** The path the document is moved or renamed to. */
  readonly path?: string
  readonly changeNote?: string
}

/** What the service is asked to write again. */
export interface Reversion {
  readonly revision: number
  readonly changeNote?: string
}

/** What brings a deleted document back: where, when not where it was. */
export interface Restoration {
  readonly path?: string
}

/** What replaces the file of a document, as the route hands it to the service. */
export interface Replacement {
  /** The file, as it was sent. */
  readonly content: Uint8Array
  /** The header as JSON, for a document whose file holds none. */
  readonly header?: unknown
  readonly changeNote?: string
}

/**
 * A JSON merge patch (RFC 7396) of a value. An object in the patch merges into
 * an object in the value, key by key; `null` takes a key out; anything else
 * replaces what stood, a list included. Neither value is changed.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return patch
  const merged: Record<string, unknown> =
    typeof target === 'object' && target !== null && !Array.isArray(target) ? { ...target } : {}
  for (const [key, value] of Object.entries(patch)) {
    // Refused before a patch reaches this; a key written this way would replace the prototype of the object.
    if (key === '__proto__') continue
    if (value === null) delete merged[key]
    else merged[key] = mergePatch(merged[key], value)
  }
  return merged
}

// ---- Versions ----

/** How many items a page holds unless a client asks for fewer or more. */
export const DEFAULT_PAGE_SIZE = 50
/** The most a page may hold. */
export const MAX_PAGE_SIZE = 200

/** One version of a document, as its list shows it (FR-V1). */
export const versionSummarySchema = z
  .object({
    revision: z.number().int().describe('The number of the version, from 1.'),
    author: z.string().describe('The account or the service client that wrote the version.'),
    author_client_id: z
      .string()
      .uuid()
      .nullable()
      .describe(
        'The service client that wrote the version. Null when an account of a person wrote it.',
      ),
    created_at: z.iso.datetime().describe('When the version was written.'),
    change_note: z
      .string()
      .nullable()
      .describe('Why the document was changed, as its writer gave it. Null when none was given.'),
    sha256: z.string().describe('The SHA-256 of the file of the version, as 64 hex characters.'),
    size_bytes: z.number().int().describe('The size of the file of the version, in bytes.'),
  })
  .meta({ ref: 'VersionSummary' })

/** One version of a document, with the header it had (FR-V2). */
export const versionSchema = versionSummarySchema
  .extend({
    header: effectiveHeader.describe('The effective header of the document at this version.'),
  })
  .meta({ ref: 'Version' })

/** The versions of a document, one page of them (FR-V2). */
export const versionListSchema = z
  .object({
    current_revision: z
      .number()
      .int()
      .describe(
        'The revision of the document now: its newest version. Versions are numbered from 1 without a gap, so it is also how many the document has.',
      ),
    versions: z
      .array(versionSummarySchema)
      .describe('The versions of this page, the newest first.'),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        'What to send as cursor for the next page, when there are more versions. Null after the last.',
      ),
  })
  .meta({ ref: 'VersionList' })

export type VersionSummary = z.output<typeof versionSummarySchema>
export type VersionView = Omit<z.output<typeof versionSchema>, 'header'> & {
  header: EffectiveHeader
}
export type VersionList = z.output<typeof versionListSchema>

/** The versions asked for: how many, and from which cursor on. An unknown parameter is refused. */
export const listVersionsQuery = z.strictObject({
  limit: z.coerce
    .number()
    .int('must be a whole number')
    .min(1, 'must be 1 or more')
    .max(MAX_PAGE_SIZE, `may be at most ${MAX_PAGE_SIZE}`)
    .optional()
    .describe(
      `How many versions to return, the newest first. ${DEFAULT_PAGE_SIZE} when left out; ${MAX_PAGE_SIZE} at most.`,
    ),
  cursor: z
    .string()
    .min(1, 'is empty')
    .optional()
    .describe(
      'Where a page ended, as the answer gave it in next_cursor. The next page starts after it. A first page sends none.',
    ),
})

/** One version of a document, as a path names it: a whole number of 1 or more. */
export const revisionParameter = z.coerce
  .number()
  .int('must be a whole number')
  .min(1, 'must be a whole number of 1 or more')
  .max(MAX_REVISION, `must be at most ${MAX_REVISION}, the largest number a version can have`)
