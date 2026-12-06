import { expect, type Page } from '@playwright/test'

/** What a test may answer to `GET /v1/whoami`, or to `config.json`. */
export interface Answer {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string
}

/** The account of the tests, which the stand-in of the authentication service knows. */
export const ACCOUNT: { readonly name: string; readonly password: string } = {
  name: 'alice',
  password: 'alice-password',
}

const AS_JSON = { 'Content-Type': 'application/json' }

/** What `GET /v1/whoami` answers for a person the API knows, or for a service client. */
export const principalOf = (name = ACCOUNT.name, kind: 'human' | 'service' = 'human'): Answer => ({
  status: 200,
  headers: AS_JSON,
  body: JSON.stringify({ kind, name, scopes: ['docs:read'] }),
})

/** A refusal that carries no document at all, as a server between the portal and the API answers. */
export const bare = (status: number): Answer => ({ status, headers: {}, body: '' })

/** A refusal of the API: a problem details document (RFC 9457), with the request id in its header and in it. */
export function refusal(
  status: number,
  title: string,
  requestId: string,
  options: { readonly retryAfter?: string; readonly detail?: string } = {},
): Answer {
  return {
    status,
    headers: {
      'Content-Type': 'application/problem+json',
      'X-Request-Id': requestId,
      ...(options.retryAfter === undefined ? {} : { 'Retry-After': options.retryAfter }),
    },
    body: JSON.stringify({
      type: 'about:blank',
      title,
      status,
      ...(options.detail === undefined ? {} : { detail: options.detail }),
      request_id: requestId,
    }),
  }
}

/** The entry page of a static host, answered where the API should have answered: 200, and not JSON. */
export const entryPage = (): Answer => ({
  status: 200,
  headers: { 'Content-Type': 'text/html' },
  body: '<!doctype html><html><head><title>Blueprint</title></head><body>the entry page</body></html>',
})

/** What `config.json` holds: the address of the API, empty for the origin of the page. */
export const configurationWith = (apiBaseUrl: string): Answer => ({
  status: 200,
  headers: AS_JSON,
  body: JSON.stringify({ apiBaseUrl }),
})

/**
 * Stands in for `GET /v1/whoami` for a page, and keeps every call: what it sent, and when.
 * A test changes the answer between two calls with `answerWith`, and holds one back with `slowDown`.
 */
export async function apiFor(page: Page) {
  const calls: { authorization: string | undefined; at: number }[] = []
  let answer = principalOf()
  let delayMs = 0
  await page.route('**/v1/whoami', async (route) => {
    calls.push({ authorization: route.request().headers().authorization, at: Date.now() })
    if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs))
    await route.fulfill({ status: answer.status, headers: answer.headers, body: answer.body })
  })
  return {
    calls,
    answerWith(next: Answer) {
      answer = next
    },
    slowDown(ms: number) {
      delayMs = ms
    },
  }
}

/** Types the name and the password of the account, and presses Sign in. */
export async function signIn(page: Page, path = '/signin', password = ACCOUNT.password) {
  await page.goto(path)
  await page.getByLabel('Name', { exact: true }).fill(ACCOUNT.name)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

/** Home says who is signed in. */
export const atHome = (page: Page, options?: { timeout?: number }) =>
  expect(page.getByText(`You are signed in as ${ACCOUNT.name}.`)).toBeVisible(options)

/** Signs in, and waits for Home: where the tests of the frame begin. */
export async function signedIn(page: Page) {
  await signIn(page)
  await atHome(page)
}

/** What the tab keeps of the credentials (ui.md, 7.7), or nothing. */
export const keptOf = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem('blueprint.credentials'))

/** The header the credentials of an account are sent with: `name:password` in base64 of UTF-8 (RFC 7617). */
export const authorizationOf = (name = ACCOUNT.name, password = ACCOUNT.password) => {
  const bytes = new TextEncoder().encode(`${name}:${password}`)
  return `Basic ${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))}`
}

/** From the start of the document, writes down at each frame what the page shows, and when that changed. */
export async function recordWhatEachFrameShows(page: Page) {
  await page.addInitScript(() => {
    const own = window as unknown as { shown: [number, string][] }
    own.shown = []
    const began = performance.now()
    const tick = () => {
      // What the page shows, not what it holds: text that is not drawn (as that of a noscript element) is left
      // out by innerText, and the entry page holds some.
      // biome-ignore lint/performance/useDomNodeTextContent: the text as it is drawn is what is measured here
      const text = document.body?.innerText?.trim() ?? ''
      if (own.shown.at(-1)?.[1] !== text)
        own.shown.push([Math.round(performance.now() - began), text])
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

/** What `recordWhatEachFrameShows` wrote down. */
export const whatEachFrameShowed = (page: Page) =>
  page.evaluate(() => (window as unknown as { shown: [number, string][] }).shown)

/** Writes down each refusal of the page's policy: the directive, what was refused, and the policy that refused it. */
export async function recordViolations(page: Page) {
  await page.addInitScript(() => {
    const own = window as unknown as { violations: string[][] }
    own.violations = []
    document.addEventListener('securitypolicyviolation', (event) => {
      own.violations.push([event.effectiveDirective, event.blockedURI, event.originalPolicy])
    })
  })
}

/** What `recordViolations` wrote down. */
export const violationsOf = (page: Page) =>
  page.evaluate(() => (window as unknown as { violations: string[][] }).violations)

/** The milliseconds between each call the stand-in of the API had. */
export const gapsBetween = (calls: readonly { at: number }[]) =>
  calls.slice(1).map((call, index) => call.at - (calls[index]?.at ?? call.at))
