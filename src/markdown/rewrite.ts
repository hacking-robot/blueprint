import type { LinkKind, TargetKind } from '../domain/derived'
import { resolvedAssetUrl, resolvedDocumentUrl } from '../domain/links'

/**
 * Rewrites resolved internal document and asset links in place using the UTF-8
 * byte offsets stored in `document_links` (prd.md, FR-K1; architecture.md,
 * section 6.5).
 *
 * The read path never parses Markdown: it splices the replacement URLs directly
 * into the stored byte buffer at `[startOffset, endOffset)`, leaving every
 * other byte — frontmatter, line endings, BOM, multi-byte UTF-8, code blocks,
 * external links, fragment links and unresolved links — byte-identical.
 */

/** Minimal link record needed to splice a resolved URL into the stored bytes. */
export interface RewritableLink {
  readonly kind: LinkKind
  readonly targetKind: TargetKind
  readonly fragment: string | null
  readonly resolvedDocumentId: string | null
  readonly resolvedAssetId?: string | null
  readonly resolvedAssetName?: string | null
  readonly startOffset: number
  readonly endOffset: number
}

const encoder = new TextEncoder()

/** HTML character reference shape that CommonMark decodes inside link destinations. */
const CHAR_REF = /&(?:#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi

/**
 * Formats a resolved URL so that replacing `[startOffset, endOffset)` in the
 * stored bytes keeps the surrounding Markdown, HTML or wiki-link syntax valid.
 */
function formatReplacement(bytes: Uint8Array, link: RewritableLink, url: string): string {
  switch (link.kind) {
    case 'wiki':
      // Wiki-link destinations are delimited by `[[`, `]]`, `|` and newlines.
      return url.replace(/[[\]|\r\n]/g, percentEncodeChar)
    case 'html': {
      const quote = link.startOffset > 0 ? bytes[link.startOffset - 1] : undefined
      if (quote === 0x22) {
        // Inside `href="..."` or `src="..."`.
        return escapeHtmlAttribute(url, '"')
      }
      if (quote === 0x27) {
        // Inside `href='...'` or `src='...'`.
        return escapeHtmlAttribute(url, "'")
      }
      // Unquoted HTML attribute (`<a href=other.md>`): CommonMark terminates an
      // unquoted inline HTML attribute at `/` (from `http://`), so wrapping the
      // replacement in double quotes keeps it valid in both CommonMark and HTML5
      // while changing only `[startOffset, endOffset)`.
      return `"${escapeHtmlAttribute(url, '"')}"`
    }
    case 'link':
    case 'image':
    case 'definition': {
      const angleBracketed =
        link.startOffset > 0 &&
        link.endOffset < bytes.byteLength &&
        bytes[link.startOffset - 1] === 0x3c &&
        bytes[link.endOffset] === 0x3e
      if (angleBracketed) {
        return escapeAngleDestination(url)
      }
      return escapeBareDestination(url)
    }
    case 'autolink':
      // Autolinks are always `external` and filtered out before formatting.
      return url
  }
}

function escapeHtmlAttribute(url: string, quote: '"' | "'"): string {
  // Escape HTML delimiters, pipes (so rewriting inside a GFM table cell never splits the row) and CR/LF (so decoded newline entities never split inline HTML or inject Markdown blocks).
  let out = url
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;')
    .replaceAll('\r', '&#13;')
    .replaceAll('\n', '&#10;')
  out = quote === '"' ? out.replaceAll('"', '&quot;') : out.replaceAll("'", '&#39;')
  return out
}

function escapeAngleDestination(url: string): string {
  // Inside `<...>`, CommonMark forbids unescaped `<`, `>`, CR and LF, decodes backslash escapes and HTML entities, and GFM tables split on unescaped `|`.
  return url
    .replaceAll('\\', '\\\\')
    .replaceAll('<', '\\<')
    .replaceAll('>', '\\>')
    .replaceAll('|', '\\|')
    .replace(CHAR_REF, (match) => `\\${match}`)
    .replace(/[\r\n]/g, percentEncodeChar)
}

function escapeBareDestination(url: string): string {
  // Bare CommonMark destinations forbid ASCII whitespace/controls, unbalanced `(`/`)` and unescaped `<`, decode backslash escapes and HTML entities, and GFM tables split on unescaped `|`.
  const escaped = url
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)')
    .replaceAll('|', '\\|')
    .replace(CHAR_REF, (match) => `\\${match}`)
  let out = ''
  for (let index = 0; index < escaped.length; index++) {
    const code = escaped.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f || code === 0x3c) {
      out += `%${code.toString(16).toUpperCase().padStart(2, '0')}`
    } else {
      out += escaped[index]
    }
  }
  return out
}

function percentEncodeChar(ch: string): string {
  return `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
}

/** Computes the replacement URL for a link, or `undefined` when the link is not rewritten. */
function targetUrlOf(
  link: RewritableLink,
  publicBaseUrl: string,
  documentId?: string,
): string | undefined {
  if (link.targetKind === 'external' || link.targetKind === 'fragment') return undefined
  if (link.resolvedDocumentId !== null) {
    return resolvedDocumentUrl(publicBaseUrl, link.resolvedDocumentId, link.fragment)
  }
  if (documentId !== undefined && link.resolvedAssetId != null && link.resolvedAssetName != null) {
    return resolvedAssetUrl(publicBaseUrl, documentId, link.resolvedAssetName, link.fragment)
  }
  return undefined
}

/**
 * Rewrites every resolved internal document or asset link in `bytes` to its
 * absolute API URL under `publicBaseUrl`. Returns `bytes` unchanged (without
 * copying) when no link qualifies for rewriting.
 */
export function rewriteLinks(
  bytes: Uint8Array,
  links: readonly RewritableLink[],
  publicBaseUrl: string,
  documentId?: string,
): Uint8Array {
  const candidates: { link: RewritableLink; url: string }[] = []
  for (const link of links) {
    const url = targetUrlOf(link, publicBaseUrl, documentId)
    if (url === undefined) continue
    if (
      link.startOffset < 0 ||
      link.startOffset > link.endOffset ||
      link.endOffset > bytes.byteLength
    ) {
      continue
    }
    candidates.push({ link, url })
  }
  if (candidates.length === 0) return bytes

  candidates.sort((left, right) => left.link.startOffset - right.link.startOffset)

  const edits: { start: number; end: number; replacement: Uint8Array }[] = []
  let cursor = 0
  let totalBytes = bytes.byteLength
  for (const { link, url } of candidates) {
    // Guard against overlapping ranges so bytes are never duplicated or corrupted.
    if (link.startOffset < cursor) continue
    const replacement = encoder.encode(formatReplacement(bytes, link, url))
    edits.push({ start: link.startOffset, end: link.endOffset, replacement })
    totalBytes += replacement.byteLength - (link.endOffset - link.startOffset)
    cursor = link.endOffset
  }
  if (edits.length === 0) return bytes

  const output = new Uint8Array(totalBytes)
  let readAt = 0
  let writeAt = 0
  for (const edit of edits) {
    const unchanged = bytes.subarray(readAt, edit.start)
    output.set(unchanged, writeAt)
    writeAt += unchanged.byteLength
    output.set(edit.replacement, writeAt)
    writeAt += edit.replacement.byteLength
    readAt = edit.end
  }
  const tail = bytes.subarray(readAt)
  output.set(tail, writeAt)
  return output
}
