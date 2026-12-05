/**
 * The content security policy of the pages of the portal (ui.md, 7.7). The
 * credentials of the person signed in are kept in the tab, so the pages are
 * held to their own code: a script of another origin is not loaded, an inline
 * script is not run and `eval` is refused, since none of them is needed for
 * the API to be called.
 *
 * The pages carry the policy as a header on every answer of the API that
 * serves them, and the entry page carries it too (`web/index.html`), as a host
 * that adds no header (ui.md, 13.4) serves the same files. Where both are
 * given, the page obeys both, and so the one that allows less.
 */

/** What the policy allows that is not the same for every page. */
export interface ContentSecurityPolicyOptions {
  /**
   * The origin the portal calls the API on (`PORTAL_API_BASE_URL`). Left out
   * when the portal calls the origin that serves it, which `'self'` is.
   */
  readonly apiOrigin?: string
  /**
   * What lets the one inline script of the dev server of the bundler run. A
   * built page has no inline script, so it carries no nonce.
   */
  readonly nonce?: string
}

/**
 * The policy, with its directives in the order of the alphabet.
 *
 * - `connect-src`: the portal itself, and the API where it is. Nothing else is
 *   called.
 * - `script-src`: the files of the build. Vite writes no inline script into a
 *   built page, and an inline event handler is not run either.
 * - `style-src`: `'unsafe-inline'` as well, which Mantine needs: it writes the
 *   styles of its components into the page as it draws them, and a page served
 *   as a static file has no nonce to give them. Styles cannot run a script.
 * - `img-src`: `data:` and `blob:`, for what a page shows from the API's answer
 *   (ui.md, 7.7).
 * - `form-action` and `base-uri`: the portal itself. `object-src`: nothing.
 * - `frame-ancestors`: the portal itself, as `X-Frame-Options` says of every
 *   answer. A meta tag cannot carry it, and the entry page leaves it out.
 */
export function contentSecurityPolicy(options: ContentSecurityPolicyOptions = {}): string {
  return [
    "base-uri 'self'",
    `connect-src 'self'${options.apiOrigin === undefined ? '' : ` ${options.apiOrigin}`}`,
    "default-src 'self'",
    "font-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "img-src 'self' data: blob:",
    "object-src 'none'",
    `script-src 'self'${options.nonce === undefined ? '' : ` 'nonce-${options.nonce}'`}`,
    "style-src 'self' 'unsafe-inline'",
  ].join('; ')
}

/** A nonce for a page: new for each answer, and long enough that none is guessed (128 bits). */
export function nonceOfPage(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Buffer.from(bytes).toString('base64')
}
