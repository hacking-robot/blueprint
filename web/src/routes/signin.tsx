import { createFileRoute, useRouter } from '@tanstack/react-router'
import { SignIn } from '../components/SignIn'
import { leadsToTheSignInPage, redirectOf, type SignInSearch } from '../sign-in'

export const Route = createFileRoute('/signin')({
  // The address asked for before this page opened, or Home. Home for one that is not a page of this portal, and for
  // this page itself as its address is written: nobody is sent back to the sign-in page from it.
  validateSearch: (search: Record<string, unknown>): SignInSearch => ({
    redirect: redirectOf(search.redirect),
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
      // Signed in: on to what was asked for, by an address of the portal and of no other host. Not to this page:
      // the router is asked where the address leads, for it resolves an address before it matches a page.
      onSignedIn={() =>
        void router.navigate({
          href: leadsToTheSignInPage(router, redirect) ? '/' : redirect,
          replace: true,
        })
      }
    />
  )
}
