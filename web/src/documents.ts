/**
 * What the screens of the collections and of the documents know of them, in
 * terms of ui.md section 4: the three kinds of collection, the filter of the
 * active documents, who a document in review needs, the steps of a path, and
 * a size in bytes.
 */
import type { Collection, CollectionSegment, ListedDocument } from './api/client'
import { STATUSES } from './api/client'
import { UUID } from './markdown/links'

/** A kind of collection: by the name the API gives the kind, and by the first segment of the address of its collections, which is also the route of the portal (ui.md, section 12). */
export interface Kind {
  readonly kind: Collection['kind']
  readonly segment: CollectionSegment
  readonly label: string
}

/** The three groups of the side navigation (ui.md, section 5). */
export const KINDS: readonly Kind[] = [
  { kind: 'initiative', segment: 'initiatives', label: 'Initiatives' },
  { kind: 'application', segment: 'applications', label: 'Applications' },
  { kind: 'infrastructure', segment: 'infrastructure', label: 'Infrastructure' },
]

/** The kind a route names (`/c/applications`), or nothing for a segment that is none. */
export function kindOfSegment(segment: string): Kind | undefined {
  return KINDS.find((kind) => kind.segment === segment)
}

/** The kind of a collection by the address of the collection: `applications/checkout`. */
export function kindOfAddress(address: string): Kind | undefined {
  return kindOfSegment(address.split('/')[0] ?? '')
}

/**
 * Where the address of a document leads (ui.md, section 12): to the current
 * revision of a document by its id, to one revision of it, or to a reference,
 * which the API resolves when it is followed: a path, a former path or an alias.
 */
export type DocumentAddress =
  | { readonly kind: 'document'; readonly id: string }
  | { readonly kind: 'revision'; readonly id: string; readonly revision: number }
  | { readonly kind: 'reference'; readonly reference: string }

/**
 * The greatest number of a revision the API keeps: a count of four bytes, as
 * its table holds it. A greater one in an address is refused by the API as a
 * request that does not match its schema, so it is no page.
 */
export const LAST_REVISION = 2_147_483_647

/** Reads the address of a document: what stands after `/d/`, as the router gives it. */
export function documentAt(splat: string): DocumentAddress {
  const parts = splat.split('/')
  const [id, of, revision] = parts
  if (parts.length === 1 && id !== undefined && UUID.test(id)) {
    return { kind: 'document', id: id.toLowerCase() }
  }
  // A revision is written as the API writes it: `v` and a count from one, without a zero in front, no greater than the API keeps. (Found in Chrome 158 in the first review of P4, 2026-12-06: a greater count was asked of the API, and the page said "Request validation failed", with a Retry.)
  if (
    parts.length === 3 &&
    id !== undefined &&
    UUID.test(id) &&
    of === 'v' &&
    revision !== undefined &&
    /^[1-9]\d*$/.test(revision) &&
    Number(revision) <= LAST_REVISION
  ) {
    return { kind: 'revision', id: id.toLowerCase(), revision: Number(revision) }
  }
  // Anything else is asked of the API, which says whether a document is so named.
  return { kind: 'reference', reference: splat }
}

/** The address of a collection as a route writes it: `/c/applications/checkout`. */
export function routeOfAddress(address: string): string {
  return `/c/${address.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * The statuses the filter "Active documents" keeps (ui.md, section 6.2): it
 * leaves out the documents that are rejected, superseded, deprecated or
 * withdrawn.
 */
export const ACTIVE_STATUSES = ['draft', 'in-review', 'approved'] as const

/** The statuses the filter leaves out. */
export const INACTIVE_STATUSES = STATUSES.filter(
  (status) => !(ACTIVE_STATUSES as readonly string[]).includes(status),
)

/**
 * Whether a document in review needs a person (ui.md, section 6.1): they are
 * one of its reviewers; and when it names no reviewer, one of its owners.
 * The API has no filter by reviewer in R1, so Home reads the documents in
 * review (`routes/index.tsx`), and this says which of them to show.
 */
export function needsMe(document: Pick<ListedDocument, 'header'>, me: string): boolean {
  const { owners, reviewers } = document.header
  return reviewers.length === 0 ? owners.includes(me) : reviewers.includes(me)
}

/** The folder a path is in: `applications/checkout/prd` for `applications/checkout/prd/checkout-v2.md`. */
export function folderOf(path: string): string {
  const at = path.lastIndexOf('/')
  return at === -1 ? '' : path.slice(0, at)
}

/** The name of the file of a path: its last part. */
export function fileOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The first two parts of the path of a document: the address of its collection. */
export function collectionOf(path: string): string {
  return path.split('/').slice(0, 2).join('/')
}

/** A step of a breadcrumb: the folder it opens and the part of the path it is named by. */
export interface Step {
  /** The path of the folder the step opens, which is `?path=` on the page of the collection. */
  readonly path: string
  readonly name: string
}

/**
 * The folders of the path of a document after its collection, each with the
 * path that opens it on the page of the collection (ui.md, section 5): for
 * `applications/checkout/prd/arch/checkout-v2.md`, `prd` and `arch`.
 */
export function stepsOf(path: string): Step[] {
  const parts = path.split('/')
  return parts
    .slice(2, -1)
    .map((name, index) => ({ name, path: parts.slice(0, index + 3).join('/') }))
}

/** A size in bytes as the screens write it: `512 B`, `5 KB`, `1.2 MB`. */
export function bytesOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kilobytes = bytes / 1024
  if (kilobytes < 1024) return `${Math.round(kilobytes)} KB`
  const megabytes = kilobytes / 1024
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`
}
