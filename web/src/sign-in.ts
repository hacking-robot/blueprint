/**
 * The sign-in page of the portal (ui.md, section 7.7) and where it sends a
 * person once signed in.
 */

/** The path of the sign-in page. */
export const SIGN_IN = '/signin'

/** What a search of the sign-in page holds: the page to come back to. */
export interface SignInSearch {
  /** The address asked for before the sign-in page opened. Home when it was none, or not a page of the portal. */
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

/** The search the sign-in page is opened with, to come back to `href` afterwards. */
export function signInSearch(href: string): SignInSearch {
  return { redirect: isInside(href) ? href : '/' }
}
