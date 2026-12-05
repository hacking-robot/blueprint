import { Center, Text } from '@mantine/core'

/** What shows while a page is read: never a blank page (ui.md, section 8). */
export function Loading({ what = 'the page' }: { readonly what?: string }) {
  return (
    <Center h="60vh" role="status" aria-live="polite">
      <Text c="dimmed">Loading {what}…</Text>
    </Center>
  )
}
