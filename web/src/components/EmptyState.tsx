import { Text } from '@mantine/core'
import type { ReactNode } from 'react'

/**
 * The empty state of a screen (ui.md, section 8): a short sentence, the one
 * action that fixes it, and what a person may need to know besides.
 */
export function EmptyState({
  sentence,
  action,
  note,
}: {
  readonly sentence: string
  readonly action?: ReactNode
  readonly note?: ReactNode
}) {
  return (
    <div className="bp-empty" role="status">
      <Text>{sentence}</Text>
      {note !== undefined && (
        <Text size="sm" c="dimmed">
          {note}
        </Text>
      )}
      {action}
    </div>
  )
}
