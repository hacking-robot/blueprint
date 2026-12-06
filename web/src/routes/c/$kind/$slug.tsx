import {
  Alert,
  Button,
  Container,
  Group,
  Skeleton,
  Stack,
  Table,
  Tabs,
  Text,
  Title,
} from '@mantine/core'
import { IconArchive, IconPin, IconPinnedOff, IconX } from '@tabler/icons-react'
import {
  createFileRoute,
  notFound,
  useLoaderData,
  useNavigate,
  useRouterState,
  useSearch,
} from '@tanstack/react-router'
import { useState } from 'react'
import type { Collection } from '../../../api/client'
import { Breadcrumb, type Crumb } from '../../../components/Breadcrumb'
import { DocTable } from '../../../components/DocTable'
import { FolderTree } from '../../../components/FolderTree'
import { NotFoundPage } from '../../../components/NotFound'
import { kindOfAddress, kindOfSegment } from '../../../documents'
import { type Filters, queryOf, readFilters, writeFilters } from '../../../filters'
import { orNotFound } from '../../../not-found'
import { keepPins, pinsKept } from '../../../pins'
import { dayOf } from '../../../time'

/** What the address may hold (ui.md, section 6.3): `?path=` names a folder, and each filter is one value. */
type Address = Partial<Record<'path' | 'type' | 'status' | 'stage' | 'active' | 'sort', string>>

export const Route = createFileRoute('/c/$kind/$slug')({
  // The filters are kept in the address, that a folder and a set of filters can be linked to.
  validateSearch: (search: Record<string, unknown>): Address => {
    const address: Address = {}
    for (const key of ['path', 'type', 'status', 'stage', 'active', 'sort'] as const) {
      const value = search[key]
      // What is not a value, or is not one of these, is left out: an address is written by anyone.
      if (typeof value === 'string') address[key] = value
    }
    return address
  },
  // The page reads again when the address changes: the listing follows the filters.
  loaderDeps: ({ search }) => search,
  loader: async ({ context, params, deps }) => {
    // A kind the portal knows is one of its three, and a collection the API does not know is no page (ui.md, section 8).
    const kind = kindOfSegment(params.kind)
    if (kind === undefined) throw notFound()
    const collection = await orNotFound(() => context.api.collection(kind.segment, params.slug))
    const filters = readFilters(deps)
    // The first page with the count of every document that matches the filters, the folders of the collection,
    // and the count of every live document in it, read at once.
    const [first, list, every] = await Promise.all([
      context.api.listDocuments(queryOf(filters, collection.address)),
      context.api.listFolders({ collection: collection.address }),
      context.api.listDocuments({ collection: collection.address, limit: 1, count: 'true' }),
    ])
    return { collection, first, folders: list.folders, live: every.count ?? 1 }
  },
  pendingComponent: CollectionLoading,
  // Shown by the route itself, not left to the root (`NotFoundPage`).
  notFoundComponent: NotFoundPage,
  component: CollectionScreen,
})

/** What shows while the collection is read: the shape of the page. */
function CollectionLoading() {
  return (
    <Container size="xl">
      <Stack gap="md" aria-busy="true" role="status" aria-label="Loading the collection">
        <Skeleton height={16} maw={280} />
        <Skeleton height={30} maw={420} />
        <Skeleton height={18} maw={640} />
        <Skeleton height={36} />
        <Skeleton height={280} />
      </Stack>
    </Container>
  )
}

const TABS = ['documents', 'folders', 'about'] as const
type Tab = (typeof TABS)[number]

/** The tab the list of tabs names, and Documents for one it does not. */
function tabOf(value: string | null): Tab {
  return TABS.find((tab) => tab === value) ?? 'documents'
}

/** The fields of a collection as its About tab shows them (ui.md, section 6.3). Read-only: administrators change them in Admin. */
function About({ collection }: { readonly collection: Collection }) {
  const labels = Object.entries(collection.labels)
  const rows: [string, string][] = [
    ['Kind', collection.kind],
    ['Slug', collection.slug],
    ['Name', collection.name],
    ['Description', collection.description ?? 'None'],
    ['Owners', collection.owners.join(', ')],
    ['Default classification', collection.default_classification ?? 'None'],
    [
      'Labels',
      labels.length === 0 ? 'None' : labels.map(([name, value]) => `${name}=${value}`).join(', '),
    ],
    ['Status', collection.status],
    ['Created', dayOf(collection.created_at)],
    ['Updated', dayOf(collection.updated_at)],
    ['Archived', collection.archived_at === null ? 'Not archived' : dayOf(collection.archived_at)],
  ]
  return (
    <Table withTableBorder withColumnBorders className="bp-about">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Field</Table.Th>
          <Table.Th>Value</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows
          .filter(([field]) => field !== 'Archived' || collection.archived_at !== null)
          .map(([field, value]) => (
            <Table.Tr key={field}>
              <Table.Td>{field}</Table.Td>
              <Table.Td>{value}</Table.Td>
            </Table.Tr>
          ))}
      </Table.Tbody>
    </Table>
  )
}

/**
 * The page of a collection (ui.md, section 6.3): its name, its description,
 * its owners and the number of its live documents; then its documents in a
 * table with the filters on top, its folders as a tree, and what is known of
 * it. The listing follows the filters, which are kept in the address. The New
 * button and the changing of the fields come with the screens that write.
 */
function CollectionScreen() {
  const read = useLoaderData({ from: '/c/$kind/$slug' })
  const { api } = Route.useRouteContext()
  const address = useSearch({ from: '/c/$kind/$slug' })
  const navigate = useNavigate()
  // The route reads the page again when the address changes: the table waits meanwhile.
  const busy = useRouterState({ select: (state) => state.isLoading })
  const [tab, setTab] = useState<Tab>('documents')
  const [pins, setPins] = useState(pinsKept)
  // Nothing is read while the route has not given its answer, and for a moment after its loader ended in an error or
  // in a not-found, before the router shows that (measured on 2026-12-06 with TanStack Router 1.170.46).
  if (read === undefined) return <CollectionLoading />
  const { collection, first, folders, live } = read
  const filters = readFilters(address)
  const pinned = pins.includes(collection.address)

  const change = (patch: Partial<Filters>): void => {
    void navigate({ to: '.', search: writeFilters({ ...filters, ...patch }), replace: true })
  }
  // A folder of the tree was selected: the documents in it, which the Documents tab shows.
  const inFolder = (path: string): void => {
    setTab('documents')
    change({ path })
  }
  const togglePin = (): void =>
    setPins(
      keepPins(
        pinned ? pins.filter((pin) => pin !== collection.address) : [...pins, collection.address],
      ),
    )

  const kind = kindOfAddress(collection.address)
  const crumbs: Crumb[] = [
    {
      name: kind?.label ?? collection.kind,
      where: { route: 'kinds', kind: kind?.segment ?? collection.kind },
    },
    { name: collection.name },
  ]
  return (
    <Container size="xl">
      <Stack gap="md">
        <Breadcrumb crumbs={crumbs} />
        <div>
          <Group gap="xs" wrap="nowrap" justify="space-between">
            <Title order={1} size="h2">
              {collection.name}
            </Title>
            <Button
              variant="subtle"
              size="compact-sm"
              leftSection={
                pinned ? (
                  <IconPinnedOff size={14} stroke={1.8} />
                ) : (
                  <IconPin size={14} stroke={1.8} />
                )
              }
              onClick={togglePin}
              aria-pressed={pinned}
              className="bp-pin"
            >
              {pinned ? 'Pinned on Home' : 'Pin on Home'}
            </Button>
          </Group>
          {collection.description !== null && <Text c="dimmed">{collection.description}</Text>}
          <Text size="sm">
            owners: {collection.owners.join(', ')} · {live} {live === 1 ? 'document' : 'documents'}
          </Text>
        </div>
        {/* An archived collection shows a banner and no New button (ui.md, section 6.3). */}
        {collection.status === 'archived' && (
          <Alert
            color="orange"
            icon={<IconArchive />}
            title="This collection is archived"
            className="bp-archived"
          >
            It was archived on {dayOf(collection.archived_at ?? collection.updated_at)}. Its
            documents are read here, and not changed.
          </Alert>
        )}
        <Tabs value={tab} onChange={(next) => setTab(tabOf(next))} className="bp-tabs">
          <Tabs.List>
            <Tabs.Tab value="documents">Documents</Tabs.Tab>
            <Tabs.Tab value="folders">Folders</Tabs.Tab>
            <Tabs.Tab value="about">About</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="documents" pt="sm">
            <Stack gap="sm">
              {filters.path !== '' && (
                <Group gap="xs" wrap="nowrap">
                  {/* A chip that is a button: the keyboard reaches it, and its name says what it does. */}
                  <button
                    type="button"
                    className="bp-chip bp-folder-chip"
                    aria-label="Clear the folder filter"
                    onClick={() => change({ path: '' })}
                  >
                    Folder: {filters.path.slice(filters.path.lastIndexOf('/') + 1)}
                    <IconX size={12} stroke={1.8} aria-hidden="true" />
                  </button>
                  <Text size="sm" c="dimmed" ff="monospace" className="bp-path">
                    {filters.path}
                  </Text>
                </Group>
              )}
              {/* A new list for each change of the filters, which brings the first page that was read for them (DocTable). */}
              <DocTable
                api={api}
                collection={collection.address}
                filters={filters}
                first={first}
                live={live}
                busy={busy}
                onFilters={change}
              />
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="folders" pt="sm">
            <FolderTree
              api={api}
              collection={collection.address}
              root={folders}
              selected={filters.path}
              onSelect={inFolder}
            />
          </Tabs.Panel>
          <Tabs.Panel value="about" pt="sm">
            <About collection={collection} />
          </Tabs.Panel>
        </Tabs>
      </Stack>
    </Container>
  )
}
