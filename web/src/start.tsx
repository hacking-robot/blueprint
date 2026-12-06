import { type ReactElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { App } from './App'
import { createApiClient } from './api/client'
import { ConfigurationMissing } from './components/ConfigurationMissing'
import { type ConfigRead, type ReadConfigOptions, readPortalConfig } from './config'
import { readCredentials } from './credentials'
import { articleServices } from './markdown/services'
import { createPortalRouter, type PortalRouter } from './router'

export type PrepareOptions = ReadConfigOptions

/** The portal ready to be drawn: the application, or the page that says why it cannot start. */
export type Prepared =
  | { readonly kind: 'app'; readonly router: PortalRouter }
  | { readonly kind: 'not-configured'; readonly read: Extract<ConfigRead, { ok: false }> }

/**
 * Prepares the portal: reads its configuration and, when it has one, makes
 * the client of the API and the router. Drawing is left to `start` and to the
 * tests, which each draw what this returns in their own way.
 */
export async function preparePortal(options: PrepareOptions = {}): Promise<Prepared> {
  const read = await readPortalConfig(options)
  if (!read.ok) return { kind: 'not-configured', read }
  const api = createApiClient({
    apiOrigin: read.config.apiOrigin,
    authorization: () => readCredentials()?.authorization,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  return {
    kind: 'app',
    router: createPortalRouter({
      context: { api, config: read.config, articles: articleServices() },
    }),
  }
}

/** What is drawn for what was prepared. */
export function elementOf(prepared: Prepared): ReactElement {
  return prepared.kind === 'app' ? (
    <StrictMode>
      <App router={prepared.router} />
    </StrictMode>
  ) : (
    <ConfigurationMissing read={prepared.read} />
  )
}

/**
 * Starts the portal in `root`: draws the application, or the page that says
 * the configuration is missing. A page is never left blank. Returns what was
 * started: a test ends it when it is done, since the root is this one's.
 */
export function start(root: HTMLElement, prepared: Prepared): Root {
  const started = createRoot(root)
  started.render(elementOf(prepared))
  return started
}
