import { Box, Center, Stack } from '@mantine/core'
import {
  createRootRouteWithContext,
  Link,
  Outlet,
  redirect,
  useLoaderData,
  useMatchRoute,
  useRouter,
} from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import type { Principal } from '../api/client'
import { ApiProblemError } from '../api/problems'
import { ErrorPanel } from '../components/ErrorPanel'
import { Frame } from '../components/Frame'
import { Loading } from '../components/Loading'
import { NotFound } from '../components/NotFound'
import { NotReady } from '../components/NotReady'
import { TooManyRequests, waitOf } from '../components/TooManyRequests'
import { clearCredentials, hasCredentials } from '../credentials'
import type { PortalContext } from '../router'
import { isTheSignInPage, SIGN_IN, signInSearch, signOutOf } from '../sign-in'

export const Route = createRootRouteWithContext<PortalContext>()({
  beforeLoad: ({ context, location }) => {
    // Who is not signed in is sent to the sign-in page, which brings them back to what they asked for. That page is
    // matched by the router however its address is spelled, and is told here as the router tells it.
    if (!hasCredentials() && !isTheSignInPage(location.pathname)) {
      throw redirect({ to: SIGN_IN, search: signInSearch(location.href), replace: true })
    }
    // Who is signed in is asked once for a change of page: the loader of the root route and the loader of a screen
    // (Home, which needs the name) share one answer.
    let asked: Promise<Principal> | undefined
    const me = (): Promise<Principal> => (asked ??= context.api.whoami())
    return { ...context, me }
  },
  // The root route stays matched from page to page, and a route that stays matched does not run
  // its loader again unless it asks to. It asks: the person may have signed in or out since.
  shouldReload: true,
  loader: async ({ context, location, preload }) => {
    // Who the API takes the signed-in person for. Asked at each change of page: it is one small
    // call, it is what shows a person who has just signed in, and it is what shows the API no
    // longer knows the credentials. It runs behind the page that is shown meanwhile.
    // Not when a link is loaded because the pointer came over it: the frame asked then as well,
    // once for every link the pointer crossed. The change of page asks.
    if (!hasCredentials() || preload) return undefined
    try {
      return await context.me()
    } catch (error) {
      if (!(error instanceof ApiProblemError) || error.status !== 401) throw error
      // The API no longer knows them: they are cleared, and the person signs in again.
      clearCredentials()
      if (isTheSignInPage(location.pathname)) return undefined
      throw redirect({ to: SIGN_IN, search: signInSearch(location.href), replace: true })
    }
  },
  component: RootLayout,
  pendingComponent: Loading,
  errorComponent: RootError,
  notFoundComponent: NotFound,
})

/** The frame around every page but the sign-in page, which stands alone. */
function RootLayout() {
  const onSignIn = useMatchRoute()({ to: SIGN_IN })
  const { api } = Route.useRouteContext()
  const principal = useLoaderData({ from: '__root__' })
  if (onSignIn) return <Outlet />
  // Signed in, and the API not answered yet: the page is not left blank.
  if (principal === undefined) return <Loading />
  return (
    <Frame principal={principal} api={api}>
      <Outlet />
    </Frame>
  )
}

/**
 * A call of a screen the API refused with 401 (ui.md, section 8): the API no
 * longer knows the credentials. They are cleared, and the person signs in
 * again and comes back to what they asked for, as when `GET /v1/whoami` says
 * so. Until P4 a screen showed it as a refusal of its own, titled
 * `Unauthorized`, and kept the credentials.
 */
function SignedOut() {
  const router = useRouter()
  useEffect(() => signOutOf(router), [router])
  return <Loading what="the sign-in page" />
}

/**
 * What a page could not be given: what failed, the request id, and a Retry
 * button (ui.md, section 8). A 401 of a person signed in is not a page's
 * error: they are signed out of what the API no longer knows.
 */
function RootError(props: { readonly error: unknown; readonly reset: () => void }) {
  if (props.error instanceof ApiProblemError && props.error.status === 401 && hasCredentials())
    return <SignedOut />
  return <PageError {...props} />
}

function PageError({ error, reset }: { error: unknown; reset: () => void }) {
  const router = useRouter()
  const retry = () => {
    reset()
    void router.invalidate()
  }
  // The retry as it is now: the page is drawn again while a wait goes on.
  const latest = useRef(retry)
  latest.current = retry
  // Too many requests: the API says how long to wait, and the page tries again by itself when the time is
  // over (ui.md, section 8). Once for each answer that says so: the wait begins again with its error. Never
  // asked of the timer for longer than it holds (waitOf). On a 429 alone: until the fourth review any refusal
  // that carried Retry-After had the page ask again, a 503 or a 500 among them, for as long as the tab stayed
  // open, on a panel that offers Retry as if nothing went on by itself.
  useEffect(() => {
    if (
      !(error instanceof ApiProblemError) ||
      error.status !== 429 ||
      error.retryAfter === undefined
    )
      return
    const timer = setTimeout(() => void latest.current(), waitOf(error.retryAfter))
    return () => clearTimeout(timer)
  }, [error])
  // The service is not ready: a plain page that says so (ui.md, section 8). No link to Home, which is not ready either.
  if (error instanceof ApiProblemError && error.status === 503) {
    return (
      <Center mih="100vh" p="md">
        <Box w="100%" maw={480}>
          <NotReady onRetry={retry} requestId={error.requestId} />
        </Box>
      </Center>
    )
  }
  // Too many requests: the seconds to wait and the request id, and no Retry to press.
  if (error instanceof ApiProblemError && error.status === 429 && error.retryAfter !== undefined) {
    return (
      <Center mih="100vh" p="md">
        <Box w="100%" maw={480}>
          <TooManyRequests noun="requests" seconds={error.retryAfter} requestId={error.requestId} />
        </Box>
      </Center>
    )
  }
  return (
    <Center mih="100vh" p="md">
      <Stack gap="md" maw={640} w="100%">
        <ErrorPanel error={error} onRetry={retry} />
        {/* A pass of the pointer over the link is not to load Home. */}
        <Link to="/" className="bp-link" preload={false}>
          Back to the home page
        </Link>
      </Stack>
    </Center>
  )
}
