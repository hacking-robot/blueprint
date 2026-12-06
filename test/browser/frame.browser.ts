import { expect, type Page, type Route, test } from '@playwright/test'
import { ORIGIN } from './address'
import {
  ACCOUNT,
  apiFor,
  atHome,
  bare,
  entryPage,
  gapsBetween,
  keptOf,
  principalOf,
  recordWhatEachFrameShows,
  refusal,
  signedIn,
  signIn,
  whatEachFrameShowed,
} from './helpers'

/**
 * The frame around every page and Home, as a browser draws them (ui.md,
 * sections 5, 6.1 and 8). Some stand for a defect of a review of P3, as the
 * ten in portal.browser.ts do; which fail on the tree of which review is in
 * tasks.md (P3).
 */

const MANUAL = 'https://github.com/hacking-robot/blueprint/blob/main/docs/manual/index.md'
const SIGNED_IN_AS = `You are signed in as ${ACCOUNT.name}.`

const retry = (page: Page) => page.getByRole('button', { name: 'Retry' })
const linkToHome = (page: Page) => page.getByRole('link', { name: 'Back to the home page' })

test('sends a person who is not signed in to the sign-in page, asking the API nothing', async ({
  page,
}) => {
  const asked: string[] = []
  page.on('request', (request) => {
    if (request.url().startsWith(`${ORIGIN}/v1/`)) asked.push(request.url())
  })
  await page.goto('/')
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  // With the address asked for, to come back to it.
  expect(page.url()).toBe(`${ORIGIN}/signin?redirect=%2F`)
  expect(asked).toEqual([])
  // The application is drawn where the entry page had its placeholder.
  await expect(page.getByText('Loading…')).toHaveCount(0)
})

test('says on the home page who is signed in', async ({ page }) => {
  await signedIn(page)
  await expect(page.getByRole('heading', { level: 1, name: 'Blueprint' })).toBeVisible()
  await expect(page.getByText(SIGNED_IN_AS)).toBeVisible()
  await expect(page).toHaveTitle('Blueprint')
})

test('takes a service client for a principal too', async ({ page }) => {
  const api = await apiFor(page)
  api.answerWith(principalOf('ci-bot', 'service'))
  await signIn(page)
  await expect(page.getByText('You are signed in as ci-bot.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Account of ci-bot' })).toBeVisible()
})

test('links to the user manual from the frame, in a tab of its own', async ({ page }) => {
  await signedIn(page)
  const manual = page.getByRole('link', { name: 'User manual' })
  await expect(manual).toHaveAttribute('href', MANUAL)
  await expect(manual).toHaveAttribute('target', '_blank')
})

test('has the product name for a link to Home', async ({ page }) => {
  await signedIn(page)
  const brand = page.locator('a.bp-brand')
  await expect(brand).toHaveAttribute('href', '/')
  await page.goto('/nothing-here')
  await expect(
    page.getByRole('heading', { name: 'There is no page at this address' }),
  ).toBeVisible()
  await brand.click()
  await atHome(page)
  expect(page.url()).toBe(`${ORIGIN}/`)
})

test('shows a refusal of the API in the frame, with its request id, a Retry and a link to Home', async ({
  page,
}) => {
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(refusal(500, 'Internal Server Error', 'req_500', { detail: 'It broke.' }))
  await page.reload()
  await expect(page.getByText('Internal Server Error')).toBeVisible()
  await expect(page.getByText('It broke.')).toBeVisible()
  await expect(page.getByText('req_500')).toBeVisible()
  await expect(linkToHome(page)).toBeVisible()
  api.answerWith(principalOf())
  await retry(page).click()
  await atHome(page)
})

test('says a refusal once when the API said no more than its title', async ({ page }) => {
  // With no detail, the title is all the API said: it is not said again as the body.
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(refusal(500, 'Internal Server Error', 'req_500'))
  await page.reload()
  await expect(page.getByText('Internal Server Error')).toHaveCount(1)
  await expect(page.getByText('req_500')).toBeVisible()
})

test('names a refusal that carries no document by its status, with no request id', async ({
  page,
}) => {
  // As a server between the portal and the API answers: a status, and nothing else. No refusal is invented, and
  // the page is not left without a way on.
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(bare(500))
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('Internal Server Error')
  await expect(page.getByRole('alert')).not.toContainText('Request id')
  await expect(page.getByText('Request id:')).toHaveCount(0)
  await expect(page.getByText('The API could not be reached')).toHaveCount(0)
  api.answerWith(principalOf())
  await retry(page).click()
  await atHome(page)
})

test('names an API that did not answer, in words, and tries again', async ({ page }) => {
  const api = await apiFor(page)
  await signedIn(page)
  // The last route registered is the first asked: this one lets no call complete.
  const silence = (route: Route) => route.abort('connectionrefused')
  await page.route('**/v1/whoami', silence)
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('The API could not be reached')
  // The address the portal was given, so that a report names it (ui.md, section 8); in words, not with the
  // name of the class of the error; with no request id, since no API answered; and with no frame drawn around it.
  await expect(page.getByText(`The API did not answer at ${ORIGIN}:`)).toBeVisible()
  await expect(page.getByText('Request id:')).toHaveCount(0)
  await expect(page.getByText('ApiUnreachableError')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Account of alice' })).toHaveCount(0)
  await expect(linkToHome(page)).toBeVisible()
  // The attempt, then Home; the load that failed did not reach the stand-in.
  expect(api.calls).toHaveLength(2)
  await page.unroute('**/v1/whoami', silence)
  await retry(page).click()
  await atHome(page)
  expect(api.calls).toHaveLength(3)
})

test('names an answer that is not what the document says, in words', async ({ page }) => {
  // A host that answers every path with its entry page, as a static host does when config.json names it for the
  // API: the API is reached, and it is not there. Not "could not be reached", which would send whoever reads
  // the report to look for an API that is not running.
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(entryPage())
  await page.reload()
  await expect(page.getByText('Blueprint could not read what the API answered')).toBeVisible()
  await expect(page.getByText('The API could not be reached')).toHaveCount(0)
  await expect(page.getByText('did not answer')).toHaveCount(0)
  await expect(retry(page)).toBeVisible()
})

test('does not call a redirection a refusal when the API sends the call elsewhere', async ({
  page,
}) => {
  // The client follows no redirection, and the browser gives it an opaque answer (portal.browser.ts measures
  // that answer). With no request id: none was read.
  await signedIn(page)
  await page.route('**/v1/whoami', (route) =>
    route.fulfill({
      status: 302,
      headers: { Location: 'https://example.com/elsewhere' },
      body: '',
    }),
  )
  await page.reload()
  await expect(page.getByText('The API sent the call elsewhere')).toBeVisible()
  await expect(page.getByText(ORIGIN)).toBeVisible()
  await expect(page.getByText('Request id:')).toHaveCount(0)
  await expect(page.getByText('The API refused the request')).toHaveCount(0)
  await page.unroute('**/v1/whoami')
  await retry(page).click()
  await atHome(page)
})

test('shows a 503 as a plain page that says the service is not ready, and the same with no document', async ({
  page,
}) => {
  // ui.md, section 8: a plain maintenance page. What the API called it is not said again, and the frame is not
  // drawn around it: no way on to a page that is not ready either.
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(refusal(503, 'Request timeout', 'req_503'))
  await page.reload()
  await expect(page.getByText('Blueprint is not ready')).toBeVisible()
  await expect(
    page.getByText('Blueprint is starting, or it is being maintained. Try again in a moment.'),
  ).toBeVisible()
  // The request id of the answer: a report is matched to the logs by it.
  await expect(page.getByText('req_503')).toBeVisible()
  await expect(page.getByText('Request timeout')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Account of alice' })).toHaveCount(0)
  await expect(linkToHome(page)).toHaveCount(0)
  // With no document, as a server between the portal and the API answers: the page, and no refusal invented.
  api.answerWith(bare(503))
  await page.reload()
  await expect(page.getByText('Blueprint is not ready')).toBeVisible()
  await expect(page.getByText('The API refused the request')).toHaveCount(0)
  await expect(page.getByText('Request id:')).toHaveCount(0)
})

test('waits again for each 429 the API answers, and asks no sooner', async ({ page }) => {
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(refusal(429, 'Too Many Requests', 'req_429', { retryAfter: '1' }))
  await page.reload()
  await expect(
    page.getByText('Too many requests. This page tries again in 1 second.'),
  ).toBeVisible()
  // Two more refusals, each waited for in its turn (measured in Chrome 158 on 2026-12-05: 1,011 ms, 1,510 ms
  // and 1,508 ms between the calls).
  await expect.poll(() => api.calls.length, { timeout: 15_000 }).toBe(5)
  const waits = gapsBetween(api.calls.slice(2))
  expect(waits).toHaveLength(2)
  for (const wait of waits) expect(wait).toBeGreaterThanOrEqual(900)
  api.answerWith(principalOf())
  await atHome(page, { timeout: 10_000 })
  expect(api.calls).toHaveLength(6)
})

test('shows a 429 with no seconds to wait as a refusal with a Retry', async ({ page }) => {
  // The automatic retry is asked for by the seconds to wait (ui.md, section 8). With none, the refusal is shown.
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(refusal(429, 'Too Many Requests', 'req_429'))
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('Too Many Requests')
  await expect(page.getByText('req_429')).toBeVisible()
  await expect(retry(page)).toBeVisible()
  await expect(page.getByText('tries again')).toHaveCount(0)
  api.answerWith(principalOf())
  await retry(page).click()
  await atHome(page)
})

test('tries again by itself on a 429 alone: a 500 with Retry-After waits for Retry', async ({
  page,
}) => {
  // ui.md, section 8 asks for the automatic retry in the row of the 429 alone. portal.browser.ts holds the
  // 503; until the fourth review of P3 any refusal that carried Retry-After armed the wait.
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(
    refusal(500, 'Internal Server Error', 'req_500', { detail: 'It broke.', retryAfter: '1' }),
  )
  await page.reload()
  await expect(page.getByText('It broke.')).toBeVisible()
  const before = api.calls.length
  // Long enough for two retries that are not to come.
  await page.waitForTimeout(3_000)
  expect(api.calls).toHaveLength(before)
  await expect(retry(page)).toBeVisible()
})

test('says a page is loading while the API has not answered', async ({ page }) => {
  const api = await apiFor(page)
  await signedIn(page)
  // Longer than the router waits before it says that a page is loading (measured: one second).
  api.slowDown(2_500)
  await page.reload()
  await expect(page.getByRole('status')).toHaveText('Loading the page…')
  await atHome(page, { timeout: 10_000 })
  await expect(page.getByRole('status')).toHaveCount(0)
})

// A defect this suite found on 2026-12-05, and left for the product owner to decide: the router says that a page
// is loading one second after the wait began (its default), and until then the page is empty. Measured in Chrome
// 158 on a load of a page with `GET /v1/whoami` held back 2.5 seconds: the entry page's own text at 24 ms, nothing
// from 38 ms to 1,037 ms, then "Loading the page…". ui.md, section 8: "Never a blank page".
// Measured too, on a copy of the tree: `pendingMs: 0` and `pendingMinMs: 0` on the root route leave no frame
// blank on a load, and change nothing on a change of page; `pendingMs: 0` alone holds "Loading the page…" for
// the router's default half second on every load. Made a test again once the route is changed.
test.fixme('leaves no page blank while the API has not answered', async ({ page }) => {
  const api = await apiFor(page)
  await signedIn(page)
  await recordWhatEachFrameShows(page)
  api.slowDown(2_500)
  await page.reload()
  await atHome(page, { timeout: 10_000 })
  const blank = (await whatEachFrameShowed(page)).filter(([, shown]) => shown === '')
  expect(blank).toEqual([])
})

test('clears credentials the API no longer knows, and asks to sign in again', async ({ page }) => {
  const api = await apiFor(page)
  await signedIn(page)
  api.answerWith(refusal(401, 'Unauthorized', 'req_401'))
  await page.reload()
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  expect(await keptOf(page)).toBeNull()
  expect(page.url()).toBe(`${ORIGIN}/signin?redirect=%2F`)
})

test('shows a page that does not exist, with a link to Home', async ({ page }) => {
  await signedIn(page)
  await page.goto('/nothing-here')
  await expect(
    page.getByRole('heading', { name: 'There is no page at this address' }),
  ).toBeVisible()
  await expect(
    page.getByText('The address may be mistyped, or the page is not built yet.'),
  ).toBeVisible()
  await linkToHome(page).click()
  await atHome(page)
})

test('opens the account menu from its button, and gives the focus back to it when the menu is closed', async ({
  page,
}) => {
  await signedIn(page)
  const account = page.getByRole('button', { name: 'Account of alice' })
  await account.click()
  await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(account).toBeFocused()
})

test('after signing out, no page asks the API until the person signs in again', async ({
  page,
}) => {
  const api = await apiFor(page)
  await signedIn(page)
  await page.getByRole('button', { name: 'Account of alice' }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  const before = api.calls.length
  await page.goto('/nothing-here')
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  expect(api.calls).toHaveLength(before)
})

test('asks who is signed in at each change of page', async ({ page }) => {
  const api = await apiFor(page)
  await signedIn(page)
  // The attempt, then the root route once the person is on Home.
  expect(api.calls).toHaveLength(2)
  await page.goto('/nothing-here')
  await expect(
    page.getByRole('heading', { name: 'There is no page at this address' }),
  ).toBeVisible()
  expect(api.calls).toHaveLength(3)
  // A link of the portal: the page changes in the tab, and the root route asks again.
  await linkToHome(page).click()
  await atHome(page)
  expect(api.calls).toHaveLength(4)
})

test('follows the scheme of the system, light and dark', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/signin')
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'light')
})

test.describe('on the screen of a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } })

  test('draws the sign-in page and Home without scrolling sideways', async ({ page }) => {
    await page.goto('/signin')
    await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
    expect(await sideways(page)).toBeLessThanOrEqual(0)
    await signIn(page)
    await atHome(page)
    expect(await sideways(page)).toBeLessThanOrEqual(0)
  })
})

/** How far the page is wider than the window, in pixels. */
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
