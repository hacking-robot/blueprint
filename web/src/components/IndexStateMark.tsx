import { Alert, Text } from '@mantine/core'
import { IconAlertCircle, IconCheck, IconClock, IconLoader } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { type ComponentType, useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient, Document } from '../api/client'
import { ApiProblemError } from '../api/problems'
import { signOutOf } from '../sign-in'
import { ErrorPanel } from './ErrorPanel'
import { withTimers } from './SignIn'

/** How often a document is read again while it waits for the indexer or is being indexed (ui.md, section 7.4). */
export const INDEX_POLL_MS = 5_000

/** What the mark shows of a document, and what it reads again. */
export type IndexState = Pick<Document, 'id' | 'revision' | 'index_status' | 'indexed_revision'>

/** How each state of the index reads, and what its details say (ui.md, sections 4, 7.4 and 8). */
const LOOK: Readonly<
  Record<
    Document['index_status'],
    { readonly Icon: ComponentType<{ size: number; stroke: number }>; readonly word: string }
  >
> = {
  pending: { Icon: IconClock, word: 'queued' },
  indexing: { Icon: IconLoader, word: 'indexing' },
  indexed: { Icon: IconCheck, word: 'indexed' },
  failed: { Icon: IconAlertCircle, word: 'failed' },
}

/** What the mark says of a document when the pointer rests on it, as a screen reader is told. */
export function detailsOf(state: IndexState): string {
  switch (state.index_status) {
    case 'pending':
      return 'Queued for indexing: the document is not found by search until a worker has indexed it.'
    case 'indexing':
      return 'Being indexed: the document is not found by search until the worker is done.'
    case 'indexed':
      return state.indexed_revision === null
        ? 'Indexed.'
        : `Indexed: revision ${state.indexed_revision}.`
    case 'failed':
      return 'Indexing failed: the document is not found by search. It can still be read.'
  }
}

/**
 * The mark of the index state, next to the revision (ui.md, sections 7.4 and
 * 8): queued, indexing, indexed or failed, with its details for the pointer
 * and for a screen reader. While the document waits or is being indexed, and
 * while the page listens (`onRead`), the document is read again every few
 * seconds and what was read is given to the page. The mark on a row of a
 * listing listens for nothing, and reads nothing again.
 *
 * A change of what the mark says is told to a screen reader: it is a live
 * region (ui.md, section 10).
 */
export function IndexStateMark({
  api,
  document,
  onRead,
  schedule = withTimers,
}: {
  readonly api: Pick<ApiClient, 'document'>
  readonly document: IndexState
  readonly onRead?: (next: IndexState) => void
  /** Runs a function after a delay and returns what stops it: a test gives its own. */
  readonly schedule?: (run: () => void, ms: number) => () => void
}) {
  const router = useRouter()
  const watching = document.index_status === 'pending' || document.index_status === 'indexing'
  useEffect(() => {
    if (!watching || onRead === undefined) return
    let stopped = false
    let stop: (() => void) | undefined
    const read = async (): Promise<void> => {
      let wait = INDEX_POLL_MS
      try {
        const next = await api.document(document.id)
        if (stopped) return
        onRead(next)
        // It no longer waits: the page has what it asked for.
        if (next.index_status !== 'pending' && next.index_status !== 'indexing') return
      } catch (error) {
        // The API asks to wait longer (ui.md, section 8): it is asked again then.
        if (error instanceof ApiProblemError && error.retryAfter !== undefined) {
          wait = Math.max(wait, error.retryAfter * 1000)
        }
        // It no longer knows the credentials: the person signs in again, as for any page.
        if (error instanceof ApiProblemError && error.status === 401) {
          signOutOf(router)
          return
        }
      }
      if (!stopped) stop = schedule(() => void read(), wait)
    }
    stop = schedule(() => void read(), INDEX_POLL_MS)
    return () => {
      stopped = true
      stop?.()
    }
  }, [api, document.id, watching, onRead, schedule, router])
  const { Icon, word } = LOOK[document.index_status]
  const details = detailsOf(document)
  return (
    <span
      className={`bp-index is-${document.index_status}`}
      data-index-status={document.index_status}
      title={details}
    >
      <Icon size={14} stroke={1.8} aria-hidden="true" />
      {/* The state is named for a screen reader when it changes, with its details; the pointer reads them as a tooltip. */}
      <span role="status">
        <span className="bp-visually-hidden">Index: </span>
        {word}
        <span className="bp-visually-hidden">. {details}</span>
      </span>
    </span>
  )
}

/** What was read of the indexing that failed: the error of its last attempt, or why that could not be read. */
type Failure = { readonly error: string | null } | { readonly notRead: unknown } | undefined

/**
 * Why an indexing failed (ui.md, section 7.4): the error of the last attempt
 * of the job, which the API gives with the jobs that are dead for a document.
 * It is read when the mark says failed, and again when Retry is pressed. Any
 * human account may read the jobs; putting one back on the queue is a write,
 * and its button comes with the screens that write.
 */
export function IndexFailure({
  api,
  document,
}: {
  readonly api: Pick<ApiClient, 'jobs'>
  readonly document: Pick<Document, 'id' | 'revision'>
}) {
  const router = useRouter()
  const [failure, setFailure] = useState<Failure>(undefined)
  // What was asked for is dropped when the panel is gone, or asked for again: each ask has a number.
  const asking = useRef(0)
  useEffect(
    () => () => {
      asking.current += 1
    },
    [],
  )
  const read = useCallback((): void => {
    const ask = ++asking.current
    setFailure(undefined)
    api.jobs({ status: 'dead', document_id: document.id, limit: 5 }).then(
      (list) => {
        if (asking.current !== ask) return
        // The jobs come as the newest first; the one of the revision shown is preferred.
        const job = list.jobs.find((dead) => dead.revision === document.revision) ?? list.jobs[0]
        setFailure({ error: job?.last_error ?? null })
      },
      (notRead: unknown) => {
        if (asking.current !== ask) return
        // It no longer knows the credentials: the person signs in again, as for any page.
        if (notRead instanceof ApiProblemError && notRead.status === 401) signOutOf(router)
        setFailure({ notRead })
      },
    )
  }, [api, document.id, document.revision, router])
  // The error is read as the panel is drawn, and again when Retry is pressed.
  useEffect(() => {
    read()
  }, [read])

  if (failure === undefined) {
    return (
      <Text size="sm" role="status" className="bp-index-failed">
        Reading why the indexing failed…
      </Text>
    )
  }
  if ('notRead' in failure) {
    // What failed, with the request id to report and a Retry (ui.md, section 8).
    return (
      <div className="bp-index-failed">
        <ErrorPanel error={failure.notRead} onRetry={read}>
          <Text size="sm">
            Why the indexing failed could not be read. The document can be read.
          </Text>
        </ErrorPanel>
      </div>
    )
  }
  return (
    <Alert
      color="red"
      icon={<IconAlertCircle />}
      title="Indexing failed"
      className="bp-index-failed"
    >
      <Text size="sm">
        The document can be read.{' '}
        {failure.error === null
          ? 'The API gives no error for it.'
          : 'The last attempt of its indexing said:'}
      </Text>
      {failure.error !== null && (
        <Text size="sm" ff="monospace" className="bp-index-error">
          {failure.error}
        </Text>
      )}
      <Text size="sm" c="dimmed">
        The button to try the indexing again comes with the screens that write.
      </Text>
    </Alert>
  )
}
