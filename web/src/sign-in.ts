import type { NavigateOptions } from '@tanstack/react-router'
import { clearCredentials } from './credentials'
import type { PortalRouter } from './router'

/**
 * The sign-in page of the portal (ui.md, section 7.7) and where it sends a
 * person once signed in.
 */

/** The path of the sign-in page. */
export const SIGN_IN = '/signin'

/** What a search of the sign-in page holds: the page to come back to. */
export interface SignInSearch {
  /**
   * The address asked for before the sign-in page opened. Home when it was
   * none, when it is not a page of the portal, and when it is the sign-in page
   * itself as its address is written. An address that leads to that page only
   * once the router has resolved it is Home too when the person is sent on.
   */
  readonly redirect: string
}

/**
 * Whether an address is a page of this portal: it starts with a slash, and
 * not with two, which a browser reads as the address of another host. A person
 * is sent back only to such an address, so that the page cannot be used to
 * send them elsewhere.
 */
export function isInside(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//') && !href.startsWith('/\\')
}

/**
 * Whether a pathname is the sign-in page, for one as the router hands it over
 * (`location.pathname`) or as one is written: whatever the case of its path,
 * with its letters percent-encoded, and with slashes to spare. The router
 * matches that page under each of those spellings, and the portal took each
 * for another page: a person who opened `/SIGNIN` was sent to the sign-in page
 * with that address as the one to come back to, and having signed in was shown
 * the form again, signed in.
 *
 * It does not say where an address leads once the router has resolved it,
 * which is asked of the router (`leadsToTheSignInPage`).
 */
export function isTheSignInPage(pathname: string): boolean {
  const path = /^[^?#]*/.exec(pathname)?.[0] ?? ''
  let decoded = path
  try {
    decoded = decodeURI(path)
  } catch {
    // Not an encoding: read as it is written.
  }
  return (
    decoded
      .replace(/^\/{2,}/, '/')
      .replace(/\/+$/, '')
      .toLowerCase() === SIGN_IN
  )
}

/**
 * Whether an address leads to the sign-in page once the router has resolved
 * it, as it resolves it when a person is sent there. Before it matches a
 * page, the router takes `.` and `..` out of an address, reads a backslash as
 * a slash, and keeps no tab around a path and no space at the end of one: so
 * `/./signin`, `/d/../signin`, `/%2E/signin`, `/signin\` and `/signin ` all
 * lead to the sign-in page, and each reads as another page as it is written.
 * The first review kept each of them as the page to come back to, and a person
 * was shown the form again through each. The router is asked here, and the
 * answer is the matching it would do.
 */
export function leadsToTheSignInPage(router: PortalRouter, address: string): boolean {
  // A navigation by `href`, as `navigate` takes one. `buildLocation` reads it for `navigate`, but its type names `to`
  // alone.
  const going: NavigateOptions = { href: address }
  // The pathname that navigation would have, and the route matched there.
  const { pathname } = router.buildLocation(going)
  return router.getMatchedRoutes(pathname)[2]?.id === SIGN_IN
}

/**
 * The address asked for before the sign-in page opened, when it is a page of
 * the portal, and Home otherwise. Home too when the address is the sign-in
 * page as it is written: nobody is sent back to that page from it. An address
 * that leads there only once the router has resolved it is told apart when the
 * person is sent on (`leadsToTheSignInPage`).
 */
export function redirectOf(address: unknown): string {
  return typeof address === 'string' && isInside(address) && !isTheSignInPage(address)
    ? address
    : '/'
}

/** The search the sign-in page is opened with, to come back to `href` afterwards. */
export function signInSearch(href: string): SignInSearch {
  return { redirect: redirectOf(href) }
}

/**
 * The API answered 401 to the page of a person signed in (ui.md, section 8):
 * it no longer knows the credentials. They are cleared, and the person signs
 * in again and comes back to the page shown.
 */
export function signOutOf(router: Pick<PortalRouter, 'navigate' | 'state'>): void {
  clearCredentials()
  void router.navigate({
    to: SIGN_IN,
    search: signInSearch(router.state.location.href),
    replace: true,
  })
}
