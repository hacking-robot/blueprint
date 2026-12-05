import { Alert, Button, Stack, Text } from '@mantine/core'
import { IconAlertTriangle, IconRefresh } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { ApiProblemError } from '../api/problems'

export interface ErrorPanelProps {
  /** What was thrown: a refusal of the API, an API that did not answer, or a fault of the page. */
  readonly error: unknown
  /** Tries what failed again. */
  readonly onRetry: () => void
  readonly children?: ReactNode
}

/**
 * What failed, with the request id to report and a Retry button (ui.md,
 * section 8). Every error carries the request id of the API's answer, so that
 * a report can be matched to the logs of the service.
 */
export function ErrorPanel({ error, onRetry, children }: ErrorPanelProps) {
  const title =
    error instanceof ApiProblemError
      ? error.problem.title
      : error instanceof Error
        ? error.name
        : 'Something went wrong'
  const message = error instanceof Error ? error.message : String(error)
  const requestId = error instanceof ApiProblemError ? error.requestId : undefined
  return (
    <Alert color="red" title={title} icon={<IconAlertTriangle />}>
      <Stack gap="sm" align="flex-start">
        <Text>{message}</Text>
        {requestId !== undefined && (
          <Text size="sm" c="dimmed">
            Request id: <code>{requestId}</code>
          </Text>
        )}
        {children}
        <Button variant="outline" leftSection={<IconRefresh />} onClick={onRetry}>
          Retry
        </Button>
      </Stack>
    </Alert>
  )
}
