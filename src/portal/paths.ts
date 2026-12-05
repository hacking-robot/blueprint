/**
 * The paths that stay routes of the API when the portal is switched on
 * (FR-P3): a request to one of these, or to a path under one of them, is
 * answered by the API and never by the entry page of the portal. A reverse
 * proxy or a CloudFront distribution routes the same five to the API in the
 * third deployment of D-17, and the dev server of the portal forwards them.
 */
export const API_PATHS = ['/v1', '/docs', '/mcp', '/healthz', '/readyz'] as const

/**
 * The file the portal reads the address of its backend from (D-17). The API
 * makes it from `PORTAL_API_BASE_URL` when it is asked for; it is never read
 * from the directory, so that a build cannot carry an address.
 */
export const PORTAL_CONFIG_PATH = '/config.json'

/** Whether a path is one of the API's: one of `API_PATHS`, or under one of them. */
export function isApiPath(path: string): boolean {
  return API_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}
