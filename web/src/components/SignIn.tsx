import {
  Alert,
  Anchor,
  Button,
  Center,
  Group,
  Paper,
  PasswordInput,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core'
import { IconBook2, IconRefresh } from '@tabler/icons-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import type { ApiClient, Principal } from '../api/client'
import { ApiProblemError, ApiRedirectedError, ApiUnreachableError } from '../api/problems'
import { basicCredentials, keepCredentials } from '../credentials'
import { SIGNING_IN } from '../links'
import { ErrorPanel } from './ErrorPanel'
import { Logo } from './Logo'
import { NotReady } from './NotReady'
import { TooManyRequests, waitOf } from './TooManyRequests'

/** After this many attempts the API did not recognise, the page also says who to ask (ui.md, section 8). */
export const WHO_TO_ASK_AFTER = 3
export const WHO_TO_ASK = 'Ask the person who administers Blueprint for an account.'

/** What became of an attempt to sign in, for the page to say (ui.md, section 8). */
export type SignInFailure =
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'colon' }
  | { readonly kind: 'not-recognised' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'redirected' }
  | { readonly kind: 'not-ready'; readonly requestId: string | undefined }
  | {
      readonly kind: 'rate-limited'
      readonly seconds: number
      readonly requestId: string | undefined
    }
  | { readonly kind: 'refused'; readonly error: Error }

/** Reads what an attempt ran into. What is left is a refusal the API explains, shown with its request id. */
export function failureOf(error: unknown): SignInFailure {
  if (error instanceof ApiUnreachableError) return { kind: 'unreachable' }
  if (error instanceof ApiRedirectedError) return { kind: 'redirected' }
  if (error instanceof ApiProblemError) {
    if (error.status === 401) return { kind: 'not-recognised' }
    if (error.status === 503) return { kind: 'not-ready', requestId: error.requestId }
    if (error.status === 429 && error.retryAfter !== undefined) {
      return { kind: 'rate-limited', seconds: error.retryAfter, requestId: error.requestId }
    }
  }
  return { kind: 'refused', error: error instanceof Error ? error : new Error(String(error)) }
}

export interface SignInProps {
  readonly api: ApiClient
  /**
   * The origin the calls go to, for the message when the API does not answer
   * (ui.md, section 8) and when it sends the call elsewhere.
   */
  readonly apiOrigin: string
  /** The API knows the credentials, and they are kept: the page goes on to what was asked for. */
  readonly onSignedIn: (principal: Principal) => void
  /**
   * Runs something after a while, and returns what stops it. The timers of the
   * browser by default; a test runs the attempt when it chooses.
   */
  readonly schedule?: (run: () => void, ms: number) => () => void
}

/** Runs something after `ms` with the timers of the browser, and returns what stops it before it runs. */
export const withTimers = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms)
  return () => clearTimeout(timer)
}

/**
 * The sign-in page (ui.md, section 7.7). A person enters the name and the
 * password of an account. The portal checks them against the API
 * (`GET /v1/whoami`) and, when the API knows them, keeps the credentials for
 * the lifetime of the tab and sends them with every call from then on.
 */
export function SignIn({ api, apiOrigin, onSignedIn, schedule = withTimers }: SignInProps) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<SignInFailure | undefined>()
  const [notRecognised, setNotRecognised] = useState(0)

  const attempt = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault()
    if (busy) return
    const trimmed = name.trim()
    if (trimmed === '' || password === '') {
      setFailure({ kind: 'incomplete' })
      return
    }
    if (trimmed.includes(':')) {
      setFailure({ kind: 'colon' })
      return
    }
    setBusy(true)
    try {
      const authorization = basicCredentials(trimmed, password)
      const principal = await api.whoami({ authorization })
      keepCredentials({ authorization })
      onSignedIn(principal)
    } catch (error) {
      const outcome = failureOf(error)
      setFailure(outcome)
      if (outcome.kind === 'not-recognised') setNotRecognised((count) => count + 1)
    } finally {
      setBusy(false)
    }
  }
  /** The attempt as it is now: a retry that waits calls it, with what was typed since. */
  const latest = useRef(attempt)
  latest.current = attempt

  // Too many attempts: the API says how long to wait, and the page tries again by itself then. Never asked of
  // the timer for longer than it holds (waitOf).
  useEffect(() => {
    if (failure?.kind !== 'rate-limited') return
    return schedule(() => void latest.current(), waitOf(failure.seconds))
  }, [failure, schedule])

  const said = (() => {
    switch (failure?.kind) {
      case undefined:
        return undefined
      case 'incomplete':
        return (
          <Text role="alert" c="red" size="sm">
            Enter your name and your password.
          </Text>
        )
      case 'colon':
        return (
          <Text role="alert" c="red" size="sm">
            A name has no colon.
          </Text>
        )
      case 'not-recognised':
        return (
          <Alert color="red" title="Not signed in">
            <Stack gap="xs">
              <Text>The name or the password is not recognised.</Text>
              {notRecognised >= WHO_TO_ASK_AFTER && <Text size="sm">{WHO_TO_ASK}</Text>}
            </Stack>
          </Alert>
        )
      case 'unreachable':
        return (
          <Alert color="orange" title="The API could not be reached">
            <Stack gap="xs" align="flex-start">
              <Text>
                Blueprint could not reach its API at <code>{apiOrigin}</code>. It may not be
                running, or it may not allow the portal at this address to call it.
              </Text>
              <Button
                variant="outline"
                leftSection={<IconRefresh />}
                onClick={() => void latest.current()}
              >
                Retry
              </Button>
            </Stack>
          </Alert>
        )
      case 'redirected':
        return (
          <Alert color="orange" title="The API sent the call elsewhere">
            <Stack gap="xs" align="flex-start">
              <Text>
                Blueprint asked its API at <code>{apiOrigin}</code>, and was sent to another
                address. It does not follow a redirection: it sends the password to the address of
                the API alone. That address is set in <code>config.json</code>.
              </Text>
              <Button
                variant="outline"
                leftSection={<IconRefresh />}
                onClick={() => void latest.current()}
              >
                Retry
              </Button>
            </Stack>
          </Alert>
        )
      case 'not-ready':
        return <NotReady onRetry={() => void latest.current()} requestId={failure.requestId} />
      case 'rate-limited':
        return (
          <TooManyRequests
            noun="attempts"
            seconds={failure.seconds}
            requestId={failure.requestId}
          />
        )
      case 'refused':
        return <ErrorPanel error={failure.error} onRetry={() => void latest.current()} />
    }
  })()

  return (
    <Center mih="100vh" p="md">
      <Paper shadow="sm" radius="md" p="xl" withBorder w={{ base: '100%', sm: 400 }}>
        <Stack gap="lg">
          <Group gap="xs">
            <Logo size={32} />
            <Title order={2}>Sign in to Blueprint</Title>
          </Group>
          <form aria-label="Sign in" noValidate onSubmit={(event) => void attempt(event)}>
            <Stack gap="md">
              <TextInput
                label="Name"
                name="username"
                autoComplete="username"
                placeholder="alice"
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                disabled={busy}
                autoFocus
              />
              <PasswordInput
                label="Password"
                name="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.currentTarget.value)}
                disabled={busy}
              />
              <Button type="submit" loading={busy}>
                Sign in
              </Button>
            </Stack>
          </form>
          {said}
          <Anchor
            href={SIGNING_IN}
            target="_blank"
            rel="noopener noreferrer"
            size="sm"
            className="bp-link"
          >
            <Group gap={6} wrap="nowrap">
              <IconBook2 size={14} stroke={1.8} />
              How signing in works
            </Group>
          </Anchor>
        </Stack>
      </Paper>
    </Center>
  )
}
