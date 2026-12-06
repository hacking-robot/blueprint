import { Text } from '@mantine/core'

/**
 * The longest wait the timer of a browser holds. Asked for more, Chrome 158
 * fires the timer at once (measured on 2026-12-05: 2,147,483,647 ms is held,
 * 2,147,483,648 ms fires after 0 ms, and larger asks wrap to another wait). A
 * page that promises to try again in a month would try again at once.
 */
export const LONGEST_WAIT_MS = 2_147_483_647

/** How long to wait before trying again, for the seconds the API asks: never more than a timer holds. */
export function waitOf(seconds: number): number {
  return Math.min(seconds * 1_000, LONGEST_WAIT_MS)
}

export interface TooManyRequestsProps {
  /** What there were too many of: the attempts to sign in, or the requests of a page. */
  readonly noun: 'attempts' | 'requests'
  /** The seconds the API asks to wait before the next one. */
  readonly seconds: number
  /** The id of the request in the logs of the service, when the answer of the API carried one. */
  readonly requestId?: string
}

/**
 * The API answered 429 (ui.md, section 8): a message with the seconds to
 * wait, with the request id to report. The page that shows it tries again by
 * itself when they are over.
 */
export function TooManyRequests({ noun, seconds, requestId }: TooManyRequestsProps) {
  return (
    <>
      <Text role="alert" size="sm">
        Too many {noun}. This page tries again in {seconds} {seconds === 1 ? 'second' : 'seconds'}.
      </Text>
      {requestId !== undefined && (
        <Text size="sm" c="dimmed">
          Request id: <code>{requestId}</code>
        </Text>
      )}
    </>
  )
}
