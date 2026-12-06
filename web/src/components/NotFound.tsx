import { Container, Stack, Text, Title } from '@mantine/core'
import { Link } from '@tanstack/react-router'

/**
 * A page that does not exist (ui.md, section 8): a short sentence and a link
 * to Home. The search field the design gives it comes with the search screen.
 */
export function NotFound() {
  return (
    <Stack gap="sm">
      <Title order={1}>There is no page at this address</Title>
      <Text>The address may be mistyped, or the page is not built yet.</Text>
      {/* A pass of the pointer over the link is not to load Home. */}
      <Link to="/" className="bp-link" preload={false}>
        Back to the home page
      </Link>
    </Stack>
  )
}

/**
 * The same page inside the frame, where the route that was followed to ends
 * in no page. Each route of a screen declares it, and does not leave it to the
 * root: with TanStack Router 1.170.46 (router-core 1.171.39) a not-found is
 * lost on a change of page when the nearest page of "no page" is the root's,
 * which stays matched from page to page (measured on 2026-12-06: the route
 * was settled as a success without its data, and the page stayed on its
 * skeleton); declared by the route itself, it is shown.
 */
export function NotFoundPage() {
  return (
    <Container size="xl">
      <NotFound />
    </Container>
  )
}
