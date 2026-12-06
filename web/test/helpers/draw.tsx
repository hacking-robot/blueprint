/**
 * Draws a part of the portal as a screen holds it (ui.md, section 13.1):
 * inside a router of its own, in the theme of Mantine, with the sign-in page
 * beside it, where a part sends a person the API no longer knows. A link, a
 * navigation and a call of the router work there as they do on a page.
 *
 * The DOM is to be registered before the draw (`registerDom`): the testing
 * library is read when the draw is asked for, as it looks for a document as
 * it is read. What was drawn before is taken off: a draw stands alone on the
 * page.
 */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
  RouterProvider,
} from '@tanstack/react-router'
import type { ComponentType, ReactNode } from 'react'

/** The provider of Mantine and its theme, read when the first draw is asked for; nothing before. */
let provider:
  | {
      readonly Provider: ComponentType<{ readonly theme: unknown; readonly children?: ReactNode }>
      readonly theme: unknown
    }
  | undefined

/**
 * The part drawn, in the theme of the portal, with the page a part sends a
 * person to under it, where it is not.
 */
function Part({ node }: { readonly node: ReactNode }) {
  if (provider === undefined) return <>{node}</>
  const { Provider, theme } = provider
  return (
    <Provider theme={theme}>
      {node}
      <Outlet />
    </Provider>
  )
}

/** The router of a draw: what draws the part, the sign-in page, and the history it is at. */
function routerOver(node: ReactNode, history: RouterHistory) {
  const root = createRootRoute({ component: () => <Part node={node} /> })
  const signIn = createRoute({
    getParentRoute: () => root,
    path: '/signin',
    component: () => <p>The sign-in page</p>,
  })
  return createRouter({ routeTree: root.addChildren([signIn]), history })
}

export type Router = ReturnType<typeof routerOver>

export interface Drawn {
  readonly router: Router
  readonly container: HTMLElement
  /** The address the router stands at, as its history writes it. */
  readonly at: () => string
  /** Takes the part off the page. */
  readonly takeDown: () => void
}

/** Draws `node` at an address, in the theme of the portal. */
export async function drawIn(node: ReactNode, at = '/'): Promise<Drawn> {
  const { cleanup, render } = await import('@testing-library/react')
  // Each draw stands alone on the page: what a query by name finds is its own.
  cleanup()
  if (provider === undefined) {
    const { MantineProvider } = await import('@mantine/core')
    const { theme } = await import('../../src/theme')
    provider = {
      Provider: MantineProvider as ComponentType<{
        readonly theme: unknown
        readonly children?: ReactNode
      }>,
      theme,
    }
  }
  const history = createMemoryHistory({ initialEntries: [at] })
  const router = routerOver(node, history)
  // The router is loaded before it is drawn, as a test then finds the part drawn on its return.
  await router.load()
  const view = render(<RouterProvider router={router} />)
  return {
    router,
    container: view.container,
    at: () => history.location.href,
    takeDown: view.unmount,
  }
}
