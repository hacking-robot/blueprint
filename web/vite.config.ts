import { fileURLToPath } from 'node:url'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The portal of Blueprint, built with Vite on Bun (architecture.md, D-17).
 *
 * The build writes `dist/`: the entry page and, under `assets/`, every other
 * file with a hash in its name. Those names are what the API reads to cache a
 * file for a year (src/portal/files.ts), and a test holds the build to them.
 * The entry page and `config.json`, which is never a file of the build, are
 * asked for again on every load.
 *
 * The dev server is started by scripts/portal-dev.ts at the root of the
 * repository, as the Compose service `web` runs it: it adds to this
 * configuration what sends the paths of the API to the API, and gives every
 * page the security headers and the content security policy of the API.
 */
export default defineConfig({
  plugins: [
    // The route tree is written from the files of src/routes. With the automatic code
    // splitting, the component of a route is loaded when the route is opened.
    tanstackRouter({
      routesDirectory: './src/routes',
      generatedRouteTree: './src/routeTree.gen.ts',
      autoCodeSplitting: true,
      // Where the generator writes a route tree before it moves it into place. It reads a relative
      // one against the directory the process runs in, and not the root of Vite: the dev server of
      // the local stack runs from the root of the repository, as a user that may write nothing
      // there, and wrote no route tree at all (measured in the container, 2026-12-05). Named from
      // this file, the directory is the portal's own wherever the process runs from.
      tmpDir: fileURLToPath(new URL('.tanstack/tmp', import.meta.url)),
    }),
    react(),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        // As Vite names them by default, written out because the API reads these names.
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: {
    // Every address of its container, as the service listens on every address of its own. Compose
    // publishes the port on the host's alone.
    host: true,
    port: 5173,
    strictPort: true,
    // What the dev server may be asked to send: the sources of the portal and of the shared
    // schemas, and nothing else of the repository.
    fs: { strict: true, allow: ['.', '../packages/schemas'] },
  },
})
