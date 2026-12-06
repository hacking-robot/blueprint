import { Card, Container, Grid, Skeleton, Stack, Text, Title } from '@mantine/core'
import { IconArchive } from '@tabler/icons-react'
import { createFileRoute, Link, notFound, useLoaderData } from '@tanstack/react-router'
import type { Collection } from '../../../api/client'
import { NotFoundPage } from '../../../components/NotFound'
import { type Kind, kindOfSegment } from '../../../documents'

export const Route = createFileRoute('/c/$kind/')({
  loader: async ({ context, params }) => {
    // A kind the portal knows is one of its three; any other first segment is no page (ui.md, section 8).
    const kind = kindOfSegment(params.kind)
    if (kind === undefined) throw notFound()
    const collections = await context.api.collections({ kind: kind.segment })
    return { kind, collections: [...collections].sort((a, b) => a.name.localeCompare(b.name)) }
  },
  pendingComponent: KindLoading,
  // Shown by the route itself, not left to the root (`NotFoundPage`).
  notFoundComponent: NotFoundPage,
  component: KindScreen,
})

/** What shows while the collections of a kind are read: the shape of the page. */
function KindLoading() {
  return (
    <Container size="xl">
      <Stack gap="md" aria-busy="true" role="status" aria-label="Loading the collections">
        <Skeleton height={30} maw={360} />
        <Skeleton height={110} />
        <Skeleton height={110} />
      </Stack>
    </Container>
  )
}

/** A collection of the kind (ui.md, section 5): its name leads to it; an archived one is greyed out. */
function CardOf({ kind, collection }: { readonly kind: Kind; readonly collection: Collection }) {
  const archived = collection.status === 'archived'
  return (
    <Card
      withBorder
      padding="sm"
      radius="md"
      data-archived={archived ? '' : undefined}
      className="bp-kind-card"
    >
      <Stack gap={4}>
        {/* A pass of the pointer over a card is not to load its collection. */}
        <Link
          to="/c/$kind/$slug"
          params={{ kind: kind.segment, slug: collection.slug }}
          className="bp-link bp-card-title"
          preload={false}
        >
          {collection.name}
        </Link>
        {collection.description !== null && <Text size="sm">{collection.description}</Text>}
        <Text size="sm" c="dimmed">
          owners: {collection.owners.join(', ')}
          {archived && (
            <>
              {' '}
              · <IconArchive size={12} stroke={1.8} aria-hidden="true" /> archived
            </>
          )}
        </Text>
      </Stack>
    </Card>
  )
}

/**
 * The collections of a kind (ui.md, section 12: `/c/{kind}`), as cards. An
 * archived one is greyed out. Creating one is Admin's, and comes with P6.
 */
function KindScreen() {
  const read = useLoaderData({ from: '/c/$kind/' })
  // Nothing is read while the route has not given its answer, and for a moment after its loader ended in an error or
  // in a not-found, before the router shows that (measured on 2026-12-06 with TanStack Router 1.170.46).
  if (read === undefined) return <KindLoading />
  const { kind, collections } = read
  return (
    <Container size="xl">
      <Stack gap="md">
        <div>
          <Title order={1} size="h2">
            {kind.label}
          </Title>
          <Text size="sm">
            {collections.length} {collections.length === 1 ? 'collection' : 'collections'}
          </Text>
        </div>
        {collections.length === 0 ? (
          <div className="bp-empty" role="status">
            <Text>No collection yet.</Text>
            <Text size="sm" c="dimmed">
              A collection is created in Admin, which comes with the next screens.
            </Text>
          </div>
        ) : (
          <Grid className="bp-kind-cards">
            {collections.map((collection) => (
              <Grid.Col key={collection.id} span={{ base: 12, sm: 6, lg: 4 }}>
                <CardOf kind={kind} collection={collection} />
              </Grid.Col>
            ))}
          </Grid>
        )}
      </Stack>
    </Container>
  )
}
