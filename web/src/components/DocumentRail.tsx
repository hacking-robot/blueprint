import { Text } from '@mantine/core'
import { Link, useRouter } from '@tanstack/react-router'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient, Header } from '../api/client'
import { ApiProblemError } from '../api/problems'
import type { Heading } from '../markdown/enhance'
import { signOutOf } from '../sign-in'
import { ErrorPanel } from './ErrorPanel'
import { Facts } from './Facts'

/**
 * The outline of the right rail (ui.md, section 6.4), built from the headings
 * of the document: each leads to the part of the page it names. The outline
 * of a document without a heading says so.
 */
export function Outline({
  outline,
  address,
}: {
  readonly outline: readonly Heading[]
  /** What the address of the page names after `/d/`: the id of the document, or the id and its revision. */
  readonly address: string
}) {
  return (
    <nav className="bp-outline" aria-label="Outline">
      <Text fw={600} size="sm" className="bp-rail-heading">
        On this page
      </Text>
      {outline.length === 0 ? (
        <Text size="sm" c="dimmed">
          No heading in this document.
        </Text>
      ) : (
        <ul className="bp-outline-list">
          {outline.map((heading) => (
            <li key={heading.id} className={`bp-outline-${heading.level}`}>
              {/* A pass of the pointer over a line is not to load the page again. */}
              <Link to="/d/$" params={{ _splat: address }} hash={heading.id} preload={false}>
                {heading.text}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </nav>
  )
}

/** What became of counting: being read, the counts, or why they could not be read. */
type Counted =
  | 'reading'
  | { readonly links: number | null; readonly assets: number }
  | { readonly failed: unknown }

/**
 * The counts of links and assets under the Facts card (ui.md, section 6.4).
 * They are read as the page is drawn, and not before: the document does not
 * wait for them. The API lists the links of a revision once it is indexed
 * (`GET /v1/documents/{id}/links`): until then the count of links is not
 * shown, so that it is not read as none.
 */
export function Counts({
  api,
  id,
}: {
  readonly api: Pick<ApiClient, 'assets' | 'links'>
  readonly id: string
}) {
  const router = useRouter()
  const [counted, setCounted] = useState<Counted>('reading')
  // What was asked for is dropped when the counts are gone, or asked for again: each ask has a number.
  const asking = useRef(0)
  useEffect(
    () => () => {
      asking.current += 1
    },
    [],
  )
  const read = useCallback((): void => {
    const ask = ++asking.current
    setCounted('reading')
    Promise.all([api.links(id), api.assets(id)]).then(
      ([links, assets]) => {
        if (asking.current !== ask) return
        // An image is a file shown in the article, not a link to follow.
        const current =
          links.index_status === 'indexed' && links.indexed_revision === links.current_revision
        setCounted({
          links: current ? links.links.filter((link) => link.kind !== 'image').length : null,
          assets: assets.assets.length,
        })
      },
      (failed: unknown) => {
        if (asking.current !== ask) return
        // The API no longer knows the credentials: the person signs in again, as for any page.
        if (failed instanceof ApiProblemError && failed.status === 401) signOutOf(router)
        setCounted({ failed })
      },
    )
  }, [api, id, router])
  // The counts are read as the rail is drawn, and again when Retry is pressed.
  useEffect(() => {
    read()
  }, [read])

  if (counted === 'reading') {
    return (
      <Text size="sm" c="dimmed" role="status" className="bp-counts">
        Counting the links and the assets…
      </Text>
    )
  }
  if ('failed' in counted) {
    return (
      <div className="bp-counts">
        <ErrorPanel error={counted.failed} onRetry={read}>
          <Text size="sm">The links and the assets of the document could not be counted.</Text>
        </ErrorPanel>
      </div>
    )
  }
  return (
    <ul className="bp-counts">
      <li>
        Links{' '}
        {counted.links === null ? (
          // The details for the pointer, as for the mark of the index.
          <span title="Counted once the document is indexed.">
            <span aria-hidden="true">—</span>
            <span className="bp-visually-hidden">not yet counted</span>
          </span>
        ) : (
          counted.links
        )}
      </li>
      <li>Assets {counted.assets}</li>
    </ul>
  )
}

/**
 * The right rail of a document (ui.md, sections 5 and 6.4): its outline, the
 * Facts card with the fields of its type, and under them the counts of its
 * links and assets. Where it stands is the page's (the Read screen).
 */
export function DocumentRail({
  outline,
  address,
  header,
  counts,
}: {
  readonly outline: readonly Heading[]
  readonly address: string
  readonly header: Header
  /** The counts, or nothing for a revision that is not the current one, whose links and assets are not those of the document. */
  readonly counts?: ReactNode
}) {
  return (
    <>
      <Outline outline={outline} address={address} />
      <Facts header={header} />
      {counts}
    </>
  )
}
