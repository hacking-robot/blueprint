import { defineConfig } from '@playwright/test'
import { ORIGIN } from './address'

export default defineConfig({
  testDir: '.',
  // The files of the tests end in `.browser.ts`, and not in `.spec.ts` as Playwright names them by default: `bun test`
  // runs every file named `*.spec.ts` or `*_spec.ts` too, and a test of Playwright fails under it. A contract test
  // holds the names (test/contract/browser-files.test.ts).
  testMatch: '**/*.browser.ts',
  // One server for the whole suite, with the stand-ins of its services: the tests take turns.
  workers: 1,
  use: {
    baseURL: ORIGIN,
    // The Chrome of the machine, hidden. Playwright's own Chromium is a download of its own, and the runner of GitHub
    // holds Chrome too. On a machine without it: `bunx playwright install chromium`, then PLAYWRIGHT_CHANNEL=chromium.
    channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
    // A locator that finds nothing is said in five seconds, and not at the end of the whole test (30 s).
    actionTimeout: 5_000,
    // What a failure leaves in `.output/`, for whoever reads it: the page as a tree (`error-context.md`), a screenshot
    // and a trace. The screenshot is taken after the failure: a page that moves by itself has moved by then.
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  outputDir: '.output/results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: '.output/report' }]],
  webServer: {
    // Builds the portal and serves it. Asked until it answers: the file the portal reads before it draws anything.
    command: 'bun serve.ts',
    url: `${ORIGIN}/config.json`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
