import { z } from 'zod'
import {
  collectionAddressIn,
  type EffectiveHeader,
  effectiveHeaderSchemas,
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
      if (segment.length > MAX_SEGMENT_LENGTH) {
        return refuse(
          `has a segment longer than ${MAX_SEGMENT_LENGTH} characters: "${segment.slice(0, 40)}…"`,
        )
      }
      if (!SEGMENT.test(segment)) {
        return refuse(
          `has a segment that is not a name the service can keep: "${segment}". Use letters, digits, ".", "_" and "-", starting with a letter or a digit`,
        )
      }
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

/** The largest body `Bun.serve` accepts at all: above the limit the application sets, and never below 64 MiB. Above it Bun answers 413 on its own, without problem details. */
export function serverBodyLimit(documentBytes: number): number {
  return Math.max(64 * 1024 * 1024, requestBodyLimit(documentBytes) + 1024 * 1024)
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
  /** The bytes of the current revision, as a stream. */
  readonly body: ReadableStream<Uint8Array>
}

/** What a write of a document answers (FR-H8): the document, and a warning for each document its header refers to that does not exist. */
export const createdDocumentSchema = z
  .object({
    document: documentSchema,
    warnings: z
      .array(headerIssueSchema)
      .describe('References to documents that do not exist. They do not stop the write.'),
  })
  .meta({ ref: 'CreatedDocument' })

/** An issue of a header, as a write reports it. */
export type HeaderWarning = z.output<typeof headerIssueSchema>

/** What the creation of a document answers: the document, and its warnings. */
export type CreatedDocument = { document: DocumentView; warnings: readonly HeaderWarning[] }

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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The `ETag` of a revision of a document: `"<id>-r<revision>"` (FR-X3). */
export function etagOf(document: { id: string; revision: number }): string {
  return `"${document.id}-r${document.revision}"`
}
