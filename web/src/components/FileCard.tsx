import { Button, Card, Group, Text } from '@mantine/core'
import { IconFile } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient } from '../api/client'
import { ApiProblemError } from '../api/problems'
import { bytesOf } from '../documents'
import { signOutOf } from '../sign-in'
import { ErrorPanel } from './ErrorPanel'

/** What became of reading the file of a document that is not Markdown: being read, a local copy of it, or why it could not be read. */
type Held = 'reading' | { readonly url: string } | { readonly failed: unknown }

/**
 * A document that is not Markdown (ui.md, section 6.4): a card with the name
 * of the file, its type and its size, and a Download button. The file is read
 * with the credentials as the page is drawn, and shown from a local copy
 * (ui.md, section 7.7): a plain link cannot send the header. A PDF is opened
 * in the viewer of the browser from that copy; any other type is downloaded.
 */
export function FileCard({
  api,
  file,
  name,
  mediaType,
  size,
}: {
  readonly api: Pick<ApiClient, 'file'>
  /** Where the API serves the file: `/v1/documents/{id}/content`. */
  readonly file: string
  readonly name: string
  readonly mediaType: string
  readonly size: number
}) {
  const router = useRouter()
  const [held, setHeld] = useState<Held>('reading')
  // What was asked for is dropped when the card is gone, or asked for again: each ask has a number.
  const asking = useRef(0)
  // The address of the local copy, which is taken back when the card reads again or is gone.
  const copy = useRef<string | undefined>(undefined)
  const takeBack = useCallback((): void => {
    if (copy.current !== undefined) {
      URL.revokeObjectURL(copy.current)
      copy.current = undefined
    }
  }, [])
  useEffect(
    () => () => {
      asking.current += 1
      takeBack()
    },
    [takeBack],
  )
  const read = useCallback((): void => {
    const ask = ++asking.current
    takeBack()
    setHeld('reading')
    api
      .file(file)
      .then((response) => response.blob())
      .then(
        (blob) => {
          if (asking.current !== ask) return
          copy.current = URL.createObjectURL(blob)
          setHeld({ url: copy.current })
        },
        (failed: unknown) => {
          if (asking.current !== ask) return
          // The API no longer knows the credentials: the person signs in again, as for any page.
          if (failed instanceof ApiProblemError && failed.status === 401) signOutOf(router)
          setHeld({ failed })
        },
      )
  }, [api, file, router, takeBack])
  // The file is read as the card is drawn, and again for another file.
  useEffect(() => {
    read()
  }, [read])
  const pdf = mediaType === 'application/pdf'

  return (
    <Card withBorder padding="md" radius="md" className="bp-file-card" data-media-type={mediaType}>
      <Group gap={6} wrap="nowrap">
        <IconFile size={18} stroke={1.8} aria-hidden="true" />
        <Text ff="monospace" className="bp-file-name">
          {name}
        </Text>
      </Group>
      <Text size="sm" c="dimmed">
        {mediaType} · {bytesOf(size)}
      </Text>
      {held === 'reading' ? (
        <Text size="sm" role="status">
          Reading the file…
        </Text>
      ) : 'failed' in held ? (
        <ErrorPanel error={held.failed} onRetry={read}>
          <Text size="sm">The file of this document could not be read.</Text>
        </ErrorPanel>
      ) : (
        <Group gap="xs">
          {pdf && (
            <Button
              component="a"
              href={held.url}
              target="_blank"
              rel="noopener noreferrer"
              className="bp-file-open"
            >
              Open
            </Button>
          )}
          <Button
            variant={pdf ? 'outline' : 'filled'}
            component="a"
            href={held.url}
            download={name}
            className="bp-file-download"
          >
            Download
          </Button>
        </Group>
      )}
    </Card>
  )
}
