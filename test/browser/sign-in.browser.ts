import { expect, type Page, test } from '@playwright/test'
import { ORIGIN } from './address'
import {
  ACCOUNT,
  apiFor,
  atHome,
  authorizationOf,
  entryPage,
  keptOf,
  principalOf,
  refusal,
  signIn,
} from './helpers'

/**
 * The sign-in page as a browser draws it (ui.md, 7.7, and the states of
 * section 8 that come to it). Some stand for a defect of a review of P3, as
 * the ten in portal.browser.ts do; which fail on the tree of which review is
 * in tasks.md (P3).
 */

const nameField = (page: Page) => page.getByLabel('Name', { exact: true })
const passwordField = (page: Page) => page.getByLabel('Password', { exact: true })
const submit = (page: Page) => page.getByRole('button', { name: 'Sign in' })
const retry = (page: Page) => page.getByRole('button', { name: 'Retry' })

test('asks for the name and the password of an account', async ({ page }) => {
  await page.goto('/signin')
  await expect(page).toHaveTitle('Blueprint')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('heading', { name: 'Sign in to Blueprint' })).toBeVisible()
  // The names a password manager fills by.
  await expect(nameField(page)).toHaveAttribute('name', 'username')
  await expect(nameField(page)).toHaveAttribute('autocomplete', 'username')
  await expect(passwordField(page)).toHaveAttribute('name', 'password')
  await expect(passwordField(page)).toHaveAttribute('autocomplete', 'current-password')
  await expect(passwordField(page)).toHaveAttribute('type', 'password')
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  await expect(submit(page)).toBeVisible()
  // The page stands alone, without the frame (ui.md, 7.7): no banner, and no link to the manual from it.
  await expect(page.getByRole('banner')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'User manual' })).toHaveCount(0)
})

test('gives the name field the focus when it opens, and is walked by Tab alone', async ({
  page,
}) => {
  await page.goto('/signin')
  await expect(nameField(page)).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(passwordField(page)).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(submit(page)).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'How signing in works' })).toBeFocused()
})

test('asks the API nothing while a name or a password is missing, and says so', async ({
  page,
}) => {
  const api = await apiFor(page)
  await page.goto('/signin')
  await submit(page).click()
  await expect(page.getByRole('alert')).toHaveText('Enter your name and your password.')
  await nameField(page).fill(ACCOUNT.name)
  await submit(page).click()
  await expect(page.getByRole('alert')).toHaveText('Enter your name and your password.')
  await passwordField(page).fill(ACCOUNT.password)
  await nameField(page).fill('')
  await submit(page).click()
  await expect(page.getByRole('alert')).toHaveText('Enter your name and your password.')
  expect(api.calls).toHaveLength(0)
})

test('refuses a name with a colon, as the API would read another name', async ({ page }) => {
  const api = await apiFor(page)
  await page.goto('/signin')
  await nameField(page).fill('al:ice')
  await passwordField(page).fill(ACCOUNT.password)
  await submit(page).click()
  await expect(page.getByRole('alert')).toHaveText('A name has no colon.')
  expect(api.calls).toHaveLength(0)
})

test('sends the name without the spaces around it', async ({ page }) => {
  const api = await apiFor(page)
  await page.goto('/signin')
  await nameField(page).fill(`  ${ACCOUNT.name}  `)
  await passwordField(page).fill(ACCOUNT.password)
  await submit(page).click()
  await atHome(page)
  expect(api.calls[0]?.authorization).toBe(authorizationOf())
})

test('sends a name and a password as they are typed, outside ASCII too, and a password whole', async ({
  page,
}) => {
  // `name:password` in base64 of UTF-8 (RFC 7617). A name is sent without the spaces around it; a password is
  // sent whole, with its colons and its spaces, for the API splits what it decodes at the first colon alone.
  const api = await apiFor(page)
  await page.goto('/signin')
  await nameField(page).fill(' üli ')
  await passwordField(page).fill(' pa:ss wörd ')
  await submit(page).click()
  await atHome(page)
  expect(api.calls[0]?.authorization).toBe(authorizationOf('üli', ' pa:ss wörd '))
})

test('is sent from the keyboard', async ({ page }) => {
  await page.goto('/signin')
  await nameField(page).fill(ACCOUNT.name)
  await passwordField(page).fill(ACCOUNT.password)
  await passwordField(page).press('Enter')
  await atHome(page)
})

test('shows the password on request, and hides it again', async ({ page }) => {
  await page.goto('/signin')
  await passwordField(page).fill(ACCOUNT.password)
  const toggle = page.getByRole('button', { name: 'Toggle password visibility' })
  await toggle.click()
  await expect(passwordField(page)).toHaveAttribute('type', 'text')
  await expect(passwordField(page)).toHaveValue(ACCOUNT.password)
  await toggle.click()
  await expect(passwordField(page)).toHaveAttribute('type', 'password')
})

test('sends one attempt at a time', async ({ page }) => {
  const api = await apiFor(page)
  api.slowDown(1_000)
  await page.goto('/signin')
  await nameField(page).fill(ACCOUNT.name)
  await passwordField(page).fill(ACCOUNT.password)
  await submit(page).click()
  // The attempt is with the API: the form takes no other.
  await expect(nameField(page)).toBeDisabled()
  await expect(passwordField(page)).toBeDisabled()
  await page.evaluate(() => {
    document
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  expect(api.calls).toHaveLength(1)
  await atHome(page)
  // The attempt, then Home asking who is signed in: no other attempt was made.
  expect(api.calls).toHaveLength(2)
})

test('says the API could not be reached, with its address, and tries again', async ({ page }) => {
  // No connection: the call does not complete.
  await page.route('**/v1/whoami', (route) => route.abort('connectionrefused'))
  await signIn(page)
  await expect(page.getByText('The API could not be reached')).toBeVisible()
  // The address the portal was given, so that a report names it (ui.md, section 8).
  await expect(page.getByText(ORIGIN)).toBeVisible()
  await expect(page.getByText('The API refused the request')).toHaveCount(0)
  // No request id: no API answered.
  await expect(page.getByRole('alert')).not.toContainText('Request id')
  // The API answers again: Retry is the same attempt.
  await page.unroute('**/v1/whoami')
  await retry(page).click()
  await atHome(page)
})

test('says Blueprint is not ready on a 503, with the request id, and tries again', async ({
  page,
}) => {
  const api = await apiFor(page)
  api.answerWith(refusal(503, 'Service Unavailable', 'req_503'))
  await signIn(page)
  await expect(page.getByText('Blueprint is not ready')).toBeVisible()
  await expect(page.getByText('req_503')).toBeVisible()
  api.answerWith(principalOf())
  await retry(page).click()
  await atHome(page)
  // The attempt, the Retry, then Home asking who is signed in.
  expect(api.calls).toHaveLength(3)
})

test('waits as the API asks on a 429, says one second, and tries again by itself', async ({
  page,
}) => {
  const api = await apiFor(page)
  api.answerWith(refusal(429, 'Too Many Requests', 'req_429', { retryAfter: '1' }))
  await signIn(page)
  await expect(page.getByRole('alert')).toHaveText(
    'Too many attempts. This page tries again in 1 second.',
  )
  await expect(page.getByText('req_429')).toBeVisible()
  await expect(retry(page)).toHaveCount(0)
  const refused = api.calls.at(-1)?.at
  api.answerWith(principalOf())
  await atHome(page, { timeout: 10_000 })
  // Not sooner than the second the API asked for.
  expect((api.calls.at(-1)?.at ?? 0) - (refused ?? 0)).toBeGreaterThanOrEqual(900)
})

test('does not try again at once on a 429 whose Retry-After is not a count of seconds', async ({
  page,
}) => {
  // RFC 9110, 10.2.3: the field is a date or a count of seconds, and anything else is ignored. A date is not read
  // as a wait: the refusal is shown, with a Retry to press.
  const api = await apiFor(page)
  api.answerWith(
    refusal(429, 'Too Many Requests', 'req_429', { retryAfter: 'Wed, 21 Oct 2015 07:28:00 GMT' }),
  )
  await signIn(page)
  await expect(page.getByText('Too Many Requests')).toBeVisible()
  await expect(page.getByText('req_429')).toBeVisible()
  await expect(retry(page)).toBeVisible()
  const at = api.calls.length
  await page.waitForTimeout(1_500)
  expect(api.calls.length).toBe(at)
})

test('shows what the API said of another refusal, with its request id, and tries again', async ({
  page,
}) => {
  const api = await apiFor(page)
  api.answerWith(refusal(500, 'Internal Server Error', 'req_500', { detail: 'It broke.' }))
  await signIn(page)
  await expect(page.getByText('Internal Server Error')).toBeVisible()
  await expect(page.getByText('It broke.')).toBeVisible()
  await expect(page.getByText('req_500')).toBeVisible()
  api.answerWith(principalOf())
  await retry(page).click()
  await atHome(page)
})

// A refusal with no document the portal can read is made into one, naming its status: as a server between the
// portal and the API answers (measured in Chrome 158 on 2026-12-05).
for (const [answer, named] of [
  [
    {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
      body: '<html><body><h1>502 Bad Gateway</h1></body></html>',
    },
    'Bad Gateway',
  ],
  [
    { status: 500, headers: { 'Content-Type': 'application/json' }, body: '{"error":"nope"}' },
    'Internal Server Error',
  ],
  [{ status: 403, headers: {}, body: '' }, 'Forbidden'],
] as const) {
  test(`names a refusal by its status when it carries no document the portal can read: ${answer.status}`, async ({
    page,
  }) => {
    const api = await apiFor(page)
    api.answerWith(answer)
    await signIn(page)
    await expect(page.getByText(named)).toBeVisible()
    await expect(retry(page)).toBeVisible()
    // Still on the sign-in page: nobody was signed in.
    await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
    expect(await keptOf(page)).toBeNull()
  })
}

test('takes the request id from the document when the header has none', async ({ page }) => {
  const api = await apiFor(page)
  api.answerWith({
    status: 500,
    headers: { 'Content-Type': 'application/problem+json' },
    body: JSON.stringify({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      request_id: 'req_7f3a',
    }),
  })
  await signIn(page)
  await expect(page.getByText('req_7f3a')).toBeVisible()
})

test('does not say the API could not be reached when it answered what its document does not say', async ({
  page,
}) => {
  // A static host that answers every path with its entry page, as one does when config.json names it for the API.
  const api = await apiFor(page)
  api.answerWith(entryPage())
  await signIn(page)
  await expect(page.getByText('Blueprint could not read what the API answered')).toBeVisible()
  await expect(
    page.getByText('The API answered 200, and not what its document says: the answer is not JSON'),
  ).toBeVisible()
  await expect(page.getByText('The API could not be reached')).toHaveCount(0)
  api.answerWith(principalOf())
  await retry(page).click()
  await atHome(page)
})

test('does not take for a principal what is not one', async ({ page }) => {
  const api = await apiFor(page)
  api.answerWith({ status: 200, headers: { 'Content-Type': 'application/json' }, body: '{}' })
  await signIn(page)
  await expect(page.getByText('Blueprint could not read what the API answered')).toBeVisible()
  await expect(
    page.getByText(
      'The API answered 200, and not what its document says: the answer has no kind and name of a principal',
    ),
  ).toBeVisible()
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
})

// An address asked for before the sign-in page opened is kept as the page to come back to when it is a page
// of the portal (ui.md, 7.7: a person comes back to what they asked for). `/sign-in` is one letter from the
// sign-in page, and is not it.
for (const [address, path] of [
  ['/nothing-here?x=1', '/nothing-here?x=1'],
  ['/signin-page', '/signin-page'],
  ['/sign-in', '/sign-in'],
] as const) {
  test(`goes on to the page asked for before it opened: ${address}`, async ({ page }) => {
    await signIn(page, `/signin?redirect=${encodeURIComponent(address)}`)
    await expect(
      page.getByRole('heading', { name: 'There is no page at this address' }),
    ).toBeVisible()
    expect(page.url().slice(ORIGIN.length)).toBe(path)
  })
}

// An address that is not a page of the portal is never come back to: the page cannot be used to send a person
// to another host.
for (const address of ['https://elsewhere.example/x', '//elsewhere.example/x']) {
  test(`comes back to Home when the address to come back to is not a page of the portal: ${address}`, async ({
    page,
  }) => {
    await signIn(page, `/signin?redirect=${encodeURIComponent(address)}`)
    await atHome(page)
    expect(page.url()).toBe(`${ORIGIN}/`)
  })
}

test('does not send a person back to the sign-in page through an address that leads to it once resolved', async ({
  page,
}) => {
  await signIn(page, '/signin?redirect=%2F.%2Fsignin')
  await atHome(page)
  expect(page.url()).toBe(`${ORIGIN}/`)
})

// The router matches the sign-in page however its address is spelled, and nobody is sent back to it from it:
// the person is signed in, and goes on (measured in Chrome 158 on 2026-12-05: each of these opens the form).
for (const path of ['/SIGNIN', '/SignIn', '/Signin', '/signin/', '/SIGNIN/', '/signin?x=1']) {
  test(`signs in at the sign-in page however its address is spelled, and goes on to Home: ${path}`, async ({
    page,
  }) => {
    await signIn(page, path)
    await atHome(page)
    expect(page.url()).toBe(`${ORIGIN}/`)
  })
}

test('takes for nobody signed in what the tab kept that is not what it keeps', async ({ page }) => {
  // From an older version, or put there by hand.
  await page.addInitScript(() => {
    sessionStorage.setItem(
      'blueprint.credentials',
      '{"authorization":"Bearer not-what-this-portal-keeps"}',
    )
  })
  const asked: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/v1/whoami')) asked.push(request.url())
  })
  await page.goto('/')
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  expect(asked).toEqual([])
  await signIn(page)
  await atHome(page)
  // What is kept now is what was signed in with.
  expect(await keptOf(page)).toBe(JSON.stringify({ authorization: authorizationOf() }))
})

// A browser may keep nothing: a setting can turn its storage off, so that the page is given not even an empty
// storage; and a browser in private browsing may refuse to write. Either way the credentials are kept in the
// memory of the page alone, which lasts as long as the page does.
for (const way of ['turned off', 'refusing to write'] as const) {
  test(`signs in where the browser's storage is ${way}, and keeps it for the page alone`, async ({
    page,
  }) => {
    await page.addInitScript((how) => {
      if (how === 'turned off') {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          get() {
            throw new DOMException('The storage is turned off', 'SecurityError')
          },
        })
      } else {
        Storage.prototype.setItem = () => {
          throw new DOMException('The quota has been met.', 'QuotaExceededError')
        }
      }
    }, way)
    const api = await apiFor(page)
    await signIn(page)
    await atHome(page)
    expect(api.calls[0]?.authorization).toBe(authorizationOf())
    // Nothing in the storage (which cannot even be asked where it is turned off).
    if (way === 'refusing to write') expect(await keptOf(page)).toBeNull()
    // Kept in the memory of the page: a load of the page again asks to sign in.
    await page.reload()
    await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
    expect(api.calls).toHaveLength(2)
  })
}

test('keeps the credentials for the tab alone', async ({ page, context }) => {
  await signIn(page)
  await atHome(page)
  expect(await keptOf(page)).toBe(JSON.stringify({ authorization: authorizationOf() }))
  // Another tab of the same browser is not signed in (ui.md, 7.7: the session storage of the tab).
  const other = await context.newPage()
  await other.goto('/')
  await expect(other.getByRole('form', { name: 'Sign in' })).toBeVisible()
  expect(await keptOf(other)).toBeNull()
  // And the first still is.
  await expect(page.getByText(`You are signed in as ${ACCOUNT.name}.`)).toBeVisible()
})

test('stays signed in when the page is loaded again', async ({ page }) => {
  await signIn(page)
  await atHome(page)
  await page.reload()
  await atHome(page)
  expect(page.url()).toBe(`${ORIGIN}/`)
})

test('leaves no sign-in page in the history of the tab', async ({ page }) => {
  await signIn(page, '/signin?redirect=%2Fnothing-here')
  await expect(
    page.getByRole('heading', { name: 'There is no page at this address' }),
  ).toBeVisible()
  // The sign-in page replaced its own entry: going back does not open it again.
  await page.goBack()
  expect(new URL(page.url()).pathname).not.toBe('/signin')
  expect(page.url().startsWith(ORIGIN)).toBe(false)
})

test('links to the page of the manual on signing in, for a tab of its own', async ({ page }) => {
  await page.goto('/signin')
  const link = page.getByRole('link', { name: 'How signing in works' })
  await expect(link).toHaveAttribute(
    'href',
    'https://github.com/hacking-robot/blueprint/blob/main/docs/manual/signing-in.md',
  )
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('rel', /noopener/)
})
