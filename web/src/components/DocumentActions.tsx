import { ActionIcon, Menu, Stack, Text } from '@mantine/core'
import { IconCopy, IconDotsVertical, IconDownload, IconLink, IconX } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import type { ApiClient } from '../api/client'
import { ApiProblemError } from '../api/problems'
import { signOutOf } from '../sign-in'
import { ErrorPanel } from './ErrorPanel'
import { withTimers } from './SignIn'

/** How long the browser keeps the local copy of a download, to take the file from it. */
export const DOWNLOAD_KEEP_MS = 60_000

/** Runs a function after a delay and returns what stops it before it runs: the timers of the browser, unless a test gives its own. */
export type Schedule = (run: () => void, ms: number) => () => void

/**
 * Sends a file of the API to the browser as a download, from a local copy: a
 * plain link cannot send the credentials (ui.md, section 7.7). The copy is
 * taken back a minute later, as the browser has taken the file by then.
 */
export async function downloadFile(
  api: Pick<ApiClient, 'file'>,
  path: string,
  name: string,
  schedule: Schedule = withTimers,
): Promise<void> {
  const blob = await (await api.file(path)).blob()
  const copy = URL.createObjectURL(blob)
  // A link of the page, clicked for the person: the browser takes the file from the local copy.
  const anchor = document.createElement('a')
  anchor.href = copy
  anchor.download = name
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  schedule(() => URL.revokeObjectURL(copy), DOWNLOAD_KEEP_MS)
}

/** Puts a text on the clipboard: whether the browser let the page do it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // A page not served over a secure connection has no clipboard, and a person may refuse.
    return false
  }
}

/** What came of an action of the menu, told under the band. */
type Outcome =
  | { readonly kind: 'copied'; readonly text: string }
  | { readonly kind: 'not-copied'; readonly text: string }
  | { readonly kind: 'not-read'; readonly error: unknown }
  | undefined

/** Takes the line of what came of an action away. */
function Dismiss({ onClick }: { readonly onClick: () => void }) {
  return (
    <ActionIcon variant="subtle" size="sm" aria-label="Dismiss" onClick={onClick}>
      <IconX size={14} stroke={1.8} aria-hidden="true" />
    </ActionIcon>
  )
}

/**
 * The actions of the Read screen that write nothing (ui.md, section 6.4): to
 * download the file, to copy the link of the page, under which the id of the
 * document is shown (ui.md, section 4), and to copy the path of the API. What
 * came of each is told under the band: a page cannot show a notification
 * until the screens that write bring their own.
 *
 * Edit, Approve, Delete and the rest of the menu come with the screens that write.
 */
export function DocumentActions({
  api,
  file,
  name,
  link,
  apiPath,
  schedule = withTimers,
}: {
  readonly api: Pick<ApiClient, 'file'>
  /** Where the API serves the file: `/v1/documents/{id}/content`. */
  readonly file: string
  /** The name the file is downloaded as. */
  readonly name: string
  /** The address of this page, as it is to be shared. */
  readonly link: string
  /** The path of the document at the API, as it is to be given to a client of it. */
  readonly apiPath: string
  readonly schedule?: Schedule
}) {
  const router = useRouter()
  const [outcome, setOutcome] = useState<Outcome>(undefined)
  const [reading, setReading] = useState(false)
  // What was asked for is dropped when the menu is gone: each ask has a number.
  const asking = useRef(0)
  useEffect(
    () => () => {
      asking.current += 1
    },
    [],
  )

  const copy = (text: string): void => {
    setOutcome(undefined)
    void copyText(text).then((ok) => {
      setOutcome(ok ? { kind: 'copied', text } : { kind: 'not-copied', text })
    })
  }
  const download = (): void => {
    const ask = ++asking.current
    setOutcome(undefined)
    setReading(true)
    downloadFile(api, file, name, schedule).then(
      () => {
        if (asking.current === ask) setReading(false)
      },
      (error: unknown) => {
        if (asking.current !== ask) return
        // The API no longer knows the credentials: the person signs in again, as for any page.
        if (error instanceof ApiProblemError && error.status === 401) signOutOf(router)
        setOutcome({ kind: 'not-read', error })
        setReading(false)
      },
    )
  }

  return (
    <div className="bp-document-actions">
      <Menu position="bottom-end">
        <Menu.Target>
          <ActionIcon variant="subtle" size="lg" aria-label="Actions for this document">
            <IconDotsVertical size={20} stroke={1.8} aria-hidden="true" />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item
            leftSection={<IconDownload size={16} stroke={1.8} aria-hidden="true" />}
            disabled={reading}
            onClick={download}
            className="bp-action-download"
          >
            {reading ? 'Reading the file…' : 'Download'}
          </Menu.Item>
          <Menu.Item
            leftSection={<IconLink size={16} stroke={1.8} aria-hidden="true" />}
            onClick={() => copy(link)}
            className="bp-action-copy-link"
          >
            <Stack gap={0}>
              <span>Copy link</span>{' '}
              <Text size="xs" c="dimmed" ff="monospace">
                {link}
              </Text>
            </Stack>
          </Menu.Item>
          <Menu.Item
            leftSection={<IconCopy size={16} stroke={1.8} aria-hidden="true" />}
            onClick={() => copy(apiPath)}
            className="bp-action-copy-api"
          >
            <Stack gap={0}>
              <span>Copy API path</span>{' '}
              <Text size="xs" c="dimmed" ff="monospace">
                {apiPath}
              </Text>
            </Stack>
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      {outcome?.kind === 'copied' && (
        <p className="bp-outcome" role="status">
          Copied to the clipboard: <code>{outcome.text}</code>
          <Dismiss onClick={() => setOutcome(undefined)} />
        </p>
      )}
      {outcome?.kind === 'not-copied' && (
        <div className="bp-outcome" role="status">
          <p>The browser did not let the page copy. Select the text and copy it:</p>
          <input
            readOnly
            value={outcome.text}
            aria-label="What was to be copied"
            ref={(field) => {
              // The text is selected, that one key copies it.
              field?.select()
            }}
          />
          <Dismiss onClick={() => setOutcome(undefined)} />
        </div>
      )}
      {outcome?.kind === 'not-read' && (
        <ErrorPanel error={outcome.error} onRetry={download}>
          <Text size="sm">The file of this document could not be read.</Text>
        </ErrorPanel>
      )}
    </div>
  )
}
