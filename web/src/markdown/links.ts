/**
 * Where a link of an article leads (ui.md, section 7.8).
 *
 * The service answers a document with its resolved links rewritten to absolute
 * addresses under its public address: `/v1/documents/<id>` for a document and
 * `/v1/documents/<id>/assets/<name>` for a file of it (architecture.md,
 * section 9.5). The portal knows the origin it calls the API at, which is not
 * always that public address, so a link is known by its path, on any origin.
 * A link the service did not rewrite (it resolves to nothing, or the revision
 * is not indexed yet) is a reference as the author wrote it, and the portal
 * asks the API for it when it is followed.
 */

/** The id of a document, as the service gives it: a UUID. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DOCUMENT = /^\/v1\/documents\/([^/]+)$/
const ASSET = /^\/v1\/documents\/[^/]+\/assets\/.+$/

export type LinkTarget =
  /** A document of Blueprint, by its id. */
  | { readonly kind: 'document'; readonly id: string; readonly hash: string }
  /** A file attached to a document. */
  | { readonly kind: 'asset'; readonly path: string }
  /** A part of the document shown. */
  | { readonly kind: 'fragment'; readonly hash: string }
  /** A document named by a path, a former path or a name, which the API resolves when it is followed. */
  | { readonly kind: 'reference'; readonly reference: string; readonly hash: string }
  /** Another site. */
  | { readonly kind: 'outside' }

/** What a percent-encoding writes, or the text as it is when it is not one. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** A path as an author wrote it, relative to the document or from the root, made whole. */
function wholePath(documentPath: string, written: string): string {
  if (written.startsWith('/')) return written.slice(1)
  const parts = documentPath.split('/').slice(0, -1)
  for (const part of written.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
}

/** Where a link leads, from what its `href` says and from the document that holds it. */
export function targetOf(href: string, documentPath: string): LinkTarget {
  if (href.startsWith('#')) return { kind: 'fragment', hash: decoded(href.slice(1)) }
  // An address without its scheme, which names another host (`//host/path`).
  if (href.startsWith('//')) return { kind: 'outside' }
  // An address with a scheme of its own: the API's, or another site.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^\/\//.test(href)) {
    let url: URL
    try {
      url = new URL(href)
    } catch {
      return { kind: 'outside' }
    }
    const document = DOCUMENT.exec(url.pathname)
    if (document?.[1] !== undefined && UUID.test(document[1])) {
      return { kind: 'document', id: document[1].toLowerCase(), hash: decoded(url.hash.slice(1)) }
    }
    if (ASSET.test(url.pathname)) return { kind: 'asset', path: url.pathname + url.search }
    return { kind: 'outside' }
  }
  const hashAt = href.indexOf('#')
  const written = decoded(hashAt === -1 ? href : href.slice(0, hashAt))
  return {
    kind: 'reference',
    reference: wholePath(documentPath, written),
    hash: hashAt === -1 ? '' : decoded(href.slice(hashAt + 1)),
  }
}

/** The part of an address after `#`, written as an address writes it. */
const withHash = (hash: string): string => (hash === '' ? '' : `#${encodeURIComponent(hash)}`)

/** The address the portal gives a link, for where it leads. */
export function addressOf(target: LinkTarget): string {
  switch (target.kind) {
    case 'document':
      return `/d/${target.id}${withHash(target.hash)}`
    case 'reference':
      return `/d/${target.reference.split('/').map(encodeURIComponent).join('/')}${withHash(target.hash)}`
    case 'fragment':
      return withHash(target.hash)
    default:
      // A file is asked for by the article, and a link to another site stays as it was written.
      return ''
  }
}
