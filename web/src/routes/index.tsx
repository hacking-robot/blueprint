import {
  ActionIcon,
  Button,
  Card,
  Container,
  Group,
  Menu,
  Paper,
  Skeleton,
  Stack,
  Text,
  Title,
} from '@mantine/core'
import { IconPin, IconPinnedOff } from '@tabler/icons-react'
import { createFileRoute, Link, useLoaderData } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import type { ApiClient, Collection, ListedDocument } from '../api/client'
import { StatusBadge, TypeIcon } from '../components/Badges'
import { collectionOf, KINDS, needsMe } from '../documents'
import { keepPins, pinsKept } from '../pins'
import { ago } from '../time'

/**
 * The most documents in review that are read to find the ones that wait for
 * the person: twenty pages of a hundred. Beyond them a document in review is
 * not on Home.
 */
export const IN_REVIEW_READ = 2_000

/**
 * Every document in review, page after page, as far as `IN_REVIEW_READ`. The
 * listing has no filter by reviewer in R1: asked for the documents in review
 * that the person owns (`owner`), it left out a document that named them its
 * reviewer and that somebody else owned (found in the first review of P4,
 * 2026-12-06, on the API), so the documents that wait for the person are
 * chosen from these (`needsMe`).
 */
export async function documentsInReview(
  api: Pick<ApiClient, 'listDocuments'>,
): Promise<ListedDocument[]> {
  const documents: ListedDocument[] = []
  let cursor: string | undefined
  do {
    const page = await api.listDocuments({
      status: ['in-review'],
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    })
    documents.push(...page.documents)
    cursor = page.next_cursor ?? undefined
  } while (cursor !== undefined && documents.length < IN_REVIEW_READ)
  return documents
}

export const Route = createFileRoute('/')({
  // Home asks the API three times, and once more for each page of the documents in review. A pass of the pointer
  // over a link to it is not to ask them.
  loader: async ({ context }) => {
    const me = (await context.me()).name
    const [reviewing, recent, collections] = await Promise.all([
      documentsInReview(context.api),
      context.api.listDocuments({ sort: 'updated:desc', limit: 10, count: 'true' }),
      context.api.collections(),
    ])
    return {
      me,
      needs: reviewing.filter((document) => needsMe(document, me)),
      recent: recent.documents,
      // The count of every live document, which says whether the instance is empty. When the API gives none, what is listed.
      count: recent.count ?? recent.documents.length,
      collections,
    }
  },
  pendingComponent: HomeLoading,
  component: Home,
})

const NOTHING = 'Nothing is waiting for you.'

/** `Good morning` from five to noon, `Good afternoon` until six, and `Good evening` from six, and until five in the night. */
export function greeting(hour: number): string {
  if (hour >= 5 && hour < 12) return 'Good morning'
  if (hour >= 12 && hour < 18) return 'Good afternoon'
  return 'Good evening'
}

/** The name of a collection as the screens write it: its own, or its address when the API gave no collection for it. */
function nameOf(address: string, collections: readonly Collection[]): string {
  return collections.find((collection) => collection.address === address)?.name ?? address
}

/** A collection as a step of a path is written: `Applications › Checkout`. */
function collectionLabel(address: string, collections: readonly Collection[]): string {
  const [segment, slug] = address.split('/')
  const kind = KINDS.find((entry) => entry.segment === segment)
  return `${kind?.label ?? segment} › ${collections.find((collection) => collection.address === address)?.name ?? slug}`
}

/** The links of a collection: its two segments as the route of the collection takes them. */
function paramsOf(address: string): { kind: string; slug: string } {
  const [kind, slug] = address.split('/')
  return { kind: kind ?? '', slug: slug ?? '' }
}

/**
 * A document on a list (ui.md, section 6.1): its type, its title as the link
 * to it, its collection and when it was updated, and its status.
 */
export function DocumentRow({
  document,
  collections,
}: {
  readonly document: ListedDocument
  readonly collections: readonly Collection[]
}) {
  return (
    <li className="bp-row">
      <TypeIcon type={document.header.type} />
      <div className="bp-row-text">
        <Link
          to="/d/$"
          params={{ _splat: document.id }}
          className="bp-link bp-row-title"
          preload={false}
        >
          {document.header.title}
        </Link>
        <Text size="sm" c="dimmed" className="bp-row-path">
          <Link
            to="/c/$kind/$slug"
            params={paramsOf(collectionOf(document.path))}
            className="bp-link"
            preload={false}
          >
            {nameOf(collectionOf(document.path), collections)}
          </Link>{' '}
          · {ago(document.updated_at)}
        </Text>
      </div>
      <StatusBadge status={document.header.status} />
    </li>
  )
}

/** What is shown while Home is read: the shape of the page. */
function HomeLoading() {
  return (
    <Container size="xl">
      <Stack gap="lg" aria-busy="true" role="status" aria-label="Loading the home page">
        <Skeleton height={28} maw={360} />
        <Group grow align="flex-start">
          <Skeleton height={220} />
          <Skeleton height={220} />
        </Group>
        <Skeleton height={36} maw={520} />
      </Stack>
    </Container>
  )
}

/** The instance has no document (ui.md, section 6.1): three steps, each with the screen that does it. */
function EmptyInstance() {
  const steps = ['Create a collection', 'Create a document', 'Invite a colleague']
  return (
    <Paper withBorder p="md" className="bp-empty">
      <Stack gap="xs" align="flex-start">
        <Text>This Blueprint has no document yet. Three steps begin:</Text>
        <ol className="bp-steps">
          {steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {/* The three screens come with P5 and P6, as the tasks say; the buttons come with them. */}
        <Text size="sm" c="dimmed">
          The buttons for these steps come with the next screens.
        </Text>
      </Stack>
    </Paper>
  )
}

/** One of the two lists of Home: a title, a count, and what is in it. */
function Panel({
  title,
  count,
  empty,
  children,
}: {
  readonly title: string
  readonly count: number
  readonly empty: string
  readonly children: ReactNode
}) {
  return (
    <Card withBorder padding="sm" radius="md" className="bp-panel">
      <Group justify="space-between" mb="xs">
        <Text fw={600}>{title}</Text>
        <Text c="dimmed">{count}</Text>
      </Group>
      {count === 0 ? <Text c="dimmed">{empty}</Text> : children}
    </Card>
  )
}

/**
 * Home (ui.md, section 6.1): what needs the person, what was updated lately,
 * and the collections they pinned. The instance with no document shows the
 * three steps that begin.
 */
function Home() {
  const read = useLoaderData({ from: '/' })
  // Nothing is read while the route has not given its answer, and for a moment after its loader ended in an error,
  // before the router shows that (measured on 2026-12-06 with TanStack Router 1.170.46): the page is never blank.
  const [pins, setPins] = useState(pinsKept)
  if (read === undefined) return <HomeLoading />
  const { me, needs, recent, count, collections } = read
  // The hour of the day where the browser is.
  const hello = greeting(new Date().getHours())
  const pin = (address: string): void => setPins(keepPins([...pins, address]))
  const unpin = (address: string): void => setPins(keepPins(pins.filter((pin) => pin !== address)))
  // As the side navigation groups them: by kind, then by name.
  const notPinned = collections
    .filter((collection) => !pins.includes(collection.address))
    .sort(
      (a, b) =>
        KINDS.findIndex((kind) => kind.kind === a.kind) -
          KINDS.findIndex((kind) => kind.kind === b.kind) || a.name.localeCompare(b.name),
    )
  return (
    <Container size="xl">
      <Stack gap="lg">
        <Title order={1} size="h2">
          {hello}, {me}
        </Title>
        {/* The two lists stand side by side where two of them fit, and one under the other elsewhere (the style of
            `.bp-home-columns`): held on one line, each broke its titles letter by letter on a phone (found by hand on
            2026-12-06, at 390 px). */}
        {count === 0 ? (
          <EmptyInstance />
        ) : (
          <Group grow align="flex-start" className="bp-home-columns">
            <Panel title="In review for you" count={needs.length} empty={NOTHING}>
              <ul className="bp-documents">
                {needs.map((document) => (
                  <DocumentRow key={document.id} document={document} collections={collections} />
                ))}
              </ul>
            </Panel>
            <Panel title="Recently updated" count={recent.length} empty="No document yet.">
              <ul className="bp-documents">
                {recent.map((document) => (
                  <DocumentRow key={document.id} document={document} collections={collections} />
                ))}
              </ul>
            </Panel>
          </Group>
        )}
        <Group gap="xs" align="center" wrap="wrap" className="bp-pins">
          <Text fw={600}>Pinned:</Text>
          {pins.length === 0 && <Text c="dimmed">No collection pinned yet.</Text>}
          {pins.map((address) => {
            const found = collections.find((collection) => collection.address === address)
            return (
              <Group key={address} gap={4} wrap="nowrap">
                {found === undefined ? (
                  <Text c="dimmed">{address}</Text>
                ) : (
                  <Link
                    to="/c/$kind/$slug"
                    params={paramsOf(address)}
                    className="bp-link"
                    preload={false}
                  >
                    {collectionLabel(address, collections)}
                  </Link>
                )}
                <ActionIcon
                  variant="subtle"
                  size="sm"
                  aria-label={`Unpin ${found?.name ?? address}`}
                  onClick={() => unpin(address)}
                >
                  <IconPinnedOff size={14} stroke={1.8} />
                </ActionIcon>
              </Group>
            )
          })}
          {notPinned.length > 0 && (
            <Menu position="bottom-start">
              <Menu.Target>
                <Button
                  variant="subtle"
                  size="compact-sm"
                  leftSection={<IconPin size={14} stroke={1.8} />}
                  aria-label="Pin a collection"
                >
                  Pin
                </Button>
              </Menu.Target>
              <Menu.Dropdown>
                {notPinned.map((collection) => (
                  <Menu.Item
                    key={collection.id}
                    onClick={() => pin(collection.address)}
                    data-archived={collection.status === 'archived' ? '' : undefined}
                  >
                    {collectionLabel(collection.address, collections)}
                  </Menu.Item>
                ))}
              </Menu.Dropdown>
            </Menu>
          )}
        </Group>
      </Stack>
    </Container>
  )
}
