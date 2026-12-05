import { createFileRoute, useRouter } from '@tanstack/react-router'
import { SignIn } from '../components/SignIn'
import { isInside } from '../sign-in'

export const Route = createFileRoute('/signin')({
  // The address asked for before this page opened, or Home. One that is not a page of this portal is Home.
  validateSearch: (search: Record<string, unknown>): { redirect: string } => ({
    redirect:
      typeof search.redirect === 'string' && isInside(search.redirect) ? search.redirect : '/',
  }),
  component: SignInPage,
})

/** The sign-in page (ui.md, section 7.7), standing alone, without the frame. */
function SignInPage() {
  const { api, config } = Route.useRouteContext()
  const { redirect } = Route.useSearch()
  const router = useRouter()
  return (
    <SignIn
      api={api}
      apiOrigin={config.apiOrigin}
      // Signed in: on to what was asked for, by an address of the portal and of no other host.
      onSignedIn={() => void router.navigate({ href: redirect, replace: true })}
    />
  )
}
