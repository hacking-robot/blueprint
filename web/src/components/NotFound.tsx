import { Stack, Text, Title } from '@mantine/core'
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
      <Link to="/" className="bp-link">
        Back to the home page
      </Link>
    </Stack>
  )
}
