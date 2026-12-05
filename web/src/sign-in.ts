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
   * itself.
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
 * Whether an address is the sign-in page itself, as the router matches that
 * page: whatever the case of its path, with its letters percent-encoded, and
 * with slashes to spare. The sign-in page sends a person to every page of the
 * portal but itself.
 *
 * Compared as it was written, the router still matched each of those
 * spellings to the sign-in page, and the portal took it for another one: a
 * person who opened `/SIGNIN` was sent to the sign-in page with that address
 * as the one to come back to, and having signed in was shown the form again,
 * signed in.
 */
export function isTheSignInPage(href: string): boolean {
  const path = /^[^?#]*/.exec(href)?.[0] ?? ''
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
 * Where the sign-in page sends a person once signed in: the address asked for
 * before it opened, when it is a page of the portal other than the sign-in
 * page, and Home otherwise.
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
