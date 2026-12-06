import { expect, type Page, test } from '@playwright/test'
import { ORIGIN } from './address'
import { type Answer, apiFor, atHome, authorizationOf, configurationWith, signIn } from './helpers'

/**
 * Starting the portal, as a browser does it (ui.md, section 8: configuration
 * missing). The files of the portal are there, and `config.json` is not read
 * as the server gives it: a test answers the file itself.
 */

const ADDRESS = `${ORIGIN}/config.json`

/** Answers `config.json` as the test says, where the server gives `{"apiBaseUrl":""}`. */
const configurationAnsweredWith = (page: Page, answer: Answer) =>
  page.route('**/config.json', (route) => route.fulfill(answer))

const asJson = (body: string): Answer => ({
  status: 200,
  headers: { 'Content-Type': 'application/json' },
  body,
})

test('says it cannot start when the configuration is missing, with the address it looked at', async ({
  page,
}) => {
  await page.route('**/config.json', (route) => route.fulfill({ status: 404, body: '' }))
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Blueprint cannot start' })).toBeVisible()
  await expect(
    page.getByText('It found no configuration file where its files are served from.'),
  ).toBeVisible()
  await expect(page.getByText(ADDRESS)).toBeVisible()
  await expect(page.getByText('the file answered 404')).toBeVisible()
  await expect(page.getByRole('form', { name: 'Sign in' })).toHaveCount(0)
})

test('says it cannot start when the configuration cannot be asked for', async ({ page }) => {
  await page.route('**/config.json', (route) => route.abort('connectionrefused'))
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Blueprint cannot start' })).toBeVisible()
  await expect(page.getByText('It could not ask for its configuration file.')).toBeVisible()
  await expect(page.getByText(ADDRESS)).toBeVisible()
})

test('says it cannot start when the configuration answers another error, naming what it answered', async ({
  page,
}) => {
  await page.route('**/config.json', (route) =>
    route.fulfill({ status: 500, headers: { 'Content-Type': 'text/plain' }, body: 'oops' }),
  )
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Blueprint cannot start' })).toBeVisible()
  await expect(page.getByText('It could not ask for its configuration file.')).toBeVisible()
  await expect(page.getByText(ADDRESS)).toBeVisible()
  await expect(page.getByText('the file answered 500 Internal Server Error')).toBeVisible()
})

test('says it cannot start when the configuration is not JSON', async ({ page }) => {
  await configurationAnsweredWith(page, asJson('not json'))
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Blueprint cannot start' })).toBeVisible()
  await expect(page.getByText('Its configuration file is not one it can read.')).toBeVisible()
  await expect(page.getByText('the file is not JSON')).toBeVisible()
})

// What the file is missing, or what it has that cannot be read (measured in Chrome 158 on 2026-12-05: the first
// two are said the same way).
for (const [held, said] of [
  ['{"api":"x"}', 'the file has no "apiBaseUrl"'],
  ['{"apiBaseUrl":5}', 'the file has no "apiBaseUrl"'],
  ['{"apiBaseUrl":"not a url"}', '"apiBaseUrl" is not an address the browser can read'],
] as const) {
  test(`says it cannot start when the configuration cannot be read: ${held}`, async ({ page }) => {
    await configurationAnsweredWith(page, asJson(held))
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Blueprint cannot start' })).toBeVisible()
    await expect(page.getByText('Its configuration file is not one it can read.')).toBeVisible()
    await expect(page.getByText(ADDRESS)).toBeVisible()
    await expect(page.getByText(said)).toBeVisible()
  })
}

test("reads the configuration at the page's own origin with no credentials, and calls the API at the origin its address names", async ({
  page,
}) => {
  // The address of the API with a path and a trailing slash: a call is joined to it as a URL does, from its root,
  // so the path is left out (web/src/config.ts; measured in Chrome 158 on 2026-12-05).
  const api = await apiFor(page)
  await configurationAnsweredWith(page, configurationWith(`${ORIGIN}/backend/`))
  const configuration = page.waitForRequest((request) => request.url().endsWith('/config.json'))
  const asked: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/whoami')) asked.push(request.url())
  })
  await signIn(page)
  // Asked for beside the files, with nothing sent that a person typed.
  expect((await configuration).url()).toBe(ADDRESS)
  expect((await configuration).headers().authorization).toBeUndefined()
  await atHome(page)
  // The attempt, then Home asking who is signed in: both at the origin of the API, without its path, and both
  // with the credentials of the person.
  expect(asked).toEqual([`${ORIGIN}/v1/whoami`, `${ORIGIN}/v1/whoami`])
  expect(api.calls.map((call) => call.authorization)).toEqual([
    authorizationOf(),
    authorizationOf(),
  ])
})

test('shows the entry page until the portal is drawn', async ({ page }) => {
  await page.route('**/config.json', async (route) => {
    await new Promise((done) => setTimeout(done, 1_000))
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: '{"apiBaseUrl":""}',
    })
  })
  // As soon as the page's document is there, before anything is asked for.
  await page.goto('/', { waitUntil: 'commit' })
  // What the entry page holds in its root shows first.
  await expect(page.getByText('Loading…')).toBeVisible()
  // Then the application is drawn in its place.
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  await expect(page.getByText('Loading…')).toHaveCount(0)
})

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false })

  test('says that it needs JavaScript, in the entry page itself', async ({ page }) => {
    await page.goto('/')
    // What the entry page holds shows, and nothing of the application.
    await expect(page.getByText('Loading…')).toBeVisible()
    await expect(page.getByRole('form', { name: 'Sign in' })).toHaveCount(0)
    // The browser without JavaScript draws the noscript element. Playwright does not read its text: measured in
    // Chrome 158 on 2026-12-05, `getByText` finds nothing and `toHaveText` reads an empty string, where
    // `locator('noscript')` is visible and a screenshot shows the sentence. The page is asked for it.
    await expect(page.locator('noscript')).toBeVisible()
    expect(await page.evaluate(() => document.querySelector('noscript')?.textContent)).toBe(
      'Blueprint needs JavaScript to run.',
    )
  })
})
