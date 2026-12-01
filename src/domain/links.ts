import { z } from 'zod'
import { linkKinds, targetKinds } from './derived'
import { indexStatuses } from './documents'
import { requestExample } from './reference'

/**
 * Link rewriting on read and the links of a document (prd.md, FR-K1, FR-K2,
 * FR-K6; architecture.md, sections 6.4, 6.5 and 9.5).
 *
 * Like the rest of `domain/`, this depends on nothing but Zod and other domain
 * modules, because the portal is to share it.
 */

// ---- Content link rewriting query ----

/**
 * How `GET /v1/documents/{id}/content` serves the link targets in a Markdown
 * document (FR-K1): `original` (the default) returns the stored bytes
 * untouched; `resolved` rewrites resolved internal document links in place to
 * absolute API URLs under `PUBLIC_BASE_URL`.
 */
export const contentLinksModes = ['original', 'resolved'] as const
export type ContentLinksMode = (typeof contentLinksModes)[number]

/** Query parameters of `GET /v1/documents/{id}/content`. */
export const contentLinksQuery = z.strictObject({
  links: z
    .enum(contentLinksModes)
    .optional()
    .describe(
      'Whether to return the stored bytes untouched (`original`, the default) or rewrite resolved internal links in place to absolute API URLs (`resolved`).',
    ),
})

export type ContentLinksQuery = z.output<typeof contentLinksQuery>

/** The same query schema with an example for the OpenAPI reference. */
export function contentLinksQueryShowing(example: ContentLinksMode) {
  return z.strictObject({
    links: requestExample(contentLinksQuery.shape.links, example),
  })
}

// ---- Resolved API URLs ----

/** Removes trailing slashes from `PUBLIC_BASE_URL` before joining a route path. */
export function normalizePublicBaseUrl(publicBaseUrl: string): string {
  return publicBaseUrl.replace(/\/+$/, '')
}

/**
 * The absolute API URL a resolved internal document link points to
 * (architecture.md, section 6.5): `<PUBLIC_BASE_URL>/v1/documents/<id>`, with
 * `#<fragment>` when the link carried a fragment.
 */
export function resolvedDocumentUrl(
  publicBaseUrl: string,
  documentId: string,
  fragment: string | null,
): string {
  const base = `${normalizePublicBaseUrl(publicBaseUrl)}/v1/documents/${documentId}`
  return fragment === null ? base : `${base}#${fragment}`
}

/**
 * The absolute API URL a resolved asset link points to (architecture.md,
 * section 6.5): `<PUBLIC_BASE_URL>/v1/documents/<documentId>/assets/<name>`,
 * with `#<fragment>` when the link carried a fragment.
 */
export function resolvedAssetUrl(
  publicBaseUrl: string,
  documentId: string,
  assetName: string,
  fragment: string | null,
): string {
  const base = `${normalizePublicBaseUrl(publicBaseUrl)}/v1/documents/${documentId}/assets/${encodeURIComponent(assetName)}`
  return fragment === null ? base : `${base}#${fragment}`
}

// ---- Outgoing links response (`GET /v1/documents/{id}/links`) ----

/** One outgoing link extracted from a document, with its live resolution state. */
export const documentLinkSchema = z
  .object({
    ord: z.number().int().min(1).describe('The 1-based position of the reference in the document.'),
    kind: z
      .enum(linkKinds)
      .describe(
        'Where the target is written: inline link, image, reference definition, autolink, wiki link, or raw HTML attribute.',
      ),
    raw_target: z
      .string()
      .describe('The target bytes as the file writes them (with any null byte as U+FFFD).'),
    target: z
      .string()
      .describe(
        'The target as the parser reads it, with character references and backslash escapes decoded.',
      ),
    target_kind: z
      .enum(targetKinds)
      .describe(
        'What the target names: `external`, `fragment` (a part of this document), `id` (a document UUID), or `path` (an absolute or relative document path).',
      ),
    fragment: z
      .string()
      .nullable()
      .describe('What follows the first `#` of the target, or null when it has none.'),
    resolved_document_id: z
      .string()
      .uuid()
      .nullable()
      .describe(
        'The live document this reference resolves to, or null when unresolved, deleted, external, or a fragment.',
      ),
    resolved_document_path: z
      .string()
      .nullable()
      .describe('The current path of the resolved live document, or null.'),
    resolved_document_title: z
      .string()
      .nullable()
      .describe('The current title of the resolved live document, or null.'),
    resolved_asset_id: z
      .string()
      .uuid()
      .nullable()
      .describe(
        'The live asset of this document that this reference resolves to, or null when it does not resolve to an asset.',
      ),
    resolved_asset_name: z
      .string()
      .nullable()
      .describe('The current name of the resolved live asset, or null.'),
    resolved_url: z
      .string()
      .nullable()
      .describe(
        'The absolute API URL this link rewrites to under `links=resolved`, or null when it is not rewritten.',
      ),
    start_offset: z
      .number()
      .int()
      .min(0)
      .describe('Inclusive UTF-8 byte offset of the target in the stored file.'),
    end_offset: z
      .number()
      .int()
      .min(0)
      .describe('Exclusive UTF-8 byte offset of the target in the stored file.'),
    line: z.number().int().min(1).describe('1-based line number of the target in the stored file.'),
    column: z
      .number()
      .int()
      .min(1)
      .describe('1-based UTF-16 column of the target in the stored file.'),
  })
  .meta({ ref: 'DocumentLink' })

export type DocumentLinkView = z.output<typeof documentLinkSchema>

/** The outgoing links of a document's current revision (`GET /v1/documents/{id}/links`). */
export const documentLinksSchema = z
  .object({
    document_id: z.string().uuid().describe('The identifier of the document.'),
    current_revision: z.number().int().min(1).describe('The current revision of the document.'),
    index_status: z
      .enum(indexStatuses)
      .describe('The indexing state of the document (`pending`, `indexing`, `indexed`, `failed`).'),
    indexed_revision: z
      .number()
      .int()
      .min(1)
      .nullable()
      .describe(
        'The revision the index holds, or null before the first indexing. Links are returned only when `index_status` is `indexed` and this equals `current_revision`.',
      ),
    links: z
      .array(documentLinkSchema)
      .describe(
        'Outgoing references of the current revision in file order. Empty until the current revision and path are indexed (`index_status` is `indexed`).',
      ),
  })
  .meta({ ref: 'DocumentLinks' })

export type DocumentLinksView = z.output<typeof documentLinksSchema>
