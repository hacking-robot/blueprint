import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { Principal } from '../src/api/client'
import { registerDom, unregisterDom } from './helpers/dom'
import { type FakeFetch, fakeFetch, opaqueredirect, principal, problem } from './helpers/fake-fetch'

registerDom()
const { MantineProvider } = await import('@mantine/core')
const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createApiClient } = await import('../src/api/client')
const { clearCredentials, readCredentials } = await import('../src/credentials')
const { WHO_TO_ASK, WHO_TO_ASK_AFTER, SignIn, withTimers } = await import(
  '../src/components/SignIn'
)

const ORIGIN = 'https://api.example'
const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='

afterAll(unregisterDom)
afterEach(() => {
  cleanup()
  clearCredentials()
})

/** How a page is told to wait, in a test: the waits it asked for, and the last one still standing. */
interface Waits {
  /** The schedule a page is given. */
  readonly schedule: (run: () => void, ms: number) => () => void
  /** The last wait asked for and not stopped. */
  last(): { run: () => void; ms: number }
  /** How many waits were asked for. */
  count(): number
}

function waits(): Waits {
  const asked: { run: () => void; ms: number; stopped: boolean }[] = []
  return {
    schedule(run, ms) {
      const wait = { run, ms, stopped: false }
      asked.push(wait)
      return () => {
        wait.stopped = true
      }
    },
    last() {
      const last = [...asked].reverse().find((wait) => !wait.stopped)
      if (last === undefined) throw new Error('the page asked for no wait')
      return last
    },
    count: () => asked.length,
  }
}

/** What a page is told, with every call kept: a stand-in for what the page goes on to. */
interface Recorder {
  (principal: Principal): void
  readonly calls: Principal[]
}

function recorder(): Recorder {
  const calls: Principal[] = []
  const told = (principal: Principal): void => {
    calls.push(principal)
  }
  return Object.assign(told, { calls })
}

/**
 * Draws the sign-in page over a `fetch` that answers as given. Returns the record of what the
 * page told, that the person signed in.
 */
function page(wire: FakeFetch, options: { readonly schedule?: Waits['schedule'] } = {}): Recorder {
  const onSignedIn = recorder()
  const api = createApiClient({
    apiOrigin: ORIGIN,
    authorization: () => undefined,
    fetch: wire.fetch,
  })
  render(
    <MantineProvider>
      <SignIn api={api} apiOrigin={ORIGIN} onSignedIn={onSignedIn} schedule={options.schedule} />
    </MantineProvider>,
  )
  return onSignedIn
}

function type(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function submit(): void {
  fireEvent.submit(screen.getByRole('form', { name: 'Sign in' }))
}

/** Types the name and the password of alice. */
function asAlice(password = 'wonderland'): void {
  type('Name', 'alice')
  type('Password', password)
}

describe('the sign-in page', () => {
  test('asks for the name and the password of an account', () => {
    page(fakeFetch(() => principal()))
    expect(screen.getByLabelText('Name')).toBeTruthy()
    expect(screen.getByLabelText('Password')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
    // Nothing else on the page: the manual is a page outside, which opens in a tab of its own.
    const manual = screen.getByRole('link', { name: /How signing in works/ })
    expect(manual.getAttribute('href')).toContain('/docs/manual/signing-in.md')
    expect(manual.getAttribute('rel')).toBe('noopener noreferrer')
  })

  test('asks the API nothing while a name or a password is missing', () => {
    const wire = fakeFetch(() => principal())
    page(wire)
    submit()
    expect(screen.getByText('Enter your name and your password.')).toBeTruthy()
    type('Password', 'wonderland')
    submit()
    expect(screen.getByText('Enter your name and your password.')).toBeTruthy()
    expect(wire.asked).toHaveLength(0)
  })

  test('refuses a name with a colon, as the API would read another name', () => {
    const wire = fakeFetch(() => principal())
    page(wire)
    type('Name', 'alice:admin')
    type('Password', 'wonderland')
    submit()
    expect(screen.getByText('A name has no colon.')).toBeTruthy()
    expect(wire.asked).toHaveLength(0)
  })

  test('checks the name and the password with the API, keeps them when it knows them, and goes on', async () => {
    const wire = fakeFetch(() => principal('alice'))
    const signedIn = page(wire)
    type('Name', ' alice ')
    type('Password', 'wonderland')
    submit()
    await waitFor(() => expect(signedIn.calls).toHaveLength(1))
    expect(signedIn.calls).toEqual([
      {
        kind: 'human',
        name: 'alice',
        scopes: [
          'docs:read',
          'docs:write',
          'docs:delete',
          'assets:write',
          'search',
          'collections:admin',
          'admin',
        ],
      },
    ])
    // One call, to the API, with what was typed: the name without the spaces around it.
    expect(wire.asked).toHaveLength(1)
    expect(wire.asked[0]).toMatchObject({
      url: `${ORIGIN}/v1/whoami`,
      headers: { authorization: ALICE },
    })
    expect(readCredentials()).toEqual({ authorization: ALICE })
  })

  test('keeps nothing, and says so, when the API does not recognise them', async () => {
    const wire = fakeFetch(() => problem(401, { detail: 'The credentials are not recognised.' }))
    const signedIn = page(wire)
    asAlice('nope')
    submit()
    await screen.findByText('The name or the password is not recognised.')
    expect(readCredentials()).toBeUndefined()
    expect(signedIn.calls).toHaveLength(0)
    // Not yet who to ask: that comes after more attempts.
    expect(screen.queryByText(WHO_TO_ASK)).toBeNull()
  })

  test('says who to ask after three attempts the API did not recognise, and not before', async () => {
    const wire = fakeFetch(() => problem(401))
    page(wire)
    asAlice('nope')
    expect(WHO_TO_ASK_AFTER).toBe(3)
    for (let attempt = 1; attempt < WHO_TO_ASK_AFTER; attempt++) {
      submit()
      await waitFor(() => expect(wire.asked).toHaveLength(attempt))
      expect(screen.queryByText(WHO_TO_ASK), `after ${attempt} attempts`).toBeNull()
    }
    submit()
    await waitFor(() => expect(wire.asked).toHaveLength(WHO_TO_ASK_AFTER))
    expect(screen.getByText(WHO_TO_ASK)).toBeTruthy()
  })

  test('says the API could not be reached, with its address, and tries again', async () => {
    const wire = fakeFetch(() => {
      throw new TypeError('Failed to fetch')
    })
    const signedIn = page(wire)
    asAlice()
    submit()
    await screen.findByText('The API could not be reached')
    expect(screen.getByText(ORIGIN)).toBeTruthy()
    expect(signedIn.calls).toHaveLength(0)
    expect(readCredentials()).toBeUndefined()
    wire.answerWith(() => principal('alice'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(signedIn.calls).toHaveLength(1))
    expect(wire.asked).toHaveLength(2)
    expect(readCredentials()).toEqual({ authorization: ALICE })
  })

  test('says Blueprint is not ready when the API answers 503, with the request id, and tries again', async () => {
    const wire = fakeFetch(() => problem(503, { title: 'Request timeout', requestId: 'req_503' }))
    const signedIn = page(wire)
    asAlice()
    submit()
    await screen.findByText('Blueprint is not ready')
    expect(signedIn.calls).toHaveLength(0)
    // The id of the request, which a report is matched to the logs by.
    expect(document.body.textContent).toContain('Request id: req_503')
    wire.answerWith(() => principal('alice'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(signedIn.calls).toHaveLength(1))
  })

  test('waits as the API asks on a 429, then tries again by itself', async () => {
    const timer = waits()
    const wire = fakeFetch(() => problem(429, { retryAfter: '7' }))
    const signedIn = page(wire, { schedule: timer.schedule })
    asAlice()
    submit()
    await screen.findByText('Too many attempts. This page tries again in 7 seconds.')
    expect(timer.last().ms).toBe(7_000)
    expect(timer.count()).toBe(1)
    expect(wire.asked).toHaveLength(1)
    // Nothing happens until the wait is over.
    wire.answerWith(() => principal('alice'))
    expect(signedIn.calls).toHaveLength(0)
    await act(async () => {
      timer.last().run()
    })
    expect(wire.asked).toHaveLength(2)
  })

  test('shows the request id with the seconds to wait on a 429', async () => {
    // Every error carries the request id (ui.md, section 8). Until the third review the sign-in page said the
    // seconds and not the id.
    const wire = fakeFetch(() => problem(429, { retryAfter: '7', requestId: 'req_429' }))
    page(wire)
    asAlice()
    submit()
    await screen.findByText('Too many attempts. This page tries again in 7 seconds.')
    expect(document.body.textContent).toContain('Request id: req_429')
  })

  test('says one second, and waits as the API asks up to what the timer of a browser holds', async () => {
    // The longest wait the timer of a browser holds is 2,147,483,647 ms. Measured in Chrome 158 on 2026-12-05: held;
    // asked for one millisecond more, the timer fires at once, and larger asks wrap to another wait. The API asking
    // for 30 days here, until the third review the page said so and asked the timer for 2,592,000,000 ms: it tried
    // again at once, as fast as the API answered.
    for (const [retryAfter, ms] of [
      ['1', 1_000],
      ['2147483', 2_147_483_000],
      ['2592000', 2_147_483_647],
    ] as const) {
      const timer = waits()
      page(
        fakeFetch(() => problem(429, { retryAfter })),
        { schedule: timer.schedule },
      )
      asAlice()
      submit()
      await screen.findByText(
        `Too many attempts. This page tries again in ${retryAfter} ${retryAfter === '1' ? 'second' : 'seconds'}.`,
      )
      expect(timer.last().ms, retryAfter).toBe(ms)
      expect(timer.count(), retryAfter).toBe(1)
      cleanup()
      clearCredentials()
    }
  })

  test('does not try again at once on a 429 whose Retry-After is not a count of seconds', async () => {
    // An empty field was read as 0 seconds until the third review: the page said it would try again in 0 seconds
    // and did, at once. The standard says to ignore such a field (RFC 9110, 10.2.3): it is a refusal with a Retry.
    const timer = waits()
    const wire = fakeFetch(() => problem(429, { retryAfter: '' }))
    const signedIn = page(wire, { schedule: timer.schedule })
    asAlice()
    submit()
    await screen.findByText('A refusal')
    expect(timer.count()).toBe(0)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(document.body.textContent).not.toContain('tries again')
    wire.answerWith(() => principal('alice'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(signedIn.calls).toHaveLength(1))
  })

  test('says the API sent the call elsewhere when it answers with a redirection, and tries again', async () => {
    // The browser gives the client nothing of that answer to read (no status, no header, no body). Until the third
    // review the page said "The API refused the request": the API refused nothing, it (or a server before it) sent
    // the call to another address.
    const wire = fakeFetch(() => opaqueredirect())
    const signedIn = page(wire)
    asAlice()
    submit()
    await screen.findByText('The API sent the call elsewhere')
    expect(screen.getByText(ORIGIN)).toBeTruthy()
    expect(screen.queryByText('The API refused the request')).toBeNull()
    expect(signedIn.calls).toHaveLength(0)
    expect(readCredentials()).toBeUndefined()
    wire.answerWith(() => principal('alice'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(signedIn.calls).toHaveLength(1))
  })

  test('shows what the API said of another refusal, with its request id, and tries again', async () => {
    const wire = fakeFetch(() =>
      problem(500, {
        title: 'Internal Server Error',
        detail: 'Something went wrong in the service.',
        requestId: 'req_500',
      }),
    )
    const signedIn = page(wire)
    asAlice()
    submit()
    await screen.findByText('Something went wrong in the service.')
    // Written as a line and a code element, so it is read from the page as a whole.
    expect(document.body.textContent).toContain('Request id: req_500')
    expect(signedIn.calls).toHaveLength(0)
    expect(readCredentials()).toBeUndefined()
    wire.answerWith(() => principal('alice'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(signedIn.calls).toHaveLength(1))
  })

  test('does not take for a principal what is not one', async () => {
    const wire = fakeFetch(() => Response.json({ name: 'alice' }))
    const signedIn = page(wire)
    asAlice()
    submit()
    await screen.findByText(/The API answered 200, and not what its document says/)
    expect(readCredentials()).toBeUndefined()
    expect(signedIn.calls).toHaveLength(0)
  })

  test('does not say the API could not be reached when it answered what its document does not say', async () => {
    // A host that answers every path with its entry page answers this call too: the API is reached, and it is not there.
    const wire = fakeFetch(
      () =>
        new Response('<!doctype html><title>Blueprint</title>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
    )
    const signedIn = page(wire)
    asAlice()
    submit()
    await screen.findByText('Blueprint could not read what the API answered')
    expect(screen.queryByText('The API could not be reached')).toBeNull()
    expect(document.body.textContent).not.toContain('did not answer')
    expect(signedIn.calls).toHaveLength(0)
    expect(readCredentials()).toBeUndefined()
  })

  test('waits with the timers of the browser when a page gives it none, and a wait can be stopped', async () => {
    let ran = 0
    await new Promise<void>((done) => {
      withTimers(() => {
        ran += 1
        done()
      }, 5)
    })
    expect(ran).toBe(1)
    const stop = withTimers(() => {
      ran += 1
    }, 5)
    stop()
    await new Promise((done) => setTimeout(done, 20))
    expect(ran).toBe(1)
  })

  test('sends one attempt at a time', async () => {
    let answer: (() => void) | undefined
    const wire = fakeFetch(
      () =>
        new Promise<Response>((done) => {
          answer = () => done(principal('alice'))
        }),
    )
    const signedIn = page(wire)
    asAlice()
    submit()
    submit()
    await waitFor(() => expect(wire.asked).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Sign in' }).hasAttribute('disabled')).toBe(true)
    const answered = answer
    if (answered === undefined) throw new Error('the API of the test was not asked')
    await act(async () => {
      answered()
    })
    expect(signedIn.calls).toHaveLength(1)
    expect(wire.asked).toHaveLength(1)
  })
})
