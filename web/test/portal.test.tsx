import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { Root } from 'react-dom/client'
import { atAddress, registerDom } from './helpers/dom'
import { type FakeFetch, fakeFetch, opaqueredirect, principal, problem } from './helpers/fake-fetch'
import { writeRouteTree } from './helpers/route-tree'
import { noWays, takeThePageDown, theServices } from './helpers/services'

// The DOM, then the route tree as the plugin of Vite writes it, then what reads the window.
registerDom()
await writeRouteTree()
const { createMemoryHistory } = await import('@tanstack/react-router')
const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { App } = await import('../src/App')
const { createApiClient } = await import('../src/api/client')
const { MantineProvider } = await import('@mantine/core')
const { Loading } = await import('../src/components/Loading')
const { clearCredentials, keepCredentials, readCredentials } = await import('../src/credentials')
const { USER_MANUAL } = await import('../src/links')
const { createPortalRouter } = await import('../src/router')
const { preparePortal, start } = await import('../src/start')

import type { PortalFetch } from '../src/fetch'
import type { Prepared } from '../src/start'

const PAGE = 'https://blueprint.example'
const ORIGIN = 'https://api.example'
const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='
const CONFIG = { apiBaseUrl: ORIGIN, apiOrigin: ORIGIN }

afterAll(takeThePageDown)
afterEach(() => {
  cleanup()
  clearCredentials()
})

/**
 * What the frame and Home ask for, where a test of the sign-in and of the
 * frame says nothing of it: the collections of the navigation, the lists of
 * Home, and what a reference leads to. Answered as an instance with no
 * collection and no document, and recorded nowhere. What they ask is held in
 * `screens.test.tsx`.
 */
function quiet(wire: FakeFetch): PortalFetch {
  return async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input), 'http://localhost')
      .pathname
    if (path === '/v1/collections') return Response.json({ collections: [] })
    if (path === '/v1/documents') {
      return Response.json({ documents: [], next_cursor: null, count: 0 })
    }
    if (path === '/v1/resolve') return problem(404)
    return wire.fetch(input, init)
  }
}

/** A client over the wire of a test, sending the credentials of the tab. */
const apiOver = (wire: FakeFetch) =>
  createApiClient({
    apiOrigin: ORIGIN,
    authorization: () => readCredentials()?.authorization,
    fetch: quiet(wire),
  })

/** Home greets the person by the hour of the day: the greeting is not what a test waits for, the name is. */
const homeOf = (name: string): RegExp => new RegExp(`^Good (morning|afternoon|evening), ${name}$`)

/** Opens the portal at an address, as a browser would, with a history in memory. */
function open(at: string, wire: FakeFetch) {
  const history = createMemoryHistory({ initialEntries: [at] })
  const router = createPortalRouter({
    context: { api: apiOver(wire), config: CONFIG, articles: theServices(noWays()) },
    history,
  })
  render(<App router={router} />)
  return { router, history }
}

/** Types the name and the password on the sign-in page, and sends them. */
function signInAs(name = 'alice', password = 'wonderland'): void {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } })
  fireEvent.submit(screen.getByRole('form', { name: 'Sign in' }))
}

const signInForm = () => screen.findByRole('form', { name: 'Sign in' })

/**
 * A test in which a page fails. React and the router write the error that an
 * error boundary caught to the console, with its stack. The test asks for the
 * error, so those reports are kept from the output; anything else the console
 * is told is written as usual. The reports come after the page shows the
 * error, so the test waits for one before it ends.
 */
function failing(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    const said = { error: console.error, warn: console.warn }
    const isReport = (args: unknown[]) =>
      args.some((arg) => arg instanceof Error) ||
      args[0] === 'Warning: Error in route match: __root__/'
    let reports = 0
    console.error = (...args: unknown[]) => {
      if (isReport(args)) reports += 1
      else said.error(...args)
    }
    console.warn = (...args: unknown[]) => {
      if (isReport(args)) reports += 1
      else said.warn(...args)
    }
    try {
      await run()
      await waitFor(() => {
        if (reports === 0) throw new Error('the error was not reported to the console')
      })
    } finally {
      console.error = said.error
      console.warn = said.warn
    }
  }
}

describe('the portal', () => {
  test('sends a person who is not signed in to the sign-in page, asking the API nothing', async () => {
    const wire = fakeFetch(() => principal())
    const { history } = open('/', wire)
    await signInForm()
    // Replaced, so that going back does not open the page again only to be sent here once more.
    expect(history.location.href).toBe('/signin?redirect=%2F')
    expect(wire.asked).toHaveLength(0)
  })

  test('signs a person in, whom the API then answers for, and brings them back to what they asked for', async () => {
    // The address is one of a page that is not built yet: the sign-in must not lose it.
    const wire = fakeFetch(() => principal('alice'))
    const { history } = open('/d/abc?tab=versions', wire)
    await signInForm()
    signInAs()
    // Not an id of a document, and no reference the API knows: the page that says there is no page there.
    await screen.findByText('There is no page at this address')
    expect(history.location.href).toBe('/d/abc?tab=versions')
    // The second is read behind the page that is shown: waited for.
    await waitFor(() => expect(wire.asked).toHaveLength(2))
    // The API was asked twice, both times with what was typed: once to check it, once as the signed-in person.
    expect(wire.asked.map((asked) => [asked.url, asked.headers.authorization])).toEqual([
      [`${ORIGIN}/v1/whoami`, ALICE],
      [`${ORIGIN}/v1/whoami`, ALICE],
    ])
    expect(readCredentials()).toEqual({ authorization: ALICE })
    // The frame knows them.
    expect(screen.getByRole('button', { name: 'Account of alice' })).toBeTruthy()
  })

  test('says on the home page who is signed in, by their name', async () => {
    keepCredentials({ authorization: ALICE })
    open(
      '/',
      fakeFetch(() => principal('alice')),
    )
    await screen.findByText(homeOf('alice'))
    expect(readCredentials()).toEqual({ authorization: ALICE })
  })

  test('links to the user manual from the frame, in a tab of its own', async () => {
    keepCredentials({ authorization: ALICE })
    open(
      '/',
      fakeFetch(() => principal('alice')),
    )
    const manual = (await screen.findByRole('link', { name: /User manual/ })) as HTMLAnchorElement
    expect(manual.href).toBe(USER_MANUAL)
    expect(manual.href).toBe(
      'https://github.com/hacking-robot/blueprint/blob/main/docs/manual/index.md',
    )
    expect(manual.target).toBe('_blank')
    expect(manual.rel).toBe('noopener noreferrer')
    // And the product name is a link to Home.
    const brand = screen.getByRole('link', { name: /Blueprint/ })
    expect(brand.getAttribute('href')).toBe('/')
  })

  test('keeps the names of the link to the manual and of the button of the account where a narrow screen hides their words', async () => {
    // Found by hand on 2026-12-06, at 390 px: the words of the manual broke onto two lines beside the name of the
    // product, which is always shown (ui.md, section 5). Under `xs` the words and the name of the person are hidden;
    // the link and the button keep their names. The style of Mantine is not loaded here: what is held is the class.
    keepCredentials({ authorization: ALICE })
    open(
      '/',
      fakeFetch(() => principal('alice')),
    )
    const manual = (await screen.findByRole('link', { name: 'User manual' })) as HTMLAnchorElement
    expect(manual.getAttribute('aria-label')).toBe('User manual')
    expect(manual.querySelector('.mantine-visible-from-xs')?.textContent).toBe('User manual')
    const account = screen.getByRole('button', { name: 'Account of alice' })
    expect(account.querySelector('.mantine-visible-from-xs')?.textContent).toBe('alice')
    // The name of the product is hidden nowhere.
    const brand = screen.getByRole('link', { name: /Blueprint/ })
    expect(brand.querySelector('[class*="visible-from"]')).toBeNull()
  })

  test('signs out: the credentials are cleared, and the sign-in page opens', async () => {
    keepCredentials({ authorization: ALICE })
    const { history } = open(
      '/',
      fakeFetch(() => principal('alice')),
    )
    await screen.findByRole('button', { name: 'Account of alice' })
    fireEvent.click(screen.getByRole('button', { name: 'Account of alice' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }))
    await signInForm()
    expect(readCredentials()).toBeUndefined()
    expect(history.location.pathname).toBe('/signin')
  })

  test('comes back to Home when the address asked for is not a page of the portal', async () => {
    // `//another.example` is the address of another host to a browser: the page must not send a person there.
    const wire = fakeFetch(() => principal('alice'))
    const { history } = open('/signin?redirect=//another.example', wire)
    await signInForm()
    signInAs()
    await screen.findByText(homeOf('alice'))
    expect(history.location.href).toBe('/')
  })

  test('clears credentials the API no longer knows, and asks to sign in again', async () => {
    keepCredentials({ authorization: ALICE })
    const wire = fakeFetch(() => problem(401))
    const { history } = open('/', wire)
    await signInForm()
    expect(readCredentials()).toBeUndefined()
    expect(history.location.href).toBe('/signin?redirect=%2F')
  })

  test('sends nobody from the sign-in page back to it, however its address is spelled', async () => {
    // The router matches the sign-in page whatever the case of its path, with its letters percent-encoded and with
    // slashes to spare. Compared as it was written, each of these was taken for another page: the person was sent to
    // the sign-in page with that address as the one to come back to, and signed in there found the form again.
    for (const at of [
      '/SIGNIN',
      '/Signin?x=1',
      '/%73ignin',
      '/signin?redirect=%2Fsignin',
      '/signin?redirect=%2FSIGNIN%3Fx%3D1',
      '/signin?redirect=%2F%2573ignin',
    ]) {
      const wire = fakeFetch(() => principal('alice'))
      const { history } = open(at, wire)
      await signInForm()
      signInAs()
      await screen.findByText(homeOf('alice'))
      expect(history.location.href, at).toBe('/')
      cleanup()
      clearCredentials()
    }
  })

  test('keeps as where to come back to an address that is nearly the sign-in page and is not it', async () => {
    // Percent-encoded letters are the sign-in page to the router. An escape that is not one is no page the router
    // knows, and still a page of the portal: the person comes back to it, and finds that there is no page there.
    const wire = fakeFetch(() => principal('alice'))
    const { history } = open('/signin?redirect=%2F%25', wire)
    await signInForm()
    signInAs()
    await screen.findByText('There is no page at this address')
    expect(history.location.href).toBe('/%')
  })

  test('nor through an address that leads to the sign-in page once the router has resolved it', async () => {
    // Before it matches a page, the router resolves an address as a browser does: `.` and `..` are taken out, a
    // backslash is a slash, and a space at the end of a path is not kept. As written, each of these read as another
    // page; sent to, each led to the sign-in page again. The page asks the router where an address leads now.
    for (const at of [
      '/signin?redirect=%2F.%2Fsignin',
      '/signin?redirect=%2Fdocuments%2F..%2Fsignin',
      '/signin?redirect=%2Fsignin%2F.',
      '/signin?redirect=%2F%252e%2Fsignin',
      '/signin?redirect=%2Fsignin%5C',
      '/signin?redirect=%2Fsignin%20',
    ]) {
      const wire = fakeFetch(() => principal('alice'))
      const { history } = open(at, wire)
      await signInForm()
      signInAs()
      await screen.findByText(homeOf('alice'))
      expect(history.location.href, at).toBe('/')
      cleanup()
      clearCredentials()
    }
  })

  test('asks the API when the page changes, and not when the pointer passes over a link', async () => {
    keepCredentials({ authorization: ALICE })
    const wire = fakeFetch(() => principal('alice'))
    const { router } = open('/', wire)
    const brand = await screen.findByRole('link', { name: /Blueprint/ })
    expect(wire.asked).toHaveLength(1)
    // A link is loaded when the pointer comes over it. The frame asks who is signed in at each change of page, and
    // asked it for each pass of the pointer as well: one call to the API for every link the pointer crossed.
    for (let crossed = 0; crossed < 5; crossed += 1) {
      fireEvent.mouseEnter(brand)
      await new Promise((done) => setTimeout(done, 40))
    }
    await new Promise((done) => setTimeout(done, 100))
    expect(wire.asked).toHaveLength(1)
    // The page after the link is there when it is followed, and the frame asks then.
    await act(async () => {
      await router.navigate({ href: '/nothing-here' })
    })
    await waitFor(() => expect(wire.asked).toHaveLength(2))
    await screen.findByText('There is no page at this address')
    expect(screen.getByRole('button', { name: 'Account of alice' })).toBeTruthy()
  })

  test(
    'says Blueprint is not ready when the API answers 503 to the person signed in, with the request id, and tries again',
    failing(async () => {
      // A plain page that says so (ui.md, section 8), as the sign-in page says it. Before the review the frame showed
      // the 503 as a refusal, titled with the problem and saying it again as the body.
      keepCredentials({ authorization: ALICE })
      const wire = fakeFetch(() => problem(503, { title: 'Request timeout', requestId: 'req_503' }))
      open('/', wire)
      await screen.findByText('Blueprint is not ready')
      expect(
        screen.getByText(
          'Blueprint is starting, or it is being maintained. Try again in a moment.',
        ),
      ).toBeTruthy()
      expect(screen.queryByText('Request timeout')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Account of alice' })).toBeNull()
      // No way on to a page that is not ready either.
      expect(screen.queryByRole('link', { name: /Back to the home page/ })).toBeNull()
      // The request id of the answer: a report is matched to the logs by it.
      expect(document.body.textContent).toContain('Request id: req_503')
      wire.answerWith(() => principal('alice'))
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByText(homeOf('alice'))
      cleanup()
      // With no document, as a server between the portal and the API answers: the page, and no refusal invented.
      open(
        '/',
        fakeFetch(() => new Response(null, { status: 503 })),
      )
      await screen.findByText('Blueprint is not ready')
      expect(screen.queryByText('The API refused the request')).toBeNull()
      expect(screen.queryByText(/Request id:/)).toBeNull()
    }),
  )

  test(
    'says when the API does not answer, with its address and a way to try again, and then goes on',
    failing(async () => {
      keepCredentials({ authorization: ALICE })
      const wire = fakeFetch(() => {
        throw new TypeError('Failed to fetch')
      })
      open('/', wire)
      await screen.findByText(/The API did not answer at/)
      expect(document.body.textContent).toContain(ORIGIN)
      // Titled in words, as the sign-in page titles it, and not with the name of the class of the error.
      expect(screen.getByText('The API could not be reached')).toBeTruthy()
      expect(document.body.textContent).not.toContain('ApiUnreachableError')
      expect(screen.queryByRole('button', { name: 'Account of alice' })).toBeNull()
      wire.answerWith(() => principal('alice'))
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByText(homeOf('alice'))
    }),
  )

  test(
    'does not say the API could not be reached when it answered what its document does not say',
    failing(async () => {
      // A host that answers every path with its entry page, as a static host does when `config.json` names it for the
      // API: the API is reached, and it is not there. Until the second review the panel said the API did not answer,
      // and sent whoever reads the report to look for an API that is not running or does not allow the portal.
      keepCredentials({ authorization: ALICE })
      open(
        '/',
        fakeFetch(
          () =>
            new Response('<!doctype html><title>Blueprint</title>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }),
        ),
      )
      await screen.findByText('Blueprint could not read what the API answered')
      expect(document.body.textContent).toContain(
        'The API answered 200, and not what its document says: the answer is not JSON',
      )
      expect(screen.queryByText('The API could not be reached')).toBeNull()
      expect(document.body.textContent).not.toContain('did not answer')
    }),
  )

  test(
    'says what the API answered of a page it refused, with the request id',
    failing(async () => {
      keepCredentials({ authorization: ALICE })
      open(
        '/',
        fakeFetch(() =>
          problem(500, { title: 'Internal Server Error', detail: 'It broke.', requestId: 'req_1' }),
        ),
      )
      await screen.findByText('It broke.')
      expect(document.body.textContent).toContain('Request id: req_1')
    }),
  )

  test(
    'does not call a redirection a refusal when the API sends the call elsewhere',
    failing(async () => {
      // The client follows no redirection, and the browser gives it nothing of that answer to read. Until the third
      // review the frame said "The API refused the request", with no request id.
      keepCredentials({ authorization: ALICE })
      open(
        '/',
        fakeFetch(() => opaqueredirect()),
      )
      await screen.findByText('The API sent the call elsewhere')
      expect(document.body.textContent).toContain(ORIGIN)
      expect(screen.queryByText('The API refused the request')).toBeNull()
      expect(screen.queryByText(/Request id:/)).toBeNull()
    }),
  )

  test(
    'says how long to wait when the API answers 429 to the person signed in, with the request id, and tries again by itself',
    failing(async () => {
      // ui.md, section 8: a message with the seconds to wait, then an automatic retry. Until the third review the frame
      // showed the red panel of a refusal, titled with what the API called it and with a Retry to press; the sign-in
      // page did as the section says.
      keepCredentials({ authorization: ALICE })
      const wire = fakeFetch(() =>
        problem(429, { title: 'Too Many Requests', retryAfter: '1', requestId: 'req_429' }),
      )
      const { history } = open('/', wire)
      await screen.findByText('Too many requests. This page tries again in 1 second.')
      expect(document.body.textContent).toContain('Request id: req_429')
      expect(screen.queryByText('Too Many Requests')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
      expect(wire.asked).toHaveLength(1)
      // The page asks nothing until the second is over, then goes on by itself.
      wire.answerWith(() => principal('alice'))
      await screen.findByText(homeOf('alice'), {}, { timeout: 4_000 })
      expect(wire.asked).toHaveLength(2)
      expect(history.location.href).toBe('/')
    }),
    10_000,
  )

  test(
    'waits again for each 429 the API answers, and asks no sooner',
    failing(async () => {
      keepCredentials({ authorization: ALICE })
      const wire = fakeFetch(() => problem(429, { retryAfter: '1' }))
      open('/', wire)
      await screen.findByText('Too many requests. This page tries again in 1 second.')
      // Not one call more in the second that is waited.
      await new Promise((done) => setTimeout(done, 600))
      expect(wire.asked).toHaveLength(1)
      // Two more refusals, each waited for in its turn.
      await waitFor(() => expect(wire.asked).toHaveLength(3), { timeout: 4_000 })
      expect(screen.getByText('Too many requests. This page tries again in 1 second.')).toBeTruthy()
      wire.answerWith(() => principal('alice'))
      await screen.findByText(homeOf('alice'), {}, { timeout: 4_000 })
      expect(wire.asked).toHaveLength(4)
    }),
    10_000,
  )

  test(
    'shows a 429 with no seconds to wait as a refusal with a Retry',
    failing(async () => {
      keepCredentials({ authorization: ALICE })
      open(
        '/',
        fakeFetch(() => problem(429)),
      )
      await screen.findByText('A refusal')
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
      expect(document.body.textContent).not.toContain('tries again')
    }),
  )

  test(
    'tries again by itself on a 429 alone: a 503 with Retry-After waits for Retry',
    failing(async () => {
      // ui.md, section 8 asks for the automatic retry in the row of the 429 alone. The wait the third review gave the
      // frame was armed by any refusal that carried Retry-After: a 503 with Retry-After: 1 had the page ask again
      // three times in 3.5 s, for as long as the tab stayed open, on a page that offers Retry as if nothing went on
      // by itself.
      keepCredentials({ authorization: ALICE })
      const wire = fakeFetch(() =>
        problem(503, { title: 'Service Unavailable', retryAfter: '1', requestId: 'req_503' }),
      )
      open('/', wire)
      await screen.findByText('Blueprint is not ready')
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
      // Long enough for two retries that are not to come.
      await new Promise((done) => setTimeout(done, 3_000))
      expect(wire.asked).toHaveLength(1)
      // And Retry does what it says.
      wire.answerWith(() => principal('alice'))
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByText(homeOf('alice'))
      expect(wire.asked).toHaveLength(2)
    }),
    10_000,
  )

  test(
    'and on no other refusal either: a 500 with Retry-After waits for Retry',
    failing(async () => {
      keepCredentials({ authorization: ALICE })
      const wire = fakeFetch(() =>
        problem(500, {
          title: 'Internal Server Error',
          detail: 'It broke.',
          retryAfter: '1',
          requestId: 'req_500',
        }),
      )
      open('/', wire)
      await screen.findByText('It broke.')
      await new Promise((done) => setTimeout(done, 3_000))
      expect(wire.asked).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    }),
    10_000,
  )

  test('says a page is loading, and never leaves it blank', () => {
    render(
      <MantineProvider>
        <Loading what="the document" />
      </MantineProvider>,
    )
    expect(screen.getByRole('status').textContent).toBe('Loading the document…')
  })
})

describe('starting the portal', () => {
  /** What the tests started, ended and taken off the page when each is over. */
  const started: { readonly root: Root; readonly container: HTMLElement }[] = []
  afterEach(() => {
    // `start` makes a root of its own, which the testing library does not know. Ended here, or it goes on
    // listening to the history of the window, which the router of the next test moves.
    for (const { root, container } of started.splice(0)) {
      act(() => root.unmount())
      container.remove()
    }
  })

  /** Starts the portal where the entry page has its placeholder, as `main.tsx` does. */
  async function startAtThePlaceholder(prepared: Prepared): Promise<HTMLElement> {
    const container = document.createElement('div')
    container.innerHTML = '<h1>Blueprint</h1><p>Loading…</p>'
    document.body.append(container)
    const root = await act(async () => start(container, prepared))
    started.push({ root, container })
    return container
  }

  test('draws the application where the entry page has its placeholder', async () => {
    clearCredentials()
    const prepared = await preparePortal({
      origin: PAGE,
      fetch: fakeFetch(() => Response.json(CONFIG), PAGE).fetch,
    })
    expect(prepared.kind).toBe('app')
    const container = await startAtThePlaceholder(prepared)
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
    // The placeholder is gone: the page holds what was drawn, and that alone.
    expect(container.textContent).not.toContain('Loading…')
    expect(screen.getAllByRole('form', { name: 'Sign in' })).toHaveLength(1)
  })

  test('draws the application with the person the tab already knows, whom the API answers for', async () => {
    keepCredentials({ authorization: ALICE })
    // The window of the tests is at no address, which is the page that says there is none: Home is where this starts.
    atAddress(`${PAGE}/`)
    // The configuration, then the API: who the person is, and the collections and the lists that the frame and Home ask for.
    const wire = fakeFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/config.json') return Response.json(CONFIG)
      if (path === '/v1/collections') return Response.json({ collections: [] })
      if (path === '/v1/documents') {
        return Response.json({ documents: [], next_cursor: null, count: 0 })
      }
      return principal('alice')
    })
    const prepared = await preparePortal({ origin: PAGE, fetch: wire.fetch })
    const container = await startAtThePlaceholder(prepared)
    // The configuration, then who the API takes the signed-in person for, with what the tab kept; then, as the frame
    // and Home are drawn, the collections of the navigation and the lists of Home, with the credentials as well.
    await waitFor(() => expect(wire.asked.length).toBeGreaterThanOrEqual(6))
    const asked = wire.asked.map((asked) => [
      new URL(asked.url).pathname,
      asked.headers.authorization,
    ])
    expect(asked.slice(0, 2)).toEqual([
      ['/config.json', undefined],
      ['/v1/whoami', ALICE],
    ])
    expect(asked.slice(1).every(([, authorization]) => authorization === ALICE)).toBe(true)
    expect(screen.getAllByLabelText('Account of alice')).toHaveLength(1)
    expect(container.querySelector('[aria-label="Account of alice"]')).not.toBeNull()
  })

  test('draws why it cannot start when the configuration is missing, with the address it looked at', async () => {
    const wire = fakeFetch(() => new Response('Not Found', { status: 404 }), PAGE)
    const prepared = await preparePortal({ origin: PAGE, fetch: wire.fetch })
    expect(prepared).toEqual({
      kind: 'not-configured',
      read: {
        ok: false,
        problem: 'missing',
        lookedAt: `${PAGE}/config.json`,
        said: 'the file answered 404',
      },
    })
    if (prepared.kind === 'app') throw new Error('prepared an application without a configuration')
    const container = await startAtThePlaceholder(prepared)
    expect(container.textContent).toContain('Blueprint cannot start')
    expect(container.textContent).toContain(`${PAGE}/config.json`)
    expect(container.textContent).toContain('the file answered 404')
    expect(container.querySelector('form')).toBeNull()
  })

  test("reads the configuration at the page's own origin, and nowhere else", async () => {
    const wire = fakeFetch(() => Response.json({ apiBaseUrl: '' }), PAGE)
    const prepared = await preparePortal({ origin: PAGE, fetch: wire.fetch })
    // Asked for at the page's own origin: the address of the file, resolved as a browser would.
    expect(wire.asked.map((asked) => asked.url)).toEqual([`${PAGE}/config.json`])
    expect(prepared).toMatchObject({
      kind: 'app',
      router: { options: { context: { config: { apiBaseUrl: '', apiOrigin: PAGE } } } },
    })
  })
})
