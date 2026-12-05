import { MantineProvider } from '@mantine/core'
import { RouterProvider } from '@tanstack/react-router'
import type { PortalRouter } from './router'
import { theme } from './theme'

/** The portal above its router: the theme of Mantine. */
export function App({ router }: { readonly router: PortalRouter }) {
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <RouterProvider router={router} />
    </MantineProvider>
  )
}
