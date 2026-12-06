import { anchorOf } from '@blueprint/schemas/anchors'
import {
  Alert,
  Box,
  Button,
  Container,
  Drawer,
  Group,
  Skeleton,
  Stack,
  Tabs,
  Text,
} from '@mantine/core'
import { IconHistory, IconListDetails, IconRefresh } from '@tabler/icons-react'
import {
  createFileRoute,
  Link,
  notFound,
  redirect,
  useLoaderData,
  useLocation,
  useNavigate,
  useParams,
  useRouter,
} from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Document, Header, Version } from '../../api/client'
import { ApiProblemError } from '../../api/problems'
import { Article, type Composed, compose } from '../../components/Article'
import { Breadcrumb, crumbsOf } from '../../components/Breadcrumb'
import { DocumentActions, downloadFile } from '../../components/DocumentActions'
import { Counts, DocumentRail } from '../../components/DocumentRail'
import { ErrorPanel } from '../../components/ErrorPanel'
import { FileCard } from '../../components/FileCard'
import { HeaderBand } from '../../components/HeaderBand'
import { IndexFailure, type IndexState, IndexStateMark } from '../../components/IndexStateMark'
import { NotFoundPage } from '../../components/NotFound'
import { collectionOf, documentAt, fileOf, stepsOf } from '../../documents'
import type { LinkTarget } from '../../markdown/links'
import { orNotFound } from '../../not-found'
import { signOutOf } from '../../sign-in'
import { ago, dayOf } from '../../time'

/** The type of a document the portal draws as an article. Any other is shown as the card of its file (ui.md, section 6.4). */
export const MARKDOWN = 'text/markdown'

/** What the route read: the document as it stands, the revision shown (nothing for the current one), and the article, made ready to draw, of a document in Markdown. */
interface Read {
  readonly document: Document
  readonly version: Version | null
  readonly composed: Composed | null
}

export const Route = createFileRoute('/d/$')({
  loader: async ({ context, params, location }) => {
    const { api, articles } = context
    const splat = params._splat ?? ''
    const where = documentAt(splat)
    if (where.kind === 'reference') {
      // Which document a path, a former path or an alias names is asked of the API (ui.md, section 12). The document
      // is then shown under the address of its id, which is the one to keep and to share. What names none is no page.
      if (splat === '') throw notFound()
      const { document } = await orNotFound(() => api.resolve(where.reference))
      throw redirect({
        to: '/d/$',
        params: { _splat: document.id },
        hash: location.hash,
        replace: true,
      })
    }
    // The document itself, for what is known of it beyond the revision shown: its path, its file, and how many revisions it has.
    const document = await orNotFound(() => api.document(where.id))
    const composed =
      document.media_type === MARKDOWN
        ? compose(
            // The current revision is shown with its links resolved by the service (ui.md, section 7.8); an older one
            // is shown as it is stored, and the page of what its links name resolves them when they are followed.
            where.kind === 'document'
              ? await orNotFound(() => api.content(where.id, { links: 'resolved' }))
              : await orNotFound(() => api.versionContent(where.id, where.revision)),
            document.path,
            articles,
          )
        : null
    const version =
      where.kind === 'revision'
        ? await orNotFound(() => api.version(where.id, where.revision))
        : null
    return { document, version, composed } satisfies Read
  },
  pendingComponent: DocumentLoading,
  // Shown by the route itself, not left to the root (`NotFoundPage`).
  notFoundComponent: NotFoundPage,
  component: DocumentPage,
})

/** What shows while the document is read: the shape of the page. */
function DocumentLoading() {
  return (
    <Container size="xl">
      <Stack gap="md" aria-busy="true" role="status" aria-label="Loading the document">
        <Skeleton height={16} maw={420} />
        <Skeleton height={18} maw={260} />
        <Skeleton height={30} maw={640} />
        <Skeleton height={18} maw={520} />
        <Skeleton height={360} />
      </Stack>
    </Container>
  )
}

/**
 * The page of a document (ui.md, section 6.4). What it holds of the document
 * is kept apart for each revision shown: a page drawn for another starts over.
 */
function DocumentPage() {
  const read = useLoaderData({ from: '/d/$' })
  // Nothing is read while the route has not given its answer, and for a moment after its loader ended in an error or
  // in a not-found, before the router shows that (measured on 2026-12-06 with TanStack Router 1.170.46): the page is
  // never blank, and dereferences nothing then.
  if (read === undefined) return <DocumentLoading />
  return (
    <Shown
      key={`${read.document.id}/${read.version?.revision ?? read.document.revision}`}
      read={read}
    />
  )
}

/**
 * Scrolls to the part of the page a fragment names (ui.md, section 6.4): an
 * element that has it as its id, or a heading whose anchor it gives, as the
 * rule that names headings makes one of a text (`anchorOf`). The second is for
 * a link written with the text of the heading, as a wiki link writes it. Found
 * in Chrome 158 in the first review of P4 (2026-12-06): looked up as written
 * alone, `#Goals and non-goals` moved the page nowhere, though the address
 * came to name it.
 *
 * The fragment is given whole, without its `#`: so the router gives the hash
 * of an address (`useLocation`, read in router-core 1.171.39: the hash without
 * its `#`, decoded, a percent sign kept as `%25`), and so the article gives
 * what a link names (`targetOf`). Until the first review of P4 the first
 * character was taken off it here, and nothing was found: a part was reached
 * by the router's own scroll to an element named by the hash, which knows
 * slugs alone.
 */
function toPart(hash: string): void {
  let id = hash
  try {
    id = decodeURIComponent(hash)
  } catch {
    // Not an encoding: read as it is written.
  }
  const part = document.getElementById(id) ?? document.getElementById(anchorOf(id))
  part?.scrollIntoView?.({ block: 'start' })
}

/**
 * Brings the page to the part its address names, and brings it back as often
 * as what stands above that part changes its height (an image shown, a
 * diagram drawn, a block of code coloured: `Article` says so through the
 * function this gives), until the person scrolls from where the page was put.
 * Found in Chrome 158 in the first review of P4 (2026-12-06): a page opened
 * at its part, with an image above, stood 1,854 px above the part once the
 * image was shown.
 */
function useStayingAtPart(hash: string): () => void {
  // Where the page was put for its part: nothing when it was put nowhere, or the person has left that place.
  const put = useRef<number | null>(null)
  const part = useRef(hash)
  part.current = hash
  useEffect(() => {
    // The person scrolls: what comes after is not to move the page under them.
    const left = (): void => {
      if (put.current !== null && Math.abs(window.scrollY - put.current) > 1) put.current = null
    }
    window.addEventListener('scroll', left, { passive: true })
    return () => {
      window.removeEventListener('scroll', left)
      // Gone: what the article still has to show moves nothing.
      put.current = null
    }
  }, [])
  useEffect(() => {
    // The page was opened at one of its parts, or sent there from a link, a reference or the outline.
    put.current = null
    if (hash === '') return
    toPart(hash)
    put.current = window.scrollY
  }, [hash])
  return (): void => {
    if (put.current === null) return
    toPart(part.current)
    put.current = window.scrollY
  }
}

/**
 * The document read (ui.md, section 6.4): the path as a breadcrumb; the band
 * with the badges, the title and what is known of the document; the article,
 * with its outline, its Facts and the counts of its links and assets in the
 * right rail. The index state is read again while the document waits for the
 * indexer (ui.md, section 7.4). A document in Markdown is an article; any
 * other is the card of its file. An older revision shows a banner, and the
 * tab is Read alone until the screens that write bring the others.
 */
function Shown({ read }: { readonly read: Read }) {
  const { api, articles } = Route.useRouteContext()
  const router = useRouter()
  const navigate = useNavigate()
  const address = useParams({ from: '/d/$' })._splat ?? ''
  const { hash } = useLocation()
  // The document as it was read last: the mark of the index reads it again while it waits or is being indexed.
  const [latest, setLatest] = useState<IndexState>(read.document)
  const onRead = useCallback((next: IndexState): void => setLatest(next), [])
  // A file the article links could not be read, that Retry may ask for again.
  const [asset, setAsset] = useState<
    | {
        readonly path: string
        readonly name: string
        readonly error: unknown
      }
    | undefined
  >(undefined)
  // The rail stands at the right from 1280 px; below that a button opens it as a panel (ui.md, section 10).
  const [rail, setRail] = useState(false)
  const grew = useStayingAtPart(hash)
  useEffect(() => {
    // The panel of the rail, open for a line of its outline to be followed, closes when the address comes to name
    // the part, that the part is seen. (Found in Chrome 158 in the first review of P4, 2026-12-06, at 390 px: it
    // stayed open over the part.)
    if (hash !== '') setRail(false)
  }, [hash])

  const current = read.version === null
  const header: Header = read.version?.header ?? read.document.header
  const revision = read.version?.revision ?? read.document.revision
  const when = read.version?.created_at ?? read.document.updated_at
  const author = read.version?.author ?? header.authors.at(-1)
  const [kind = '', slug = ''] = collectionOf(read.document.path).split('/')
  const content = `/v1/documents/${read.document.id}${read.version === null ? '/content' : `/versions/${read.version.revision}/content`}`
  const apiPath = `/v1/documents/${read.document.id}${read.version === null ? '' : `/versions/${read.version.revision}`}`
  const newer = current && latest.revision > read.document.revision
  const link = `${window.location.origin}${router.state.location.pathname}`

  const open = (target: LinkTarget): void => {
    switch (target.kind) {
      case 'document':
      case 'reference':
        // A document is opened in Blueprint (ui.md, section 7.8): by its id, or by what names it, which the page then asks the API to resolve.
        void navigate({
          to: '/d/$',
          params: { _splat: target.kind === 'document' ? target.id : target.reference },
          hash: target.hash === '' ? undefined : target.hash,
        })
        return
      case 'fragment':
        // A part of this page is scrolled to, and the address comes to name it.
        toPart(target.hash)
        void navigate({ to: '.', hash: target.hash })
        return
      case 'asset':
        // A file is asked for with the credentials and sent to the browser from a local copy (ui.md, section 7.8): the viewer of assets comes with the Assets screen.
        void openAsset(target.path)
    }
    // A link to the outside never comes here: the article leaves it to the browser (`Article`).
  }
  const openAsset = async (path: string): Promise<void> => {
    // The name of the file as its address writes it. The parser of the browser made every `%` of the address an
    // encoding before (measured on 2026-12-06: a stray one is written `%25`), so the name can be read as it is.
    const name = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1))
    setAsset(undefined)
    try {
      await downloadFile(api, path, name)
    } catch (error) {
      // The API no longer knows the credentials: the person signs in again, as for any page.
      if (error instanceof ApiProblemError && error.status === 401) {
        signOutOf(router)
        return
      }
      setAsset({ path, name, error })
    }
  }

  const railOf = (
    <DocumentRail
      outline={read.composed?.outline ?? []}
      address={address}
      header={header}
      // The counts are those of the current revision, so a page of another shows none.
      counts={current ? <Counts api={api} id={read.document.id} /> : undefined}
    />
  )
  return (
    <Container size="xl" className="bp-document">
      <Breadcrumb crumbs={crumbsOf(read.document.path, kind, slug, stepsOf(read.document.path))} />
      <div className="bp-document-grid">
        <main className="bp-document-main">
          <HeaderBand
            type={header.type}
            status={header.status}
            stage={header.stage}
            title={header.title}
            supersededBy={
              header.superseded_by === undefined ? undefined : (
                <>
                  superseded by{' '}
                  <Link to="/d/$" params={{ _splat: header.superseded_by }} preload={false}>
                    {header.superseded_by}
                  </Link>
                </>
              )
            }
            actions={
              <DocumentActions
                api={api}
                file={content}
                name={fileOf(read.document.path)}
                link={link}
                apiPath={apiPath}
              />
            }
          >
            <Stack gap={2} className="bp-meta">
              <Text ff="monospace" size="sm" c="dimmed" className="bp-doc-path">
                {read.document.path}
              </Text>
              <Text size="sm">
                owners: {header.owners.join(', ')} ·{' '}
                {author !== undefined && <>last author: {author} · </>}
                <time dateTime={when} title={dayOf(when)}>
                  {ago(when)}
                </time>{' '}
                · r{revision}
                {current && (
                  <>
                    {' '}
                    · <IndexStateMark api={api} document={latest} onRead={onRead} />
                  </>
                )}
                {header.status === 'approved' &&
                  header.approved_by !== undefined &&
                  header.approved_at !== undefined && (
                    <>
                      {' '}
                      · Approved by {header.approved_by} on {dayOf(header.approved_at)}
                    </>
                  )}
              </Text>
            </Stack>
          </HeaderBand>
          <Stack gap="sm">
            {current && latest.index_status === 'failed' && (
              <IndexFailure api={api} document={latest} />
            )}
            {newer && (
              <Alert icon={<IconRefresh />} title="This document has changed" className="bp-newer">
                <Group gap="xs">
                  <Text size="sm">
                    Revision {latest.revision} is the latest. This page shows revision{' '}
                    {read.document.revision}.
                  </Text>
                  <Button
                    variant="outline"
                    size="compact-sm"
                    onClick={() => void router.invalidate()}
                  >
                    Reload
                  </Button>
                </Group>
              </Alert>
            )}
            {read.version !== null && (
              <Alert
                icon={<IconHistory />}
                title={`Revision ${read.version.revision} of ${read.document.revision}`}
                className="bp-old-revision"
              >
                <Group gap="xs">
                  {read.version.revision === read.document.revision ? (
                    <Text size="sm">This is the latest revision.</Text>
                  ) : (
                    <>
                      <Text size="sm">
                        This is not the latest revision.
                        {read.version.change_note !== null &&
                          ` Its note: ${read.version.change_note}`}
                      </Text>
                      {/* The comparison of two revisions comes with the Versions screen. */}
                      <Link
                        to="/d/$"
                        params={{ _splat: read.document.id }}
                        preload={false}
                        className="bp-link"
                      >
                        Open the latest
                      </Link>
                    </>
                  )}
                </Group>
              </Alert>
            )}
            {asset !== undefined && (
              <ErrorPanel error={asset.error} onRetry={() => void openAsset(asset.path)}>
                <Text size="sm">The file {asset.name} of this document could not be read.</Text>
              </ErrorPanel>
            )}
            {/* Read alone: Header, Versions, Links, Assets and Activity come with the screens that write. */}
            <Tabs value="read" className="bp-tabs">
              <Tabs.List>
                <Tabs.Tab value="read">Read</Tabs.Tab>
              </Tabs.List>
              <Tabs.Panel value="read" pt="sm">
                {read.composed === null ? (
                  <FileCard
                    api={api}
                    file={content}
                    name={fileOf(read.document.path)}
                    mediaType={read.document.media_type}
                    size={read.document.size_bytes}
                  />
                ) : (
                  <Article
                    composed={read.composed}
                    api={api}
                    services={articles}
                    dark={
                      document.documentElement.getAttribute('data-mantine-color-scheme') === 'dark'
                    }
                    onOpen={open}
                    onSignedOut={() => signOutOf(router)}
                    onGrew={grew}
                  />
                )}
              </Tabs.Panel>
            </Tabs>
          </Stack>
        </main>
        <Box className="bp-rail" visibleFrom="lg">
          {railOf}
        </Box>
      </div>
      <Box className="bp-rail-button" hiddenFrom="lg">
        <Button
          variant="default"
          size="compact-sm"
          leftSection={<IconListDetails size={16} stroke={1.8} aria-hidden="true" />}
          onClick={() => setRail(true)}
        >
          On this page
        </Button>
      </Box>
      <Drawer
        opened={rail}
        onClose={() => setRail(false)}
        position="right"
        title="On this page"
        size="xs"
        className="bp-rail-drawer"
        // Mantine gives the close button of a drawer no name (read in its source, 9.8.3: `DrawerCloseButton` spreads what
        // it is given, and nothing by default): said here, as a screen reader reads the name alone.
        closeButtonProps={{ 'aria-label': 'Close' }}
      >
        {railOf}
      </Drawer>
    </Container>
  )
}
