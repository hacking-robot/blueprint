import { createRouter, type RouterHistory } from '@tanstack/react-router'
import type { ApiClient } from './api/client'
import type { PortalConfig } from './config'
import { routeTree } from './routeTree.gen'

/** What every route has: the client of the API, and where the API is. */
export interface PortalContext {
  readonly api: ApiClient
  readonly config: PortalConfig
}

export interface PortalRouterOptions {
  readonly context: PortalContext
  /** The history of the browser by default. A test gives one in memory. */
  readonly history?: RouterHistory
}

/** The router of the portal, over the tree written from the files of src/routes. */
export function createPortalRouter(options: PortalRouterOptions) {
  return createRouter({
    routeTree,
    context: options.context,
    ...(options.history === undefined ? {} : { history: options.history }),
    scrollRestoration: true,
    // A link is loaded when the pointer comes over it, so the page after it is there when it is followed.
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
  })
}

export type PortalRouter = ReturnType<typeof createPortalRouter>

declare module '@tanstack/react-router' {
  interface Register {
    router: PortalRouter
  }
}
