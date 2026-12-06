import { Alert, Button, Stack, Text } from '@mantine/core'
import { IconAlertTriangle, IconRefresh } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import {
  ApiProblemError,
  ApiProtocolError,
  ApiRedirectedError,
  ApiUnreachableError,
} from '../api/problems'

export interface ErrorPanelProps {
  /** What was thrown: a refusal of the API, an API that did not answer, or a fault of the page. */
  readonly error: unknown
  /** Tries what failed again. */
  readonly onRetry: () => void
  readonly children?: ReactNode
}

/**
 * What failed, for the title of the panel: what the API called its refusal,
 * and, in words of their own, an API that did not answer, one that sent the
 * call elsewhere, and an answer that is not what the document of the API says.
 * Until the first review of P3 the first and the last of those three were
 * titled with the name of the class of their error. A fault of the page keeps
 * the name of its error, which is what a report of it needs.
 */
function titleOf(error: unknown): string {
  if (error instanceof ApiProblemError) return error.problem.title
  if (error instanceof ApiUnreachableError) return 'The API could not be reached'
  if (error instanceof ApiRedirectedError) return 'The API sent the call elsewhere'
  if (error instanceof ApiProtocolError) return 'Blueprint could not read what the API answered'
  return error instanceof Error ? error.name : 'Something went wrong'
}

/**
 * What failed, with the request id to report and a Retry button (ui.md,
 * section 8). Every error carries the request id of the API's answer, so that
 * a report can be matched to the logs of the service.
 */
export function ErrorPanel({ error, onRetry, children }: ErrorPanelProps) {
  const title = titleOf(error)
  const message = error instanceof Error ? error.message : String(error)
  const requestId = error instanceof ApiProblemError ? error.requestId : undefined
  return (
    <Alert color="red" title={title} icon={<IconAlertTriangle />}>
      <Stack gap="sm" align="flex-start">
        {/* The message of a refusal is its detail, or its title when its document has none: under the same title,
            that read as one line twice. */}
        {message !== title && <Text>{message}</Text>}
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
