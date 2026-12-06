import { expect, type Page, test } from '@playwright/test'
import { recordViolations, signIn, violationsOf } from './helpers'

/**
 * The content security policy of the portal as a browser enforces it (ui.md,
 * 7.7 and 13.4; architecture.md, section 10). The credentials of a person are
 * only as safe as the pages of the portal, and this is what keeps the pages to
 * what the build holds.
 *
 * The page obeys two policies at once where the API serves the portal: the one
 * the API gives as a header, and the one the page carries in a meta tag for a
 * host that adds none. A refusal is raised once by each (measured in Chrome
 * 158 on 2026-12-05). test/contract/portal-build.test.ts holds the two alike
 * as text; these tests hold that the browser enforces them.
 */

const ELSEWHERE = 'https://elsewhere.example'

/** Nothing leaves the machine whatever the browser decides: the calls for another host are refused here. */
async function refuseAnotherHost(page: Page) {
  await page.route(`${ELSEWHERE}/**`, (route) => route.abort())
}

/** The policies of the page as the browser has them: the directive and what it refused, each once. */
async function refusalsOf(page: Page) {
  const violations = await violationsOf(page)
  return [...new Set(violations.map(([directive, blocked]) => `${directive} ${blocked}`))].sort()
}

test('lets no script written in the page run, under each policy of the page', async ({ page }) => {
  await recordViolations(page)
  const response = await page.goto('/signin')
  expect(response).not.toBeNull()
  // The policy the API gives as a header where it serves the portal, and the one the page carries itself for a
  // host that adds none (ui.md, 13.4): both are obeyed.
  const ofTheHeader = response?.headers()['content-security-policy'] ?? ''
  const ofThePage = await page.evaluate(() =>
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
  )
  await page.evaluate(() => {
    const script = document.createElement('script')
    script.textContent = 'document.title = "changed by a script written in the page"'
    document.head.append(script)
  })
  await page.waitForTimeout(200)
  expect(await page.title()).toBe('Blueprint')
  const violations = await violationsOf(page)
  // Refused by the directive for a script element, as written in the page.
  expect(violations.map(([directive, blocked]) => [directive, blocked])).toEqual([
    ['script-src-elem', 'inline'],
    ['script-src-elem', 'inline'],
  ])
  // Once by each policy.
  expect([...new Set(violations.map(([, , policy]) => policy))].sort()).toEqual(
    [ofTheHeader, ofThePage ?? ''].sort(),
  )
})

test('lets nothing load from another host: no script, image, frame, base or stylesheet', async ({
  page,
}) => {
  await refuseAnotherHost(page)
  await recordViolations(page)
  await page.goto('/signin')
  await page.evaluate(() => {
    const script = document.createElement('script')
    script.src = 'https://elsewhere.example/a.js'
    const image = document.createElement('img')
    image.src = 'https://elsewhere.example/a.png'
    const frame = document.createElement('iframe')
    frame.src = 'https://elsewhere.example/'
    const base = document.createElement('base')
    base.href = 'https://elsewhere.example/'
    const stylesheet = document.createElement('link')
    stylesheet.rel = 'stylesheet'
    stylesheet.href = 'https://elsewhere.example/a.css'
    document.head.append(script, base, stylesheet)
    document.body.append(image, frame)
  })
  await page.waitForTimeout(300)
  // The page is as it was, and each was refused by the directive that governs it.
  expect(await refusalsOf(page)).toEqual([
    'base-uri https://elsewhere.example/',
    'frame-src https://elsewhere.example',
    'img-src https://elsewhere.example/a.png',
    'script-src-elem https://elsewhere.example/a.js',
    'style-src-elem https://elsewhere.example/a.css',
  ])
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
})

test('does not call a backend on another origin over plain http, and says so in words', async ({
  page,
}) => {
  // Over plain http a backend on another origin is refused by both policies, and the page names the backend it was
  // given (ui.md, section 8: the backend address the portal was given, and a Retry button).
  const elsewhere = 'http://127.0.0.1:1'
  await recordViolations(page)
  await page.route('**/config.json', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiBaseUrl: elsewhere }),
    }),
  )
  await signIn(page)
  await expect(page.getByText('The API could not be reached')).toBeVisible()
  await expect(page.getByText(elsewhere)).toBeVisible()
  // The refusal of the policy reaches the page a moment after the call has failed.
  await expect.poll(() => refusalsOf(page)).toEqual([`connect-src ${elsewhere}/v1/whoami`])
})
