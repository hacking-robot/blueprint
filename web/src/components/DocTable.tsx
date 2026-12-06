import { ActionIcon, Button, Group, Menu, Stack, Table, Text, UnstyledButton } from '@mantine/core'
import {
  IconArrowDown,
  IconArrowsSort,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconDotsVertical,
  IconX,
} from '@tabler/icons-react'
import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import type { ApiClient, DocumentList, ListedDocument } from '../api/client'
import { STAGES, STATUSES, TYPES } from '../api/client'
import { ApiProblemError } from '../api/problems'
import {
  addressOf,
  directionOf,
  type Filters,
  filtered,
  NO_FILTERS,
  ORDERS,
  queryOf,
  sorted,
  toggled,
} from '../filters'
import { signOutOf } from '../sign-in'
import { ago, dayOf } from '../time'
import { StageBadge, StatusBadge, TypeLabel } from './Badges'
import { EmptyState } from './EmptyState'
import { ErrorPanel } from './ErrorPanel'

export interface DocTableProps {
  readonly api: Pick<ApiClient, 'listDocuments'>
  /** The address of the collection the documents are in. */
  readonly collection: string
  readonly filters: Filters
  /** The first page, as the route read it for these filters, with the count of every document that matches them. */
  readonly first: DocumentList
  /** How many live documents the collection holds, whatever their state: a collection whose documents are none of them active is not empty. */
  readonly live: number
  /** The page is being read again, for other filters: the table waits, and is not left as if it were the answer. */
  readonly busy: boolean
  readonly onFilters: (patch: Partial<Filters>) => void
}

/** A dropdown of the filter bar (ui.md, section 6.3): `Type ▾`. Each of its values is switched where it is; the menu stays open, that more than one can be. */
function FilterMenu<T extends string>({
  label,
  chosen,
  options,
  onToggle,
  onClear,
}: {
  readonly label: string
  readonly chosen: readonly T[]
  readonly options: readonly T[]
  readonly onToggle: (value: T) => void
  readonly onClear: () => void
}) {
  return (
    <Group gap={2} wrap="nowrap">
      <Menu position="bottom-start" closeOnItemClick={false}>
        <Menu.Target>
          {/* The name says what is chosen, as the text does: a screen reader would read the name alone. */}
          <UnstyledButton
            className="bp-filter"
            aria-label={
              chosen.length === 0 ? `${label} filter` : `${label} filter: ${chosen.join(', ')}`
            }
          >
            <Group gap={4} wrap="nowrap">
              {chosen.length === 0 ? label : `${label}: ${chosen.join(', ')}`}
              <IconChevronDown size={14} stroke={1.8} aria-hidden="true" />
            </Group>
          </UnstyledButton>
        </Menu.Target>
        <Menu.Dropdown>
          {options.map((option) => (
            // Mantine gives every item of a menu the role `menuitem` (measured on 2026-12-06), which has no checked state: the state is told in the name.
            <Menu.Item
              key={option}
              leftSection={
                chosen.includes(option) ? (
                  <IconCheck size={14} stroke={1.8} aria-hidden="true" />
                ) : (
                  <span className="bp-filter-space" />
                )
              }
              onClick={() => onToggle(option)}
            >
              {option}
              {chosen.includes(option) && <span className="bp-visually-hidden"> (chosen)</span>}
            </Menu.Item>
          ))}
        </Menu.Dropdown>
      </Menu>
      {chosen.length > 0 && (
        <ActionIcon
          variant="subtle"
          size="xs"
          aria-label={`Clear the ${label} filter`}
          onClick={onClear}
        >
          <IconX size={12} stroke={1.8} aria-hidden="true" />
        </ActionIcon>
      )}
    </Group>
  )
}

/** `Sort: Updated ▾`: one order at a time. */
function SortMenu({
  filters,
  onSort,
}: {
  readonly filters: Filters
  readonly onSort: (field: string) => void
}) {
  const now = ORDERS.find((order) => filters.sort.startsWith(`${order.field}:`))
  return (
    <Menu position="bottom-start">
      <Menu.Target>
        <UnstyledButton
          className="bp-filter"
          aria-label={now === undefined || now.field === 'updated' ? 'Sort' : `Sort: ${now.label}`}
        >
          <Group gap={4} wrap="nowrap">
            Sort: {now?.label ?? 'Updated'}
            <IconChevronDown size={14} stroke={1.8} aria-hidden="true" />
          </Group>
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        {ORDERS.map((order) => (
          <Menu.Item key={order.field} onClick={() => onSort(order.field)}>
            {order.label}
            {order.field === (now?.field ?? 'updated') && (
              <span className="bp-visually-hidden"> (the order now)</span>
            )}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  )
}

/** What says how a column is sorted, on its header. */
function SortMark({ direction }: { readonly direction: 'ascending' | 'descending' | undefined }) {
  if (direction === 'ascending') return <IconArrowUp size={14} stroke={1.8} aria-hidden="true" />
  if (direction === 'descending') return <IconArrowDown size={14} stroke={1.8} aria-hidden="true" />
  return (
    <IconArrowsSort
      size={14}
      stroke={1.8}
      aria-hidden="true"
      style={{ color: 'var(--mantine-color-dimmed)' }}
    />
  )
}

/** A document of the table (ui.md, section 6.3): its title as the link to it, its path under it, its type, status, stage, owners, and when it was updated. */
function Row({ document }: { readonly document: ListedDocument }) {
  const { header } = document
  const navigate = useNavigate()
  const open = (): void => {
    void navigate({ to: '/d/$', params: { _splat: document.id } })
  }
  return (
    <Table.Tr className={header.status === 'deprecated' ? 'bp-row-deprecated' : undefined}>
      <Table.Td>
        <Stack gap={0}>
          {/* A pass of the pointer over a row is not to load the document. */}
          <Link
            to="/d/$"
            params={{ _splat: document.id }}
            className="bp-link bp-row-title"
            preload={false}
            data-document-id={document.id}
          >
            {header.title}
          </Link>
          <Text size="sm" c="dimmed" ff="monospace" className="bp-path">
            {document.path}
          </Text>
        </Stack>
      </Table.Td>
      <Table.Td>
        <TypeLabel type={header.type} />
      </Table.Td>
      <Table.Td>
        <StatusBadge status={header.status} />
      </Table.Td>
      <Table.Td>{header.stage === undefined ? '' : <StageBadge stage={header.stage} />}</Table.Td>
      <Table.Td className="bp-owners">{header.owners.join(', ')}</Table.Td>
      <Table.Td>
        <time dateTime={document.updated_at} title={dayOf(document.updated_at)}>
          {ago(document.updated_at)}
        </time>
      </Table.Td>
      <Table.Td>
        {/* Open alone is built in P4; Edit header, Approve and Delete come with the screens that write. */}
        <Menu position="bottom-end">
          <Menu.Target>
            <ActionIcon
              variant="subtle"
              size="sm"
              aria-label={`Actions for ${header.title}`}
              className="bp-row-menu"
            >
              <IconDotsVertical size={16} stroke={1.8} aria-hidden="true" />
            </ActionIcon>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Item onClick={open} className="bp-open">
              Open
            </Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </Table.Td>
    </Table.Tr>
  )
}

/**
 * The documents of a collection (ui.md, section 6.3), a table with the
 * filters on top. A column header sorts; "Load more" asks for the page after
 * the cursor. The first page comes from the route, and the others are read
 * here as they are asked for. A change of the filters brings another first
 * page: the list is drawn anew for it, and the bar of the filters stays where
 * it is, since a menu of it is to stay open while more than one value is
 * chosen (found by hand on 2026-12-06: drawn anew with the list, it closed on
 * the first choice, and the keyboard lost its place).
 */
export function DocTable({
  api,
  collection,
  filters,
  first,
  live,
  busy,
  onFilters,
}: DocTableProps) {
  const isFiltered = filtered(filters)
  const count = first.count ?? first.documents.length
  return (
    <Stack gap="sm">
      <Group gap="md" wrap="wrap" className="bp-filter-bar">
        {filters.active ? (
          // A chip that is a button: the keyboard reaches it, and its name says what it does.
          <button
            type="button"
            className="bp-chip bp-active"
            aria-label="Clear the Active documents filter"
            onClick={() => onFilters({ active: false })}
          >
            Active documents
            <IconX size={12} stroke={1.8} aria-hidden="true" />
          </button>
        ) : (
          <UnstyledButton
            className="bp-filter"
            onClick={() => onFilters({ active: true })}
            aria-label="Show the active documents alone"
          >
            All documents
          </UnstyledButton>
        )}
        <FilterMenu
          label="Type"
          chosen={filters.type}
          options={TYPES}
          onToggle={(type) => onFilters(toggled(filters, 'type', type))}
          onClear={() => onFilters({ type: [] })}
        />
        <FilterMenu
          label="Status"
          chosen={filters.status}
          options={STATUSES}
          onToggle={(status) => onFilters(toggled(filters, 'status', status))}
          onClear={() => onFilters({ status: [] })}
        />
        <FilterMenu
          label="Stage"
          chosen={filters.stage}
          options={STAGES}
          onToggle={(stage) => onFilters(toggled(filters, 'stage', stage))}
          onClear={() => onFilters({ stage: [] })}
        />
        <SortMenu
          filters={filters}
          onSort={(field) => onFilters({ sort: sorted(filters, field).sort })}
        />
        <Text size="sm" c="dimmed" className="bp-matches">
          {isFiltered ? `${count} ${count === 1 ? 'match' : 'matches'}` : ''}
        </Text>
      </Group>
      {/* A new list for each change of the filters, which brings the first page that was read for them. */}
      <Pages
        key={addressOf(filters)}
        api={api}
        collection={collection}
        filters={filters}
        first={first}
        live={live}
        busy={busy}
        onFilters={onFilters}
      />
    </Stack>
  )
}

/**
 * The list under the bar of the filters: the documents of the first page and
 * of the pages read after it, or what is said when there is none; and "Load
 * more". It is drawn anew for each first page.
 */
function Pages({ api, collection, filters, first, live, busy, onFilters }: DocTableProps) {
  const router = useRouter()
  // The pages after the first, each with the cursor of the one after it.
  const [more, setMore] = useState<readonly DocumentList[]>([])
  const [reading, setReading] = useState(false)
  const [failure, setFailure] = useState<unknown>(undefined)
  // What was asked for is dropped when the list is gone. DocTable gives it a key made of the filters, so
  // that a change of them draws a new one: each ask has a number, and one that is not the current is dropped.
  const asking = useRef(0)
  useEffect(
    () => () => {
      asking.current += 1
    },
    [],
  )
  const documents = [...first.documents, ...more.flatMap((page) => page.documents)]
  // The cursor of the page read last. A page that ends the listing has none: the first page's cursor is not taken again.
  const cursor = (more.at(-1) ?? first).next_cursor
  const isFiltered = filtered(filters)

  const loadMore = (): void => {
    // Not while the route reads the page again for other filters: the cursor is the one of the listing shown, which
    // is not the one being read for. (Found in the first review of P4, 2026-12-06.)
    if (cursor === null || reading || busy) return
    const ask = ++asking.current
    setReading(true)
    setFailure(undefined)
    api
      .listDocuments({ ...queryOf(filters, collection), count: undefined, cursor })
      .then(
        (page) => {
          if (asking.current === ask) setMore((pages) => [...pages, page])
        },
        (error: unknown) => {
          if (asking.current !== ask) return
          // The API no longer knows the credentials: the person signs in again, as for any page.
          if (error instanceof ApiProblemError && error.status === 401) signOutOf(router)
          setFailure(error)
        },
      )
      .finally(() => {
        if (asking.current === ask) setReading(false)
      })
  }

  const sortable = ['title', 'type', 'status', 'stage', 'updated'] as const
  const head = (field: (typeof sortable)[number], label: string) => (
    <Table.Th aria-sort={directionOf(filters, field)}>
      <UnstyledButton
        className="bp-sort"
        onClick={() => onFilters({ sort: sorted(filters, field).sort })}
      >
        <Group gap={4} wrap="nowrap">
          {label}
          <SortMark direction={directionOf(filters, field)} />
        </Group>
      </UnstyledButton>
    </Table.Th>
  )

  return (
    <>
      <div className={busy ? 'bp-table-wrap is-busy' : 'bp-table-wrap'} aria-busy={busy}>
        {documents.length === 0 ? (
          isFiltered ? (
            <EmptyState
              sentence="No document matches these filters."
              action={
                <Button variant="outline" onClick={() => onFilters(resetOf(filters))}>
                  Reset
                </Button>
              }
            />
          ) : live > 0 ? (
            // The chip of the active documents is on, and nothing in the collection is active. Found by hand on
            // 2026-12-06: an archived collection whose one document was deprecated said it had none.
            <EmptyState
              sentence="No active document."
              note="None is in draft, in review or approved. The others are shown with All documents."
              action={
                <Button variant="outline" onClick={() => onFilters({ active: false })}>
                  All documents
                </Button>
              }
            />
          ) : (
            <EmptyState
              sentence="No documents yet."
              note="The button to create one comes with the next screens."
            />
          )
        ) : (
          <Table withTableBorder withColumnBorders className="bp-doc-table">
            <Table.Thead>
              <Table.Tr>
                {head('title', 'Title')}
                {head('type', 'Type')}
                {head('status', 'Status')}
                {head('stage', 'Stage')}
                <Table.Th>Owners</Table.Th>
                {head('updated', 'Updated')}
                <Table.Th className="bp-actions">
                  <span className="bp-visually-hidden">Actions</span>
                </Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {documents.map((document) => (
                <Row key={document.id} document={document} />
              ))}
            </Table.Tbody>
          </Table>
        )}
      </div>
      {failure !== undefined && (
        <ErrorPanel error={failure} onRetry={loadMore}>
          <Text size="sm">The page after the one shown could not be read.</Text>
        </ErrorPanel>
      )}
      {cursor !== null && documents.length > 0 && failure === undefined && (
        <div>
          <Button
            variant="subtle"
            loading={reading}
            // Not while the route reads the page again for other filters (`loadMore`).
            disabled={busy}
            onClick={loadMore}
            className="bp-load-more"
          >
            Load more
          </Button>
        </div>
      )}
    </>
  )
}

/** The filters without any but the chip: what Reset returns to. The folder and the order are kept. */
export function resetOf(filters: Filters): Filters {
  return { ...NO_FILTERS, path: filters.path, sort: filters.sort }
}
