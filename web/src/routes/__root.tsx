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
import { ApiProblemError } from '../api/problems'
import { ErrorPanel } from '../components/ErrorPanel'
import { Frame } from '../components/Frame'
import { Loading } from '../components/Loading'
import { NotFound } from '../components/NotFound'
import { NotReady } from '../components/NotReady'
import { TooManyRequests, waitOf } from '../components/TooManyRequests'
import { clearCredentials, hasCredentials } from '../credentials'
import type { PortalContext } from '../router'
import { isTheSignInPage, SIGN_IN, signInSearch } from '../sign-in'

export const Route = createRootRouteWithContext<PortalContext>()({
  beforeLoad: ({ location }) => {
    // Who is not signed in is sent to the sign-in page, which brings them back to what they asked for. That page is
    // matched by the router however its address is spelled, and is told here as the router tells it.
    if (hasCredentials() || isTheSignInPage(location.pathname)) return
    throw redirect({ to: SIGN_IN, search: signInSearch(location.href), replace: true })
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
      return await context.api.whoami()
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
  const principal = useLoaderData({ from: '__root__' })
  if (onSignIn) return <Outlet />
  // Signed in, and the API not answered yet: the page is not left blank.
  if (principal === undefined) return <Loading />
  return (
    <Frame principal={principal}>
      <Outlet />
    </Frame>
  )
}

/** What a page could not be given: what failed, the request id, and a Retry button (ui.md, section 8). */
function RootError({ error, reset }: { error: unknown; reset: () => void }) {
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
        <Link to="/" className="bp-link">
          Back to the home page
        </Link>
      </Stack>
    </Center>
  )
}
