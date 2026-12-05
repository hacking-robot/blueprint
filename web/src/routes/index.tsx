import { Stack, Text, Title } from '@mantine/core'
import { createFileRoute, useLoaderData } from '@tanstack/react-router'
import { Loading } from '../components/Loading'

export const Route = createFileRoute('/')({
  component: Home,
})

/**
 * Home. Until the screens of the collection and of the document are built, it
 * says who is signed in, which is what `GET /v1/whoami` answered.
 */
function Home() {
  const principal = useLoaderData({ from: '__root__' })
  if (principal === undefined) return <Loading />
  return (
    <Stack gap="xs">
      <Title order={1}>Blueprint</Title>
      <Text>
        You are signed in as <strong>{principal.name}</strong>.
      </Text>
      <Text c="dimmed">
        The documents, the collections and the search are built in the next screens.
      </Text>
    </Stack>
  )
}
