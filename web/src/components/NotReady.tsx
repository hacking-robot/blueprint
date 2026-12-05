import { Alert, Button, Stack, Text } from '@mantine/core'
import { IconClock, IconRefresh } from '@tabler/icons-react'

export interface NotReadyProps {
  /** Tries what failed again. */
  readonly onRetry: () => void
  /** The id of the request in the logs of the service, when the answer of the API carried one. */
  readonly requestId?: string
}

/**
 * The service is not ready: the API answered 503 (ui.md, section 8). A plain
 * page that says so, with a way to try again, wherever the answer comes: on
 * the sign-in page, and in the frame when the API will not say who is signed
 * in. It is the one page for that state, so that neither shows it as a
 * refusal.
 */
export function NotReady({ onRetry, requestId }: NotReadyProps) {
  return (
    <Alert color="orange" title="Blueprint is not ready" icon={<IconClock />}>
      <Stack gap="xs" align="flex-start">
        <Text>Blueprint is starting, or it is being maintained. Try again in a moment.</Text>
        {requestId !== undefined && (
          <Text size="sm" c="dimmed">
            Request id: <code>{requestId}</code>
          </Text>
        )}
        <Button variant="outline" leftSection={<IconRefresh />} onClick={onRetry}>
          Retry
        </Button>
      </Stack>
    </Alert>
  )
}
