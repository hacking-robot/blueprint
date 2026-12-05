/**
 * The `fetch` the portal calls. It is the one of the browser, which every
 * function that asks for a file or calls the API takes, so that a test gives
 * its own. Written out here because the type of the global, under Bun, asks
 * for more than a function.
 */
export type PortalFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>
