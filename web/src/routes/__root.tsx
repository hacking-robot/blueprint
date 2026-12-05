import { Center, Stack } from '@mantine/core'
import {
  createRootRouteWithContext,
  Link,
  Outlet,
  redirect,
  useLoaderData,
  useMatchRoute,
  useRouter,
} from '@tanstack/react-router'
import { ApiProblemError } from '../api/problems'
import { ErrorPanel } from '../components/ErrorPanel'
import { Frame } from '../components/Frame'
import { Loading } from '../components/Loading'
import { NotFound } from '../components/NotFound'
import { clearCredentials, hasCredentials } from '../credentials'
import type { PortalContext } from '../router'
import { SIGN_IN, signInSearch } from '../sign-in'

export const Route = createRootRouteWithContext<PortalContext>()({
  beforeLoad: ({ location }) => {
    // Who is not signed in is sent to the sign-in page, which brings them back to what they asked for.
    if (hasCredentials() || location.pathname === SIGN_IN) return
    throw redirect({ to: SIGN_IN, search: signInSearch(location.href), replace: true })
  },
  // The root route stays matched from page to page, and a route that stays matched does not run
  // its loader again unless it asks to. It asks: the person may have signed in or out since.
  shouldReload: true,
  loader: async ({ context, location }) => {
    // Who the API takes the signed-in person for. Asked at each change of page: it is one small
    // call, it is what shows a person who has just signed in, and it is what shows the API no
    // longer knows the credentials. It runs behind the page that is shown meanwhile.
    if (!hasCredentials()) return undefined
    try {
      return await context.api.whoami()
    } catch (error) {
      if (!(error instanceof ApiProblemError) || error.status !== 401) throw error
      // The API no longer knows them: they are cleared, and the person signs in again.
      clearCredentials()
      if (location.pathname === SIGN_IN) return undefined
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
  return (
    <Center mih="100vh" p="md">
      <Stack gap="md" maw={640} w="100%">
        <ErrorPanel
          error={error}
          onRetry={() => {
            reset()
            void router.invalidate()
          }}
        />
        <Link to="/" className="bp-link">
          Back to the home page
        </Link>
      </Stack>
    </Center>
  )
}
