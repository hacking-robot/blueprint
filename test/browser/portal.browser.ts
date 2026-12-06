import { expect, test } from '@playwright/test'
import { apiFor, atHome, principalOf, refusal, signIn } from './helpers'

/**
 * The portal as a browser draws it: the build of production, served by the
 * application with the portal on. What the DOM of `web/test` cannot show is
 * held here (ui.md, sections 7.7, 8 and 12): what the browser gives a page for a
 * redirection, what its timer does with a long wait, and what each answer of the
 * API looks like in the frame. Seven of the tests stand for a defect of a review
 * of P3, and each was shown to fail on the tree its review was made on.
 *
 * The application is the real one, on the stand-ins of the contract tests: a
 * sign-in that is not intercepted goes to `GET /v1/whoami` of the repository.
 * A test chooses what the API answers by intercepting that one call (`apiFor`,
 * in helpers.ts, with the rest a test of the browser shares).
 */

test('a person signs in through the real route of the API, with Basic credentials', async ({
  page,
}) => {
  const consoleErrors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  const asked = page.waitForRequest((request) => request.url().endsWith('/v1/whoami'))
  await signIn(page)
  const authorization = (await asked).headers().authorization
  expect(authorization).toBe(`Basic ${btoa('alice:alice-password')}`)
  await atHome(page)
  // The credentials are kept for the tab (ui.md, 7.7).
  expect(await page.evaluate(() => sessionStorage.getItem('blueprint.credentials'))).toBe(
    JSON.stringify({ authorization }),
  )
  // A sign-in that succeeds writes nothing to the console as an error.
  expect(consoleErrors).toEqual([])
})

test('a password the API does not know is said, and after three times who to ask', async ({
  page,
}) => {
  await page.goto('/signin')
  const ask = 'Ask the person who administers Blueprint for an account.'
  for (const time of [1, 2, 3]) {
    await page.getByLabel('Name', { exact: true }).fill('alice')
    await page.getByLabel('Password', { exact: true }).fill('not-the-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByText('The name or the password is not recognised.')).toBeVisible()
    // The button takes the next attempt once this one is over.
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
    if (time < 3) await expect(page.getByText(ask)).toHaveCount(0)
  }
  await expect(page.getByText(ask)).toBeVisible()
  await expect(page).toHaveURL(/\/signin/)
  // Nothing is kept of an attempt the API did not recognise (ui.md, 7.7).
  expect(await page.evaluate(() => sessionStorage.getItem('blueprint.credentials'))).toBeNull()
})

test('a person who opens /SIGNIN signs in and is not sent back to the form', async ({ page }) => {
  // The router matches that page however its address is spelled; until the first review of P3 the person was
  // shown the form again, signed in.
  await signIn(page, '/SIGNIN')
  await atHome(page)
  expect(new URL(page.url()).pathname).toBe('/')
})

test('signing out clears the credentials and opens the sign-in page', async ({ page }) => {
  await signIn(page)
  await atHome(page)
  await page.getByRole('button', { name: 'Account of alice' }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('blueprint.credentials'))).toBeNull()
  expect(new URL(page.url()).pathname).toBe('/signin')
})

test('the frame shows a 503 as not ready, with its request id and a Retry that asks again', async ({
  page,
}) => {
  // ui.md, section 8: a plain page that says the service is not ready. Until the first review of P3, the frame
  // showed the red panel of an error.
  const api = await apiFor(page)
  await signIn(page)
  await atHome(page)
  api.answerWith(refusal(503, 'Service Unavailable', 'req_503'))
  // A load of a page with the credentials kept: the root route asks who is signed in.
  await page.reload()
  await expect(page.getByText('Blueprint is not ready')).toBeVisible()
  await expect(page.getByText('req_503')).toBeVisible()
  await expect(page.getByText('The API refused the request')).toHaveCount(0)
  const before = api.calls.length
  api.answerWith(principalOf())
  await page.getByRole('button', { name: 'Retry' }).click()
  await atHome(page)
  expect(api.calls.length).toBe(before + 1)
})

test('the frame shows a 429 with the seconds, then tries again by itself', async ({ page }) => {
  // ui.md, section 8: a message with the seconds to wait, then an automatic retry. Until the third review of P3,
  // the frame showed the refusal.
  const api = await apiFor(page)
  await signIn(page)
  await atHome(page)
  api.answerWith(refusal(429, 'Too Many Requests', 'req_429', { retryAfter: '1' }))
  await page.reload()
  await expect(
    page.getByText('Too many requests. This page tries again in 1 second.'),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  const refused = api.calls.at(-1)?.at
  api.answerWith(principalOf())
  await atHome(page, { timeout: 10_000 })
  // Not sooner than the second the API asked for (measured: 1,010 ms).
  expect((api.calls.at(-1)?.at ?? 0) - (refused ?? 0)).toBeGreaterThanOrEqual(900)
})

test('the frame does not try again by itself on a 503 that carries Retry-After', async ({
  page,
}) => {
  // The automatic retry belongs to the row of the 429 alone. The wait the third review of P3 gave the frame was
  // armed by any refusal that carried the header, until the fourth review.
  const api = await apiFor(page)
  await signIn(page)
  await atHome(page)
  api.answerWith(refusal(503, 'Service Unavailable', 'req_503', { retryAfter: '1' }))
  await page.reload()
  await expect(page.getByText('Blueprint is not ready')).toBeVisible()
  const before = api.calls.length
  // Long enough for two retries that are not to come.
  await page.waitForTimeout(3_000)
  expect(api.calls.length).toBe(before)
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('a wait longer than the timer of a browser holds does not make the page try again at once', async ({
  page,
}) => {
  // The longest wait the timer holds is 2,147,483,647 ms; asked for one millisecond more, it fires at once. Until
  // the third review of P3, a page that promised to try again in a month tried again at once.
  const api = await apiFor(page)
  api.answerWith(refusal(429, 'Too Many Requests', 'req_429', { retryAfter: '2592000' }))
  await signIn(page)
  await expect(
    page.getByText('Too many attempts. This page tries again in 2592000 seconds.'),
  ).toBeVisible()
  const at = api.calls.length
  await page.waitForTimeout(1_500)
  expect(api.calls.length).toBe(at)
})

test('a redirection of the API is named, and not called a refusal', async ({ page }) => {
  // The client follows no redirection, and the browser gives it an opaque answer. Measured in Chrome 158 on
  // 2026-12-05: for a 302 sent by a server, and the same for one answered by the interception of this test, which
  // is asserted first, so that the test stands for a redirection on the wire. Until the third review of P3, the
  // answer was "The API refused the request", with the status 0.
  await page.route('**/v1/whoami', (route) =>
    route.fulfill({
      status: 302,
      headers: { Location: 'https://example.com/elsewhere' },
      body: '',
    }),
  )
  const sentElsewhere: string[] = []
  page.on('request', (request) => {
    if (request.url().startsWith('https://example.com/')) sentElsewhere.push(request.url())
  })
  await page.goto('/signin')
  expect(
    await page.evaluate(async () => {
      const response = await fetch('/v1/whoami', { redirect: 'manual' })
      return [response.type, response.status, [...response.headers].length, await response.text()]
    }),
  ).toEqual(['opaqueredirect', 0, 0, ''])
  await signIn(page)
  await expect(page.getByText('The API sent the call elsewhere')).toBeVisible()
  await expect(page.getByText('The API refused the request')).toHaveCount(0)
  // Nothing of what the person typed went to the address the API named: the client follows no redirection.
  expect(sentElsewhere).toEqual([])
  // The API answers as its document says: Retry is the same attempt.
  await page.unroute('**/v1/whoami')
  await page.getByRole('button', { name: 'Retry' }).click()
  await atHome(page)
})

test('the pointer passing over a link asks the API nothing', async ({ page }) => {
  // A link is loaded when the pointer comes over it. Until the first review of P3, the root route asked who was
  // signed in at each of those loads.
  const api = await apiFor(page)
  await signIn(page)
  await atHome(page)
  const before = api.calls.length
  for (let pass = 0; pass < 5; pass += 1)
    await page.getByRole('link', { name: 'Blueprint' }).hover()
  await page.waitForTimeout(400)
  expect(api.calls.length).toBe(before)
})
