import { z } from 'zod'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MAX_SEGMENT_LENGTH } from './documents'
import { requestExample } from './reference'
import { storable } from './text'

/**
 * What an asset is, for the API and for the store (prd.md, FR-A1 to FR-A6;
 * architecture.md, sections 5.1, 9.6 and 10).
 *
 * An asset is a file attached to a document, addressed by a strict basename
 * inside that document. Like the rest of `domain/`, this module depends on
 * nothing but Zod and other domain modules, so the portal can share it.
 */

// ---- Names ----

/** Maximum length of an asset basename, matching a document path segment. */
export const MAX_ASSET_NAME_LENGTH = MAX_SEGMENT_LENGTH

/**
 * Strict basename pattern: ASCII letters, digits, `.`, `_` and `-`, starting
 * with a letter or digit (architecture.md, section 10). Forbids slashes,
 * backslashes, `..`, dotfiles, spaces, quotes and control characters so an
 * asset name is safe in URLs, links and `Content-Disposition` without escaping.
 */
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const assetName = storable(
  z
    .string()
    .min(1, 'is empty')
    .max(MAX_ASSET_NAME_LENGTH, `is longer than ${MAX_ASSET_NAME_LENGTH} characters`),
)
  .check((ctx) => {
    if (!ASSET_NAME.test(ctx.value)) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message:
          'is not a valid asset name. Use a basename of letters, digits, ".", "_" and "-", starting with a letter or a digit (no slashes or spaces)',
      })
    }
  })
  .describe(
    'The asset basename within its document, as checkout-flow.png or architecture.svg. Unique among live assets of the document.',
  )

/** Lowercase extension of an asset name, or `undefined` when it has none. */
export function assetExtensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return undefined
  return name.slice(dot + 1).toLowerCase()
}

/**
 * Extracts a candidate asset basename from a Markdown/HTML `path` link target
 * (architecture.md, section 6.4). Absolute paths (`/…`), parent traversals
 * (`../…`), subfolder paths (`sub/a.png`) and targets decoding to NUL never
 * name an asset of the referring document.
 */
export function assetNameIn(target: string): string | undefined {
  const beforeFragment = target.split('#', 1)[0] ?? ''
  const beforeQuery = beforeFragment.split('?', 1)[0] ?? ''
  let decoded: string
  try {
    decoded = decodeURIComponent(beforeQuery)
  } catch {
    decoded = beforeQuery
  }
  if (decoded === '' || decoded.startsWith('/') || decoded.includes('\u0000')) return undefined
  let cleaned = decoded
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2)
  if (cleaned === '' || cleaned === '.' || cleaned === '..' || cleaned.includes('/')) {
    return undefined
  }
  return cleaned
}

// ---- Limits ----

/** Maximum number of files accepted in a single multipart upload (`POST /v1/documents/{id}/assets`). */
export const MAX_ASSETS_PER_UPLOAD = 20

/**
 * Multiple of `MAX_ASSET_BYTES` allowed for a multi-file upload body
 * (`POST /v1/documents/{id}/assets`). At the default 25 MiB per asset, one
 * request may carry up to 100 MiB of files plus multipart framing overhead.
 */
export const MAX_ASSET_UPLOAD_MULTIPLIER = 4

/** Overhead reserved for multipart boundaries, headers and small fields. */
const MULTIPART_OVERHEAD_BYTES = 128 * 1024

/**
 * Maximum request body size for `POST /v1/documents/{id}/assets`, scaling from
 * `MAX_ASSET_BYTES` to hold several files in one multipart request.
 */
export function assetUploadBodyLimit(assetBytes: number): number {
  return MAX_ASSET_UPLOAD_MULTIPLIER * assetBytes + MULTIPART_OVERHEAD_BYTES
}

/** Maximum request body size for `PATCH /v1/documents/{id}/assets/{name}` (one replacement file or a JSON rename). */
export function assetReplaceBodyLimit(assetBytes: number): number {
  return assetBytes + MULTIPART_OVERHEAD_BYTES
}

// ---- Serving policy (FR-A3, architecture.md section 10) ----

/**
 * The strict allowlist of media types served inline (without
 * `Content-Disposition: attachment`). Everything else — including SVG, XML,
 * PDF, Office formats, archives and media — is served as an attachment. Every
 * download response also carries `X-Content-Type-Options: nosniff` and
 * `Content-Security-Policy: sandbox; default-src 'none'`.
 */
export const inlineAssetTypes: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/yaml',
])

/** Computes `Content-Type` and `Content-Disposition` for downloading an asset or one of its versions. */
export function assetServingOf(
  contentType: string,
  name: string,
): {
  readonly contentType: string
  readonly disposition: string | undefined
} {
  const isText = contentType.startsWith('text/')
  return {
    contentType: isText ? `${contentType}; charset=utf-8` : contentType,
    disposition: inlineAssetTypes.has(contentType) ? undefined : `attachment; filename="${name}"`,
  }
}

/** The `ETag` of an asset version: `"<asset_id>-v<version>"`. */
export function assetEtagOf(asset: { id: string; version: number }): string {
  return `"${asset.id}-v${asset.version}"`
}

// ---- API schemas ----

/** One asset as returned by upload, list, rename/replace and restore (FR-A1, FR-A4, FR-A6). */
export const assetSchema = z
  .object({
    id: z
      .string()
      .uuid()
      .describe('Immutable asset identifier (UUIDv7). Used to restore a deleted asset.'),
    document_id: z.string().uuid().describe('The document that owns this asset.'),
    name: z.string().describe('Basename of the asset within its document.'),
    content_type: z
      .string()
      .describe('Media type detected from the stored bytes, without parameters.'),
    size_bytes: z.number().int().min(0).describe('Size of the current version in bytes.'),
    sha256: z
      .string()
      .describe('SHA-256 checksum of the current version, as 64 lowercase hex characters.'),
    current_version: z.number().int().min(1).describe('Current version number, starting at 1.'),
    referenced: z
      .boolean()
      .describe(
        'Whether the document’s indexed current revision references this live asset. Always false for deleted assets and while the document is unindexed.',
      ),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    deleted_at: z.iso
      .datetime()
      .nullable()
      .describe('When the asset was soft-deleted, or null while live.'),
  })
  .meta({ ref: 'Asset' })

export type AssetView = z.output<typeof assetSchema>

/** Response of `POST /v1/documents/{id}/assets` (FR-A1). */
export const uploadedAssetsSchema = z
  .object({
    assets: z.array(assetSchema).describe('The newly created assets, in the order they were sent.'),
  })
  .meta({ ref: 'UploadedAssets' })

export type UploadedAssets = z.output<typeof uploadedAssetsSchema>

/** Response of `GET /v1/documents/{id}/assets` (FR-A6). */
export const assetListSchema = z
  .object({
    document_id: z.string().uuid().describe('The document whose assets are listed.'),
    assets: z
      .array(assetSchema)
      .describe('Assets of the document, ordered by name (byte order), live before deleted.'),
  })
  .meta({ ref: 'AssetList' })

export type AssetList = z.output<typeof assetListSchema>

/** Response of `PATCH /v1/documents/{id}/assets/{name}` and `POST /v1/assets/{id}/restore`. */
export const singleAssetSchema = z.object({ asset: assetSchema }).meta({ ref: 'SingleAsset' })

/** One historical or current version of an asset (FR-A4). */
export const assetVersionSchema = z
  .object({
    version: z.number().int().min(1).describe('Version number, starting at 1.'),
    content_type: z.string().describe('Media type detected from the bytes of this version.'),
    size_bytes: z.number().int().min(0).describe('Size of this version in bytes.'),
    sha256: z
      .string()
      .describe('SHA-256 checksum of this version, as 64 lowercase hex characters.'),
    author: z.string().describe('The human account or service client that uploaded this version.'),
    author_client_id: z
      .string()
      .uuid()
      .nullable()
      .describe('Service client id that uploaded this version, or null for a human account.'),
    created_at: z.iso.datetime().describe('When this version was uploaded.'),
  })
  .meta({ ref: 'AssetVersion' })

export type AssetVersionView = z.output<typeof assetVersionSchema>

/** One page of the versions of a live asset (`GET /v1/documents/{id}/assets/{name}/versions`). */
export const assetVersionListSchema = z
  .object({
    asset_id: z.string().uuid().describe('Identifier of the asset.'),
    name: z.string().describe('Current basename of the asset.'),
    current_version: z.number().int().min(1).describe('Latest version number of the asset.'),
    versions: z.array(assetVersionSchema).describe('Versions of this page, newest first.'),
    next_cursor: z
      .string()
      .nullable()
      .describe('Cursor for the next page when more versions follow, or null after the last page.'),
  })
  .meta({ ref: 'AssetVersionList' })

export type AssetVersionList = z.output<typeof assetVersionListSchema>

/** Query parameters of `GET /v1/documents/{id}/assets`. */
export const listAssetsQuery = z
  .strictObject({
    include_deleted: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Include soft-deleted assets still in the table. Requires the docs:delete scope (human accounts always have it).',
      ),
    only_deleted: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Return only soft-deleted assets. Requires include_deleted=true and the docs:delete scope.',
      ),
  })
  .check((ctx) => {
    if (ctx.value.only_deleted === 'true' && ctx.value.include_deleted !== 'true') {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value.only_deleted,
        path: ['only_deleted'],
        message: 'requires include_deleted=true',
      })
    }
  })

export type ListAssetsQuery = z.output<typeof listAssetsQuery>

export function listAssetsQueryShowing(examples: {
  include_deleted: 'true' | 'false'
  only_deleted: 'true' | 'false'
}) {
  return z
    .strictObject({
      include_deleted: requestExample(
        listAssetsQuery.shape.include_deleted,
        examples.include_deleted,
      ),
      only_deleted: requestExample(listAssetsQuery.shape.only_deleted, examples.only_deleted),
    })
    .check((ctx) => {
      if (ctx.value.only_deleted === 'true' && ctx.value.include_deleted !== 'true') {
        ctx.issues.push({
          code: 'custom',
          input: ctx.value.only_deleted,
          path: ['only_deleted'],
          message: 'requires include_deleted=true',
        })
      }
    })
}

/** Query parameters of `GET /v1/documents/{id}/assets/{name}/versions`. */
export const listAssetVersionsQuery = z.strictObject({
  limit: z.coerce
    .number()
    .int('must be a whole number')
    .min(1, 'must be 1 or more')
    .max(MAX_PAGE_SIZE, `may be at most ${MAX_PAGE_SIZE}`)
    .optional()
    .describe(
      `How many versions to return, newest first. ${DEFAULT_PAGE_SIZE} when omitted; ${MAX_PAGE_SIZE} at most.`,
    ),
  cursor: z
    .string()
    .min(1, 'is empty')
    .optional()
    .describe('Cursor returned in next_cursor by the previous page.'),
})

/** JSON body of `PATCH /v1/documents/{id}/assets/{name}` to rename a live asset without creating a new version. */
export const renameAssetRequest = z
  .strictObject({
    name: assetName.describe(
      'New basename for the asset within its document. Must be free among live assets.',
    ),
  })
  .meta({ ref: 'RenameAssetRequest' })

/** Optional JSON body of `POST /v1/assets/{id}/restore` (plan.md, decision 20). */
export const restoreAssetRequest = z
  .strictObject({
    name: assetName
      .optional()
      .describe(
        'Optional replacement basename when a live asset has taken the deleted asset’s original name.',
      ),
  })
  .meta({ ref: 'RestoreAssetRequest' })

/** One file handed from the route to the asset service on upload or replacement. */
export interface AssetUploadFile {
  readonly name: string
  readonly content: Uint8Array
}

/** What the service returns for downloading an asset or one of its versions. */
export interface AssetDownload {
  readonly assetId: string
  readonly name: string
  readonly version: number
  readonly contentType: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly body: ReadableStream<Uint8Array>
}
