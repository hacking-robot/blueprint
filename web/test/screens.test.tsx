import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { ListedDocument } from '../src/api/client'
import { atAddress, registerDom } from './helpers/dom'
import { type FakeFetch, fakeFetch, principal, problem } from './helpers/fake-fetch'
import {
  aCollection,
  aDocument,
  aJob,
  aList,
  aVersion,
  folders,
  IDs,
  MARKDOWN,
  theLinks,
  WHEN,
} from './helpers/fixtures'
import { itemNamed, itemsOfMenu, leaveMenu, openMenu } from './helpers/menus'
import { writeRouteTree } from './helpers/route-tree'
import { noWays, takeThePageDown, theServices } from './helpers/services'

// The DOM, then the route tree as the plugin of Vite writes it, then what reads the window.
registerDom()
await writeRouteTree()
const { createMemoryHistory } = await import('@tanstack/react-router')
const { act, cleanup, configure, fireEvent, render, screen, waitFor, within } = await import(
  '@testing-library/react'
)
// An element not found is said without the page: a page drawn with Mantine is thousands of lines, and `until` says the page as text.
configure({ getElementError: (message) => new Error(message ?? 'No element found.') })
const { App } = await import('../src/App')
const { createApiClient } = await import('../src/api/client')
const { clearCredentials, keepCredentials, readCredentials } = await import('../src/credentials')
const { keepPins, pinsKept } = await import('../src/pins')
const { KEPT, keep, kept } = await import('../src/keep')
const { NO_GROUPS_OPEN } = await import('../src/components/Navigation')
const { createPortalRouter } = await import('../src/router')

/** What React and the router said to the console, as text: a test that waits for what never came says it. */
const said: string[] = []
for (const level of ['error', 'warn'] as const) {
  const was = console[level]
  console[level] = (...args: unknown[]) => {
    said.push(
      args
        .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg)))
        .join(' ')
        .slice(0, 400),
    )
    was(...args)
  }
}

const ORIGIN = 'https://api.example'
const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='
const CONFIG = { apiBaseUrl: ORIGIN, apiOrigin: ORIGIN }

/** What the API answers, by the path of what is asked for. A test changes what it needs. */
type Answers = Record<string, (request: Request) => Response | Promise<Response>>

const checkout = aCollection()
const ledger = aCollection({
  id: '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7b',
  slug: 'ledger',
  name: 'Ledger',
})
const psd2 = aCollection({
  id: '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7c',
  kind: 'initiative',
  slug: 'psd2',
  name: 'PSD2',
})
const kafka = aCollection({
  id: '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7d',
  kind: 'infrastructure',
  slug: 'kafka',
  name: 'Kafka',
  status: 'archived',
})

const prd = aDocument({ owners: ['payments-platform', 'alice'], reviewers: ['alice'] })
const adr = aDocument({
  id: IDs.adr,
  title: 'Use outbox for events',
  type: 'adr',
  status: 'approved',
  path: 'applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
  updated_at: '2026-11-25T10:00:00.000Z',
  reviewers: [],
})
const deploy = aDocument({
  id: IDs.deploy,
  title: 'Deploy checkout',
  type: 'runbook',
  status: 'approved',
  stage: 'implemented',
  path: 'applications/checkout/runbooks/deploy-checkout.md',
  updated_at: '2026-11-18T10:00:00.000Z',
  reviewers: [],
  owners: ['ops'],
})
const container = aDocument({
  id: '01a228c4-0000-7000-8000-000000000004',
  title: 'Checkout: container view',
  type: 'architecture',
  status: 'approved',
  path: 'applications/checkout/architecture/container.md',
  updated_at: '2026-11-15T10:00:00.000Z',
  reviewers: [],
})
const restart = aDocument({
  id: IDs.flow,
  title: 'Restart Kafka',
  type: 'runbook',
  path: 'infrastructure/kafka/runbooks/restart.md',
  updated_at: '2026-11-30T10:00:00.000Z',
  reviewers: ['bob'],
  owners: ['alice'],
})
/** The same documents as a list answers them: a document that is not deleted. */
const live: ListedDocument[] = [prd, adr, deploy, container, restart].map((document) => ({
  ...document,
  deleted_at: null,
}))

/** The answer of the API for one document, as its document gives it. */
const one = (document: unknown): Response => Response.json({ document })

/** The listing of the documents as the screens ask for it: two pages where there are more than three. */
function listing(request: Request): Response {
  const query = new URL(request.url).searchParams
  // What needs a person (ui.md, section 6.1): the documents in review, all of them. The listing has no filter by
  // reviewer, so Home chooses those that wait for the person.
  if (query.get('status') === 'in-review' && query.get('collection') === null) {
    return Response.json(aList(live.filter((document) => document.header.status === 'in-review')))
  }
  const collection = query.get('collection')
  if (collection === null) return Response.json(aList(live.slice(0, 3), { count: live.length }))
  if (query.get('limit') === '1') return Response.json(aList([], { count: 24 }))
  const types = query.getAll('type')
  const statuses = query.getAll('status')
  const path = query.get('path')
  const kept = live.filter(
    (document) =>
      document.collection === collection &&
      (types.length === 0 || types.includes(document.header.type)) &&
      (statuses.length === 0 || statuses.includes(document.header.status)) &&
      (path === null || document.path.startsWith(`${path}/`)),
  )
  // The four of the checkout collection answer to no filter, in three and one: the cursor names where the first ends,
  // and the page after it is the last.
  const more = kept.length > 3 && query.get('cursor') === null
  const page = query.get('cursor') === null ? kept.slice(0, 3) : kept.slice(3)
  return Response.json(aList(page, { count: kept.length, ...(more ? { next: 'after-3' } : {}) }))
}

/** The content of a document in Markdown: the article of the fixtures, with its links resolved as the service answers them. */
const content = (request: Request): Response =>
  new URL(request.url).searchParams.get('links') === 'resolved'
    ? new Response(MARKDOWN)
    : new Response('the file')

/** The API for a test: an instance with four collections and four documents, and what a test changes. */
function anApi(changes: Answers = {}): FakeFetch {
  const answers: Answers = {
    '/v1/whoami': () => principal('alice'),
    '/v1/collections': (request) => {
      // The list of a kind is asked for by the segment of the kind (`applications`), and a collection says `application`.
      const kind = new URL(request.url).searchParams.get('kind')
      const all = [checkout, ledger, psd2, kafka]
      return Response.json({
        collections:
          kind === null ? all : all.filter((one) => `${one.kind}s` === kind || one.kind === kind),
      })
    },
    '/v1/collections/applications/checkout': () => Response.json({ collection: checkout }),
    '/v1/collections/applications/ledger': () => Response.json({ collection: ledger }),
    '/v1/documents': listing,
    '/v1/documents/folders': (request) => {
      const path = new URL(request.url).searchParams.get('path')
      if (path === null) {
        return Response.json(folders('applications/checkout', [['applications/checkout/prd', 1]]))
      }
      if (path === 'applications/checkout/prd') return Response.json(folders(path, []))
      return Response.json(folders(path, [['applications/checkout/prd/arch', 1]]))
    },
    [`/v1/documents/${IDs.prd}`]: () => one(prd),
    [`/v1/documents/${IDs.prd}/content`]: content,
    [`/v1/documents/${IDs.adr}/content`]: content,
    [`/v1/documents/${IDs.prd}/versions/2`]: () => Response.json({ version: aVersion(2) }),
    [`/v1/documents/${IDs.prd}/versions/2/content`]: () =>
      new Response('# Revision 2\n\nOld text.\n'),
    [`/v1/documents/${IDs.prd}/links`]: () => Response.json(theLinks()),
    [`/v1/documents/${IDs.prd}/assets`]: () => Response.json({ document_id: IDs.prd, assets: [] }),
    // The references of the tests name the PRD.
    '/v1/resolve': () => Response.json({ document: prd, resolved_by: 'path' }),
    ...changes,
  }
  return fakeFetch((request) => {
    const { pathname } = new URL(request.url)
    const answer = answers[pathname]
    return answer === undefined
      ? problem(404, { title: 'Not Found', detail: `There is nothing at ${pathname}.` })
      : answer(request)
  })
}

/** Opens the portal at an address, as a browser would, with a history in memory, signed in as alice. */
function open(at: string, wire: FakeFetch) {
  said.length = 0
  keepCredentials({ authorization: ALICE })
  const history = createMemoryHistory({ initialEntries: [at] })
  const router = createPortalRouter({
    context: {
      api: createApiClient({
        apiOrigin: ORIGIN,
        authorization: () => readCredentials()?.authorization,
        fetch: wire.fetch,
      }),
      config: CONFIG,
      articles: theServices(noWays()),
    },
    history,
  })
  render(<App router={router} />)
  return { router, history }
}

/**
 * What was asked of the API: the method, the path and the query, in order,
 * without the collections the frame asks for on its own (`GET /v1/collections`,
 * which Home asks for as well: both are left out here).
 */
function callsOf(wire: FakeFetch): string[] {
  return wire.asked
    .map((asked) => new URL(asked.url))
    .filter((url) => url.pathname !== '/v1/collections')
    .map((url) => `GET ${url.pathname}${url.search}`)
}

/**
 * A test in which a page fails. React and the router write the error that an
 * error boundary caught to the console, with its stack; the test asks for
 * the error, so those reports are kept from the output.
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

/**
 * Why a wait ended without what it waited for: the page as text, and what the
 * console said. (The library of testing prints the whole page otherwise, and
 * a page drawn with Mantine is thousands of lines.)
 */
async function until<T>(run: () => Promise<T>): Promise<T> {
  // Longer than the library's second: a page that tries again by itself waits one (ui.md, section 8), and a route
  // offers its skeleton after another.
  const deadline = performance.now() + 7_000
  for (;;) {
    try {
      return await run()
    } catch (error) {
      if (performance.now() >= deadline) {
        throw new Error(
          `${(error as Error).message.split('\n')[0]}\nThe page shows:\n${shown()}\nThe console said:\n${said.join('\n') || 'nothing'}`,
        )
      }
      await Bun.sleep(20)
    }
  }
}

/** Whether something is in the page, said as a boolean: an expectation on an element that fails prints it whole. */
const there = (node: unknown): boolean => node !== null && node !== undefined

/** The page as text: what Mantine wrote as style is left out, and the headings are named. */
function shown(): string {
  const clone = document.body.cloneNode(true) as HTMLElement
  for (const style of clone.querySelectorAll('style')) style.remove()
  const text = (clone.textContent ?? '').replace(/\s+/g, ' ').slice(0, 1_800)
  const headings = [...document.body.querySelectorAll('h1, h2')]
    .map((heading) => `${heading.tagName}: ${heading.textContent}`)
    .join(' | ')
  return `${text}\nThe headings: ${headings || 'none'}`
}

/** Home greets the person by the hour of the day: the greeting is not what a test waits for, the name is. */
const homeOf = (name: string): RegExp => new RegExp(`^Good (morning|afternoon|evening), ${name}$`)
const greeting = () => until(() => screen.findByText(homeOf('alice')))

/**
 * The width of the window of the tests, as a browser's: what a page shows follows it, by the rules of the style
 * sheet for a width (measured on 2026-12-06 with happy-dom 21.0.4: a page drawn at a width shows what that width
 * shows; a page already drawn does not change when the width does). 1024 by default: a laptop, where the rail of a
 * document is a button, and the navigation is hidden from the top bar.
 */
async function setWidth(width: number): Promise<void> {
  const { happyDOM } = window as unknown as {
    happyDOM: { setViewport: (size: { width: number; height: number }) => Promise<void> }
  }
  await act(async () => {
    await happyDOM.setViewport({ width, height: 800 })
  })
}

/** The state of the side navigation as it starts: shown, every group closed. */
const START = { collapsed: false, open: { ...NO_GROUPS_OPEN } }

/**
 * What the page asked to be scrolled to, in order: the ids of the parts. The
 * DOM of the tests lays nothing out, so `scrollIntoView` is a record here.
 */
function recordedScrolls() {
  const scrolled: string[] = []
  const was = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = function (this: Element): void {
    scrolled.push(this.id)
  }
  return { scrolled, restore: () => (Element.prototype.scrollIntoView = was) }
}

/** A test knows the frame is drawn by the account of the person. */
const signedIn = () => until(() => screen.findByRole('button', { name: 'Account of alice' }))

afterAll(takeThePageDown)
afterEach(async () => {
  cleanup()
  clearCredentials()
  // What a test pinned is not kept for the next.
  keepPins([])
  // Nor the state of the navigation.
  keep(KEPT.navigation, START) // The window is 1024 px wide again for the next test, where a page is drawn as on a laptop.
  await setWidth(1024)
})

describe('Home (ui.md, section 6.1)', () => {
  test('does not hold its two lists on one line: where two do not fit, they stand one under the other', async () => {
    // Found by hand on 2026-12-06, at 390 px: held on one line, each list was 150 px wide and broke the titles of
    // its documents letter by letter. The least width of a list is in the style of `.bp-home-columns`; what is held
    // here is that nothing holds the two together.
    open('/', anApi())
    await greeting()
    expect(
      (document.querySelector('.bp-home-columns') as HTMLElement | null)?.style.flexWrap,
    ).not.toBe('nowrap')
  })
  test('greets by the hour of the day', async () => {
    const { greeting } = await import('../src/routes/index')
    expect([0, 4, 5, 11, 12, 17, 18, 23].map((hour) => greeting(hour))).toEqual([
      'Good evening',
      'Good evening',
      'Good morning',
      'Good morning',
      'Good afternoon',
      'Good afternoon',
      'Good evening',
      'Good evening',
    ])
  })
  test('greets the person, shows what needs them and what was updated lately, and the collections they pinned', async () => {
    const wire = anApi()
    open('/', wire)
    await greeting()
    // In review for you: the documents in review that wait for alice alone.
    const needs = screen.getByText('In review for you').closest('.bp-panel') as HTMLElement
    expect(needs.querySelector('p + p')?.textContent).toBe('1')
    expect(needs.querySelectorAll('li')).toHaveLength(1)
    expect(needs.querySelector(`a[href="/d/${IDs.prd}"]`)?.textContent).toBe(
      'Checkout v2: asynchronous payment reconciliation',
    )
    // The name of its collection leads to the collection, and the state is a badge.
    expect(needs.querySelector('a[href="/c/applications/checkout"]')?.textContent).toBe('Checkout')
    expect(there(needs.querySelector('[data-status="in-review"]'))).toBe(true)
    // Recently updated: the documents most recently updated, with their collection and time.
    const recent = screen.getByText('Recently updated').closest('.bp-panel') as HTMLElement
    expect(recent.querySelectorAll('li')).toHaveLength(3)
    expect(there(screen.getByText('Pinned:'))).toBe(true)
    expect(there(screen.getByText('No collection pinned yet.'))).toBe(true)
    await signedIn()
    expect(callsOf(wire)).toEqual([
      'GET /v1/whoami',
      'GET /v1/documents?status=in-review&limit=100',
      'GET /v1/documents?sort=updated%3Adesc&limit=10&count=true',
    ])
  })

  test('a document that waits for the person as its reviewer is on the list, though somebody else owns it; and the listing is read page after page', async () => {
    // Found in the first review of P4 (2026-12-06): Home asked the API for the documents in review that the person
    // owns, and a document that named them its reviewer, and that somebody else owned, was not on their Home, as ui.md,
    // section 6.1 says it is.
    const inReview = [
      aDocument({
        id: '01a228c4-0000-7000-8000-000000000005',
        title: 'Ledger: close the month',
        path: 'initiative/ledger/prd/ledger-close.md',
        owners: ['finance'],
        reviewers: ['alice'],
      }),
      aDocument({
        id: '01a228c4-0000-7000-8000-000000000006',
        title: 'Kafka: upgrade the cluster',
        type: 'runbook',
        path: 'infrastructure/kafka/runbooks/upgrade.md',
        owners: ['ops'],
        reviewers: ['bob'],
      }),
      aDocument({
        id: '01a228c4-0000-7000-8000-000000000007',
        title: 'Ledger: run the backup',
        type: 'runbook',
        path: 'initiative/ledger/runbooks/backup.md',
        owners: ['alice'],
        reviewers: [],
      }),
    ].map((document) => ({ ...document, deleted_at: null }))
    const wire = anApi({
      '/v1/documents': (request) => {
        const query = new URL(request.url).searchParams
        if (query.get('status') !== 'in-review' || query.get('collection') !== null) {
          return listing(request)
        }
        // In two pages: the second is asked for by the cursor of the first.
        return Response.json(
          aList(query.get('cursor') === null ? inReview.slice(0, 2) : inReview.slice(2), {
            count: 3,
            ...(query.get('cursor') === null ? { next: 'after-2' } : {}),
          }),
        )
      },
    })
    open('/', wire)
    await greeting()
    const needs = screen.getByText('In review for you').closest('.bp-panel') as HTMLElement
    expect(needs.querySelector('p + p')?.textContent).toBe('2')
    expect([...needs.querySelectorAll('.bp-row-title')].map((link) => link.textContent)).toEqual([
      'Ledger: close the month',
      'Ledger: run the backup',
    ])
    await signedIn()
    expect(callsOf(wire)).toContain('GET /v1/documents?status=in-review&limit=100')
    expect(callsOf(wire)).toContain('GET /v1/documents?status=in-review&limit=100&cursor=after-2')
  })

  test('the documents in review are read page after page until the listing ends, and no further than a bound', async () => {
    const { documentsInReview, IN_REVIEW_READ } = await import('../src/routes/index')
    const many = Array.from({ length: 102 }, (_, at) => ({
      ...prd,
      id: `01a228c4-0000-7000-8000-${String(at).padStart(12, '0')}`,
      deleted_at: null,
    }))
    let endless = false
    const cursors: (string | undefined)[] = []
    const api = {
      listDocuments: async (query: { cursor?: string | undefined }) => {
        cursors.push(query.cursor)
        // A first page of a hundred and a cursor, then two and the end; and, when it never ends, a cursor for ever.
        if (endless) return aList(many.slice(0, 100), { next: `after-${cursors.length}` })
        return aList(query.cursor === undefined ? many.slice(0, 100) : many.slice(100), {
          ...(query.cursor === undefined ? { next: 'after-100' } : {}),
        })
      },
    }
    expect((await documentsInReview(api)).map((document) => document.id)).toEqual(
      many.map((document) => document.id),
    )
    expect(cursors).toEqual([undefined, 'after-100'])
    // A listing that never ends is not read for ever: a bound, beyond which a document in review is not on Home.
    endless = true
    cursors.length = 0
    expect(await documentsInReview(api)).toHaveLength(IN_REVIEW_READ)
    expect(cursors).toHaveLength(IN_REVIEW_READ / 100)
  })

  test('nothing waits for the person', async () => {
    open(
      '/',
      anApi({
        '/v1/documents': (request) => {
          const query = new URL(request.url).searchParams
          return query.get('status') === 'in-review' && query.get('collection') === null
            ? Response.json(aList([], { count: 0 }))
            : listing(request)
        },
      }),
    )
    await greeting()
    expect(there(screen.getByText('Nothing is waiting for you.'))).toBe(true)
  })

  test('a collection is pinned and unpinned, and the browser keeps it', async () => {
    open('/', anApi())
    await greeting()
    // Grouped as the side navigation groups them, by name in a group.
    const items = await openMenu(screen.getByRole('button', { name: 'Pin a collection' }), 4)
    expect(items.map((item) => item.textContent)).toEqual([
      'Initiatives › PSD2',
      'Applications › Checkout',
      'Applications › Ledger',
      'Infrastructure › Kafka',
    ])
    fireEvent.click(itemNamed(items, 'Applications › Checkout'))
    // The collections the rows name link to it as well: the pin is looked for where the pins are.
    const pinTo = (slug: string) => document.querySelector(`.bp-pins a[href$="/${slug}"]`)
    await waitFor(() => expect(pinTo('checkout')?.textContent).toBe('Applications › Checkout'))
    // Pinned: no longer among those to pin.
    expect(
      (await openMenu(screen.getByRole('button', { name: 'Pin a collection' }), 3)).length,
    ).toBe(3)
    await leaveMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Unpin Checkout' }))
    await screen.findByText('No collection pinned yet.')
    expect(pinsKept()).toEqual([])
    fireEvent.click(
      itemNamed(
        await openMenu(screen.getByRole('button', { name: 'Pin a collection' }), 4),
        'Applications › Ledger',
      ),
    )
    await waitFor(() => expect(pinTo('ledger')?.textContent).toBe('Applications › Ledger'))
    expect(pinsKept()).toEqual(['applications/ledger'])
  })

  test('a pin the browser kept for a collection the API no longer gives is written as its address', async () => {
    keepPins(['infrastructure/gone'])
    open('/', anApi())
    await greeting()
    expect(there(screen.getByText('infrastructure/gone'))).toBe(true)
    expect(there(screen.getByRole('button', { name: 'Unpin infrastructure/gone' }))).toBe(true)
  })

  test('an instance with no document shows the three steps that begin', async () => {
    open(
      '/',
      anApi({
        '/v1/documents': () => Response.json(aList([], { count: 0 })),
      }),
    )
    await greeting()
    expect([...document.querySelectorAll('.bp-steps li')].map((step) => step.textContent)).toEqual([
      'Create a collection',
      'Create a document',
      'Invite a colleague',
    ])
    expect(there(screen.getByText(/The buttons for these steps come with the next screens/))).toBe(
      true,
    )
  })
})

describe('the collections of a kind (ui.md, section 12)', () => {
  test('the collections of a kind as cards, by name, with what is known of each', async () => {
    const wire = anApi()
    open('/c/applications', wire)
    await screen.findByRole('heading', { name: 'Applications', level: 1 })
    expect(there(screen.getByText('2 collections'))).toBe(true)
    const cards = [...document.querySelectorAll('.bp-kind-card')]
    expect(cards.map((card) => card.querySelector('a')?.getAttribute('href'))).toEqual([
      '/c/applications/checkout',
      '/c/applications/ledger',
    ])
    expect(cards[0]?.textContent).toContain(
      'The checkout service and its contracts with ledger, pricing and the message bus.',
    )
    await signedIn()
    expect(callsOf(wire).filter((call) => !call.startsWith('GET /v1/collections?'))).toEqual([
      'GET /v1/whoami',
    ])
    expect(
      wire.asked.some((asked) => asked.url === `${ORIGIN}/v1/collections?kind=applications`),
    ).toBe(true)
  })
  test('an archived collection is greyed out', async () => {
    open('/c/infrastructure', anApi())
    await screen.findByRole('heading', { name: 'Infrastructure', level: 1 })
    const card = document.querySelector('.bp-kind-card')
    expect(card?.hasAttribute('data-archived')).toBe(true)
    expect(card?.textContent).toContain('archived')
  })
  test('a kind with no collection says so', async () => {
    open('/c/initiatives', anApi({ '/v1/collections': () => Response.json({ collections: [] }) }))
    await screen.findByText('No collection yet.')
    expect(there(screen.getByText(/A collection is created in Admin/))).toBe(true)
  })
  test('a kind the portal does not know is no page', async () => {
    open('/c/teams', anApi())
    await screen.findByText('There is no page at this address')
    expect(there(screen.queryByRole('heading', { name: 'Teams', level: 1 }))).toBe(false)
  })
})

describe('the page of a collection (ui.md, section 6.3)', () => {
  const AT = '/c/applications/checkout'
  const thePage = () => until(() => screen.findByRole('heading', { name: 'Checkout', level: 1 }))
  test('its name, its description, its owners and the number of its live documents; its documents in a table', async () => {
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    expect(
      there(
        screen.getByText(
          'The checkout service and its contracts with ledger, pricing and the message bus.',
        ),
      ),
    ).toBe(true)
    expect(document.body.textContent).toContain('owners: payments-platform · 24 documents')
    expect(screen.getByRole('tab', { name: 'Documents' }).getAttribute('aria-selected')).toBe(
      'true',
    )
    const titles = [...document.querySelectorAll('[data-document-id]')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])
    expect(titles).toEqual([
      ['Checkout v2: asynchronous payment reconciliation', `/d/${IDs.prd}`],
      ['Use outbox for events', `/d/${IDs.adr}`],
      ['Deploy checkout', `/d/${IDs.deploy}`],
    ])
    expect(there(screen.getByRole('button', { name: 'Load more' }))).toBe(true)
    await signedIn()
    expect(callsOf(wire)).toEqual([
      'GET /v1/whoami',
      'GET /v1/collections/applications/checkout',
      'GET /v1/documents?collection=applications%2Fcheckout&status=draft&status=in-review&status=approved&limit=25&count=true',
      'GET /v1/documents/folders?collection=applications%2Fcheckout',
      'GET /v1/documents?collection=applications%2Fcheckout&limit=1&count=true',
    ])
    expect(history.location.href).toBe(AT)
  })
  test('"Load more" asks for the page after the cursor, and ends with it', async () => {
    const wire = anApi()
    open(AT, wire)
    await thePage()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(document.querySelectorAll('[data-document-id]')).toHaveLength(4))
    // The page after the cursor was the last: nothing more to load.
    expect(there(screen.queryByRole('button', { name: 'Load more' }))).toBe(false)
    expect(callsOf(wire).at(-1)).toBe(
      'GET /v1/documents?collection=applications%2Fcheckout&status=draft&status=in-review&status=approved&limit=25&cursor=after-3',
    )
  })
  test('the title of a document opens it', async () => {
    const wire = anApi({ [`/v1/documents/${IDs.adr}`]: () => one(adr) })
    const { history } = open(AT, wire)
    await thePage()
    fireEvent.click(document.querySelector(`[data-document-id="${IDs.adr}"]`) as HTMLElement)
    await waitFor(() => expect(history.location.pathname).toBe(`/d/${IDs.adr}`))
    await until(() => screen.findByRole('heading', { name: 'Use outbox for events', level: 1 }))
  })
  test('a filter is kept in the address, and the listing follows it', async () => {
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    const types = await openMenu(screen.getByRole('button', { name: 'Type filter' }), 6)
    fireEvent.click(itemNamed(types, 'adr'))
    await waitFor(() => expect(history.location.search).toBe('?type=adr'))
    await waitFor(() => expect(document.querySelectorAll('[data-document-id]')).toHaveLength(1))
    expect(there(screen.getByRole('button', { name: 'Type filter: adr' }))).toBe(true)
    expect(callsOf(wire).at(-3)).toBe(
      'GET /v1/documents?collection=applications%2Fcheckout&type=adr&status=draft&status=in-review&status=approved&limit=25&count=true',
    )
    // Taken off again: the address holds nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Type filter' }))
    await waitFor(() => expect(history.location.search).toBe(''))
    await waitFor(() => expect(document.querySelectorAll('[data-document-id]')).toHaveLength(3))
  })
  test('the menu of a filter stays open while the listing follows a choice, that more than one value be chosen', async () => {
    // Found by hand on 2026-12-06, in Chrome: the table was drawn anew for each first page, the menu of the filter
    // with it, so the menu closed on the first choice, and with the keyboard the focus fell back to the page.
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    const trigger = screen.getByRole('button', { name: 'Type filter' })
    await openMenu(trigger, 6)
    fireEvent.click(itemNamed(await itemsOfMenu(trigger, 6), 'adr'))
    await waitFor(() => expect(history.location.search).toBe('?type=adr'))
    // The listing has followed: the page for that filter stands, with its first choice marked in the menu.
    await waitFor(() => expect(document.querySelectorAll('[data-document-id]')).toHaveLength(1))
    const after = await itemsOfMenu(screen.getByRole('button', { name: 'Type filter: adr' }), 6)
    expect(after.map((item) => item.textContent)).toContain('adr (chosen)')
    fireEvent.click(itemNamed(after, 'runbook'))
    await waitFor(() => expect(history.location.search).toBe('?type=adr%2Crunbook'))
    await waitFor(() =>
      expect(callsOf(wire).at(-3)).toBe(
        'GET /v1/documents?collection=applications%2Fcheckout&type=adr&type=runbook&status=draft&status=in-review&status=approved&limit=25&count=true',
      ),
    )
  })
  test('the chip of the active documents, and the order, are kept in the address as well', async () => {
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Active documents filter' }))
    await waitFor(() => expect(history.location.search).toBe('?active=false'))
    await waitFor(() =>
      expect(callsOf(wire).at(-3)).toBe(
        'GET /v1/documents?collection=applications%2Fcheckout&limit=25&count=true',
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Title' }))
    await waitFor(() => expect(history.location.search).toBe('?active=false&sort=title%3Aasc'))
    const header = [...document.querySelectorAll('th')].find((th) => th.textContent === 'Title')
    expect(header?.getAttribute('aria-sort')).toBe('ascending')
  })
  test('no document matches the filters: a Reset that keeps the folder and the order', async () => {
    const wire = anApi()
    const { history } = open(
      `${AT}?type=rfc&path=applications%2Fcheckout%2Fprd&sort=title%3Aasc`,
      wire,
    )
    await thePage()
    await screen.findByText('No document matches these filters.')
    expect(there(screen.getByText('0 matches'))).toBe(true)
    expect(there(screen.getByRole('button', { name: 'Clear the folder filter' }))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() =>
      expect(history.location.search).toBe('?path=applications%2Fcheckout%2Fprd&sort=title%3Aasc'),
    )
  })
  test('a collection with no document yet', async () => {
    open(AT, anApi({ '/v1/documents': () => Response.json(aList([], { count: 0 })) }))
    await thePage()
    await screen.findByText('No documents yet.')
    expect(there(screen.getByText(/The button to create one comes with the next screens/))).toBe(
      true,
    )
  })
  test('the folders as a tree: selecting one keeps it in the address, and filters the table', async () => {
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    fireEvent.click(screen.getByRole('tab', { name: 'Folders' }))
    await screen.findByRole('tree', { name: 'Folders' })
    const prd = screen.getByRole('treeitem', { name: 'prd 1' })
    expect(prd.getAttribute('aria-level')).toBe('2')
    fireEvent.click(prd)
    await waitFor(() => expect(history.location.search).toBe('?path=applications%2Fcheckout%2Fprd'))
    // The Documents tab shows the documents in the folder.
    expect(screen.getByRole('tab', { name: 'Documents' }).getAttribute('aria-selected')).toBe(
      'true',
    )
    await screen.findByRole('button', { name: 'Clear the folder filter' })
    await waitFor(() => expect(document.querySelectorAll('[data-document-id]')).toHaveLength(1))
    expect(
      callsOf(wire).some((call) =>
        call.startsWith(
          'GET /v1/documents/folders?collection=applications%2Fcheckout&path=applications%2Fcheckout%2Fprd',
        ),
      ),
    ).toBe(true)
  })
  test('the About tab: the fields of the collection', async () => {
    open(AT, anApi())
    await thePage()
    fireEvent.click(screen.getByRole('tab', { name: 'About' }))
    await screen.findByRole('table')
    const rows = [...document.querySelectorAll('.bp-about tr')].map((row) =>
      [...row.querySelectorAll('td, th')].map((cell) => cell.textContent),
    )
    expect(rows).toEqual([
      ['Field', 'Value'],
      ['Kind', 'application'],
      ['Slug', 'checkout'],
      ['Name', 'Checkout'],
      [
        'Description',
        'The checkout service and its contracts with ledger, pricing and the message bus.',
      ],
      ['Owners', 'payments-platform'],
      ['Default classification', 'None'],
      ['Labels', 'None'],
      ['Status', 'active'],
      ['Created', '20 November 2026'],
      ['Updated', '28 November 2026'],
    ])
  })
  test('an archived collection shows a banner; a collection is pinned from its page', async () => {
    const archived = aCollection({
      status: 'archived',
      description: null,
      labels: { team: 'payments' },
    })
    open(
      AT,
      anApi({
        '/v1/collections/applications/checkout': () => Response.json({ collection: archived }),
      }),
    )
    await thePage()
    await screen.findByText('This collection is archived')
    expect(there(screen.getByText(/It was archived on 28 November 2026/))).toBe(true)
    expect(there(screen.queryByRole('button', { name: /New document/ }))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Pin on Home' }))
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Pinned on Home' }).getAttribute('aria-pressed'),
      ).toBe('true'),
    )
    expect(pinsKept()).toEqual(['applications/checkout'])
    fireEvent.click(screen.getByRole('button', { name: 'Pinned on Home' }))
    await waitFor(() =>
      expect(there(screen.getByRole('button', { name: 'Pin on Home' }))).toBe(true),
    )
    expect(pinsKept()).toEqual([])
  })
  test('a collection the API does not know is no page', async () => {
    open('/c/applications/nothing', anApi())
    await screen.findByText('There is no page at this address')
  })
  test('a stage is chosen and cleared: the address, then the listing, follow', async () => {
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    const stages = await openMenu(screen.getByRole('button', { name: 'Stage filter' }), 5)
    fireEvent.click(itemNamed(stages, 'implemented'))
    await waitFor(() => expect(history.location.search).toBe('?stage=implemented'))
    await screen.findByRole('button', { name: 'Stage filter: implemented' })
    await waitFor(() =>
      expect(callsOf(wire).at(-3)).toBe(
        'GET /v1/documents?collection=applications%2Fcheckout&status=draft&status=in-review&status=approved&stage=implemented&limit=25&count=true',
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Stage filter' }))
    await waitFor(() => expect(history.location.search).toBe(''))
    expect(there(screen.queryByRole('button', { name: 'Stage filter: implemented' }))).toBe(false)
  })
  test('followed from a document, a collection that is no more is no page: not a page that loads for ever', async () => {
    // Measured on 2026-12-06 with TanStack Router 1.170.46: with the page of "no page" on the root route alone, a
    // not-found was lost on a change of page. The route was settled as a success without its data, and the page
    // stayed on its skeleton. Each route declares the page (`NotFoundPage`), and it is shown.
    const wire = anApi({
      '/v1/collections/applications/checkout': () => problem(404, { title: 'Not Found' }),
    })
    const { history } = open(`/d/${IDs.prd}`, wire)
    await waitFor(() =>
      expect(there(document.querySelector('.bp-crumbs a[href="/c/applications/checkout"]'))).toBe(
        true,
      ),
    )
    fireEvent.click(
      document.querySelector('.bp-crumbs a[href="/c/applications/checkout"]') as HTMLElement,
    )
    await screen.findByText('There is no page at this address')
    // Inside the frame, from where the person goes on.
    await signedIn()
    expect(history.location.pathname).toBe(AT)
  })
  test('an address written by hand is read as it is written: `false` is a value, and a folder may be named with digits', async () => {
    // The default of TanStack Router reads a value of an address as JSON (measured on 2026-12-06): `false` came as a
    // boolean and `123` as a number, and the route read neither.
    const wire = anApi()
    const { history } = open(`${AT}?active=false&path=123`, wire)
    await thePage()
    expect(there(screen.getByRole('button', { name: 'Clear the folder filter' }))).toBe(true)
    expect(there(screen.queryByRole('button', { name: 'Clear the Active documents filter' }))).toBe(
      false,
    )
    expect(callsOf(wire)).toContain(
      'GET /v1/documents?collection=applications%2Fcheckout&path=123&limit=25&count=true',
    )
    // And what the page writes is plain as well.
    fireEvent.click(screen.getByRole('button', { name: 'Clear the folder filter' }))
    await waitFor(() => expect(history.location.search).toBe('?active=false'))
  })
})

describe('the page of a document (ui.md, section 6.4)', () => {
  const AT = `/d/${IDs.prd}`
  // The page is drawn when its band has its title. The article may have a heading of level 1 of its own,
  // as its author wrote it: the title is waited for by its mark, not by its level.
  const thePage = () =>
    until(async () => {
      await waitFor(() => {
        if (document.querySelectorAll('.bp-title').length !== 1) throw new Error('no band yet')
      })
      return document.querySelector('.bp-title') as HTMLElement
    })
  test('the band: the badges, the title, the path, the owners, the last author, when, the revision and the index state', async () => {
    const wire = anApi()
    open(AT, wire)
    await thePage()
    expect(document.querySelector('h1')?.textContent).toBe(
      'Checkout v2: asynchronous payment reconciliation',
    )
    expect(there(document.querySelector('[data-status="in-review"]'))).toBe(true)
    expect(document.querySelector('.bp-type')?.textContent).toBe('prd')
    expect(document.querySelector('.bp-doc-path')?.textContent).toBe(
      'applications/checkout/prd/checkout-v2.md',
    )
    const meta = document.querySelector('.bp-meta')?.textContent ?? ''
    expect(meta).toContain('owners: payments-platform, alice · last author: alice ·')
    expect(meta).toContain(' · r4 · ')
    // The mark of the index, with its details for a screen reader.
    expect(meta).toContain('Index: indexed. Indexed: revision 4.')
    await signedIn()
    expect(callsOf(wire).slice(0, 3)).toEqual([
      'GET /v1/whoami',
      `GET /v1/documents/${IDs.prd}`,
      `GET /v1/documents/${IDs.prd}/content?links=resolved`,
    ])
  })
  test('the path as a breadcrumb, the article, and the rail with its outline, its Facts and its counts', async () => {
    const wire = anApi()
    open(AT, wire)
    await thePage()
    const crumbs = [...document.querySelectorAll('.bp-crumbs a')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])
    expect(crumbs).toEqual([
      ['checkout', '/c/applications/checkout'],
      ['prd', '/c/applications/checkout?path=applications%2Fcheckout%2Fprd'],
    ])
    expect(document.querySelector('[aria-current="page"]')?.textContent).toBe('checkout-v2.md')
    // The article: sanitised, prepared, drawn.
    expect(document.querySelector('.bp-article h1')?.textContent).toBe('Checkout v2')
    expect(there(document.querySelector('.bp-article .bp-table table'))).toBe(true)
    // Read alone: the other tabs come with the screens that write.
    expect([...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      'Read',
    ])
    // The outline, from the headings of the article.
    expect(
      [...document.querySelectorAll('.bp-outline a')].map((link) => link.getAttribute('href')),
      // The article of the fixtures has four headings: the one with an emoji keeps its dash, and the second "Goals" is told apart.
    ).toEqual([`${AT}#checkout-v2`, `${AT}#goals`, `${AT}#-non-goals`, `${AT}#goals-1`])
    // The Facts: the fields of a PRD.
    expect(document.querySelector('.bp-facts')?.textContent).toContain('PriorityP1')
    // The counts, read as the page is drawn.
    await waitFor(() =>
      expect([...document.querySelectorAll('.bp-counts li')].map((li) => li.textContent)).toEqual([
        'Links 0',
        'Assets 0',
      ]),
    )
    await signedIn()
    expect(callsOf(wire).slice(-2)).toEqual([
      `GET /v1/documents/${IDs.prd}/links`,
      `GET /v1/documents/${IDs.prd}/assets`,
    ])
  })
  test('a link to a part of the page names it in the address', async () => {
    const wire = anApi()
    const { history } = open(AT, wire)
    await thePage()
    fireEvent.click(document.querySelector('.bp-outline a[href$="#goals"]') as HTMLElement)
    await waitFor(() => expect(history.location.hash).toBe('#goals'))
  })
  test('a link of the article to another document opens it in Blueprint; a reference is resolved; the outside is left to the browser', async () => {
    const wire = anApi({
      [`/v1/documents/${IDs.prd}/content`]: () =>
        new Response(
          `Text with a [document](${ORIGIN}/v1/documents/${IDs.adr}) and a [reference](applications/checkout/prd/checkout-v2.md#goals) and an [outside](https://example.com/x).`,
        ),
      [`/v1/documents/${IDs.adr}`]: () => one(adr),
      [`/v1/documents/${IDs.adr}/content`]: () =>
        new Response('# Use outbox for events\n\nThe text.\n'),
      [`/v1/documents/${IDs.adr}/links`]: () => Response.json(theLinks({ document_id: IDs.adr })),
      [`/v1/documents/${IDs.adr}/assets`]: () =>
        Response.json({ document_id: IDs.adr, assets: [] }),
    })
    const { history } = open(AT, wire)
    await thePage()
    const outside = screen.getByRole('link', { name: 'outside' })
    expect(outside.getAttribute('href')).toBe('https://example.com/x')
    fireEvent.click(screen.getByRole('link', { name: 'document' }))
    await waitFor(() => expect(history.location.pathname).toBe(`/d/${IDs.adr}`))
    await waitFor(() =>
      expect(document.querySelector('.bp-title')?.textContent).toBe('Use outbox for events'),
    )
    // Back, then a reference: the page of the document asks the API which it names, and the part is kept.
    act(() => history.back())
    await screen.findByRole('link', { name: 'reference' })
    fireEvent.click(screen.getByRole('link', { name: 'reference' }))
    await waitFor(() => expect(history.location.href).toBe(`${AT}#goals`))
  })
  test('a reference in the address is resolved by the API, and the document is shown under the address of its id', async () => {
    const wire = anApi()
    const { history } = open('/d/applications/checkout/prd/checkout-v2.md', wire)
    await thePage()
    await waitFor(() => expect(history.location.pathname).toBe(AT))
    expect(callsOf(wire)[1]).toBe(
      'GET /v1/resolve?reference=applications%2Fcheckout%2Fprd%2Fcheckout-v2.md',
    )
  })
  test('an older revision: a banner, the header and the file of that revision, and a link to the latest', async () => {
    const wire = anApi()
    const { history } = open(`${AT}/v/2`, wire)
    await thePage()
    await screen.findByText('Revision 2 of 4')
    expect(there(screen.getByText(/This is not the latest revision/))).toBe(true)
    expect(document.querySelector('.bp-article')?.textContent).toContain('Old text.')
    expect(callsOf(wire).slice(1)).toEqual([
      `GET /v1/documents/${IDs.prd}`,
      `GET /v1/documents/${IDs.prd}/versions/2/content`,
      `GET /v1/documents/${IDs.prd}/versions/2`,
    ])
    // No counts on a revision that is not the current one.
    expect(there(document.querySelector('.bp-counts'))).toBe(false)
    fireEvent.click(screen.getByRole('link', { name: 'Open the latest' }))
    await waitFor(() => expect(history.location.pathname).toBe(AT))
  })
  test('the latest revision, asked for by its number: the banner says it is the latest', async () => {
    open(
      `${AT}/v/4`,
      anApi({
        [`/v1/documents/${IDs.prd}/versions/4`]: () => Response.json({ version: aVersion(4) }),
        [`/v1/documents/${IDs.prd}/versions/4/content`]: () =>
          new Response('# Revision 4\n\nThe text.\n'),
      }),
    )
    await thePage()
    await screen.findByText('Revision 4 of 4')
    expect(there(screen.getByText('This is the latest revision.'))).toBe(true)
    expect(there(screen.queryByRole('link', { name: 'Open the latest' }))).toBe(false)
  })
  test('a revision the document does not have is no page', async () => {
    open(`${AT}/v/9`, anApi())
    await screen.findByText('There is no page at this address')
  })
  test('a document that is not Markdown: the card of its file', async () => {
    const pdf = aDocument({ media_type: 'application/pdf', size_bytes: 2_048_000 })
    const wire = anApi({
      [`/v1/documents/${IDs.prd}`]: () => one(pdf),
      [`/v1/documents/${IDs.prd}/content`]: () =>
        new Response('%PDF-1.4', { headers: { 'Content-Type': 'application/pdf' } }),
    })
    open(AT, wire)
    await thePage()
    await screen.findByRole('link', { name: 'Open' })
    expect(document.querySelector('.bp-file-name')?.textContent).toBe('checkout-v2.md')
    expect(there(document.querySelector('.bp-article'))).toBe(false)
    expect(callsOf(wire).filter((call) => call.includes('/content'))).toEqual([
      `GET /v1/documents/${IDs.prd}/content`,
    ])
  })
  test('the menu: Download, Copy link and Copy API path', async () => {
    const clicks: string[] = []
    const click = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicks.push(`${this.download} ${this.href.slice(0, 5)}`)
    }
    const copied: string[] = []
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    })
    try {
      // Where the page stands, as a browser knows it: the link it copies is made of it.
      atAddress('https://blueprint.example/')
      open(AT, anApi())
      await thePage()
      const items = await openMenu(
        screen.getByRole('button', { name: 'Actions for this document' }),
        3,
      )
      expect(items.map((item) => item.textContent?.replaceAll(/\s+/g, ' ').trim())).toEqual([
        'Download',
        `Copy link https://blueprint.example${AT}`,
        `Copy API path /v1/documents/${IDs.prd}`,
      ])
      fireEvent.click(itemNamed(items, 'Download'))
      await waitFor(() => expect(clicks).toEqual(['checkout-v2.md blob:']))
      fireEvent.click(
        itemNamed(
          await openMenu(screen.getByRole('button', { name: 'Actions for this document' }), 3),
          `Copy API path /v1/documents/${IDs.prd}`,
        ),
      )
      await waitFor(() => expect(copied).toEqual([`/v1/documents/${IDs.prd}`]))
    } finally {
      HTMLAnchorElement.prototype.click = click
      if (clipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', clipboard)
    }
  })
  test('a deprecated document has its title struck through; a superseded one is followed by what supersedes it', async () => {
    open(
      AT,
      anApi({
        [`/v1/documents/${IDs.prd}`]: () => one(aDocument({ status: 'deprecated' })),
      }),
    )
    await thePage()
    expect(document.querySelector('h1 s')?.textContent).toBe(
      'Checkout v2: asynchronous payment reconciliation',
    )
    cleanup()
    const superseded = aDocument({ status: 'superseded' })
    superseded.header.superseded_by = 'applications/checkout/prd/checkout-v3.md'
    open(AT, anApi({ [`/v1/documents/${IDs.prd}`]: () => one(superseded) }))
    await thePage()
    const link = screen.getByRole('link', {
      name: 'applications/checkout/prd/checkout-v3.md',
    })
    expect(link.getAttribute('href')).toBe('/d/applications/checkout/prd/checkout-v3.md')
  })
  test('an approved document says who approved it and when; a stage is a badge', async () => {
    const approved = aDocument({ status: 'approved', stage: 'implemented' })
    approved.header.approved_by = 'bob'
    approved.header.approved_at = WHEN.approved
    open(AT, anApi({ [`/v1/documents/${IDs.prd}`]: () => one(approved) }))
    await thePage()
    expect(document.querySelector('.bp-stage')?.textContent).toBe('implemented')
    expect(document.querySelector('.bp-meta')?.textContent).toContain(
      'Approved by bob on 27 November 2026',
    )
  })
  test('while the document waits for the indexer it is read again every few seconds, until it is indexed', async () => {
    let asked = 0
    const wire = anApi({
      [`/v1/documents/${IDs.prd}`]: () => {
        asked += 1
        return one(
          asked === 1
            ? { ...prd, index_status: 'pending', indexed_revision: null }
            : { ...prd, index_status: 'indexed', indexed_revision: 4 },
        )
      },
    })
    open(AT, wire)
    await thePage()
    await screen.findByText('queued')
    // The timers of the browser: the wait of the mark (ui.md, section 7.4).
    await screen.findByText('indexed', undefined, { timeout: 9_000 })
    expect(asked).toBe(2)
  }, 15_000)
  test('a document that changed while it was read: the page says so, and Reload shows the latest revision', async () => {
    let asked = 0
    const wire = anApi({
      [`/v1/documents/${IDs.prd}`]: () => {
        asked += 1
        return one(
          asked === 1
            ? { ...prd, index_status: 'pending', indexed_revision: null }
            : { ...prd, revision: 5, index_status: 'indexed', indexed_revision: 5 },
        )
      },
    })
    open(AT, wire)
    await thePage()
    await screen.findByText('This document has changed', undefined, { timeout: 9_000 })
    expect(there(screen.getByText(/Revision 5 is the latest. This page shows revision 4./))).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() =>
      expect(document.querySelector('.bp-meta')?.textContent).toContain(' · r5 · '),
    )
  }, 15_000)
  test('an indexing that failed: the error of its last attempt, read from the jobs that are dead', async () => {
    const wire = anApi({
      [`/v1/documents/${IDs.prd}`]: () =>
        one({ ...prd, index_status: 'failed', indexed_revision: 3 }),
      '/v1/jobs': () => Response.json({ jobs: [aJob()], next_cursor: null }),
    })
    open(AT, wire)
    await thePage()
    await screen.findByText('The Markdown parser took longer than 30 s')
    expect(callsOf(wire)).toContain(`GET /v1/jobs?status=dead&document_id=${IDs.prd}&limit=5`)
  })
  test('a document the API does not know is no page', async () => {
    open('/d/01a228c4-0000-7000-8000-0000000000ff', anApi())
    await screen.findByText('There is no page at this address')
  })
  test('followed from its collection, a document whose file is no more is no page: not a page that loads for ever', async () => {
    // Measured on 2026-12-06 with TanStack Router 1.170.46: with the page of "no page" on the root route alone, a
    // not-found was lost on a change of page. The route was settled as a success without its data, and the page
    // stayed on its skeleton. Each route declares the page (`NotFoundPage`), and it is shown.
    const wire = anApi({
      [`/v1/documents/${IDs.adr}/content`]: () => problem(404, { title: 'Not Found' }),
    })
    const { history } = open('/c/applications/checkout', wire)
    await waitFor(() =>
      expect(there(document.querySelector(`[data-document-id="${IDs.adr}"]`))).toBe(true),
    )
    fireEvent.click(document.querySelector(`[data-document-id="${IDs.adr}"]`) as HTMLElement)
    await screen.findByText('There is no page at this address')
    // Inside the frame, from where the person goes on.
    await signedIn()
    expect(history.location.pathname).toBe(`/d/${IDs.adr}`)
  })
  test('a link to a part of the article scrolls to it, and the address comes to name it', async () => {
    const wire = anApi({
      [`/v1/documents/${IDs.prd}/content`]: () =>
        new Response('# Title\n\n[Later](#goals)\n\n## Goals\n\nText.'),
    })
    const { history } = open(AT, wire)
    await thePage()
    fireEvent.click(screen.getByRole('link', { name: 'Later' }))
    await waitFor(() => expect(history.location.hash).toBe('#goals'))
  })
  test('a hash of the address that is no encoding is read as it is written: the page is shown, and nothing is scrolled to', async () => {
    const scrolls = recordedScrolls()
    try {
      open(`${AT}#%E0%A4%A`, anApi())
      await thePage()
      await Bun.sleep(100)
      expect(scrolls.scrolled).toEqual([])
    } finally {
      scrolls.restore()
    }
  })
  test('a part is found by the text of its heading as well as by its anchor', async () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): a fragment was looked up as it was written, so a
    // link to `#Goals and non-goals`, as a wiki link writes it, moved the page nowhere, though the address came to
    // name it. The headings are named by the rule that makes an anchor of a text (`anchorOf`).
    const scrolls = recordedScrolls()
    const wire = anApi({
      [`/v1/documents/${IDs.prd}/content`]: () =>
        new Response(
          '# Title\n\nText.\n\n[by its text](<#Goals and non-goals>) and [in capitals](<#GOALS AND NON-GOALS>)\n\n## Goals and non-goals\n\nText.',
        ),
    })
    const { history } = open(AT, wire)
    /** Waits for the address to name the fragment, and gives how many scrolls were made by then. */
    const reached = async (fragment: string): Promise<number> => {
      await waitFor(() => expect(decodeURIComponent(history.location.hash)).toBe(fragment))
      return scrolls.scrolled.length
    }
    try {
      await thePage()
      await screen.findByRole('link', { name: 'in capitals' })
      fireEvent.click(screen.getByRole('link', { name: 'by its text' }))
      const first = await reached('#Goals and non-goals')
      // The link is followed at once, and the address brings the page there again: what was asked for is the part.
      expect(first).toBeGreaterThan(0)
      expect(scrolls.scrolled.slice(0, first).every((id) => id === 'goals-and-non-goals')).toBe(
        true,
      )
      fireEvent.click(screen.getByRole('link', { name: 'in capitals' }))
      const second = await reached('#GOALS AND NON-GOALS')
      expect(second).toBeGreaterThan(first)
      expect(
        scrolls.scrolled.slice(first, second).every((id) => id === 'goals-and-non-goals'),
      ).toBe(true)
      // A fragment that names no heading, by its text or by its anchor, moves the page nowhere.
      act(() => history.replace(`${AT}#elsewhere`))
      await reached('#elsewhere')
      await Bun.sleep(100)
      expect(scrolls.scrolled).toHaveLength(second)
    } finally {
      scrolls.restore()
    }
  })
  test('the page is brought back to its part while an image above it is shown, and is left alone once the person has scrolled', async () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): opened at its part with an image above it, the page
    // stood 1,854 px above the part once the image was shown.
    const scrolls = recordedScrolls()
    const urls = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
    URL.createObjectURL = (): string => 'blob:copy'
    URL.revokeObjectURL = (): void => {}
    const FILE = `/v1/documents/${IDs.prd}/assets/mark.png`
    const wire = anApi({
      [`/v1/documents/${IDs.prd}/content`]: () =>
        new Response(`![one](${ORIGIN}${FILE})\n\n![two](${ORIGIN}${FILE})\n\n## Goals\n\nText.`),
      [FILE]: () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
          headers: { 'Content-Type': 'image/svg+xml' },
        }),
    })
    open(`${AT}#goals`, wire)
    const images = () => [...document.querySelectorAll<HTMLImageElement>('article img')]
    try {
      await thePage()
      await waitFor(() =>
        expect(images().map((image) => image.getAttribute('src'))).toEqual([
          'blob:copy',
          'blob:copy',
        ]),
      )
      await Bun.sleep(100)
      // Opened at its part: the page was put there, and nowhere else.
      const opened = scrolls.scrolled.length
      expect(opened).toBeGreaterThan(0)
      expect(scrolls.scrolled.every((id) => id === 'goals')).toBe(true)
      // An image above the part is shown: the part is brought back to where the page was put for it.
      fireEvent.load(images()[0] as HTMLElement)
      expect(scrolls.scrolled).toHaveLength(opened + 1)
      // The person scrolls from there: what is shown after does not move the page under them.
      const own = Object.getOwnPropertyDescriptor(window, 'scrollY')
      Object.defineProperty(window, 'scrollY', { configurable: true, get: () => 120 })
      fireEvent.scroll(window)
      if (own === undefined) Reflect.deleteProperty(window, 'scrollY')
      else Object.defineProperty(window, 'scrollY', own)
      fireEvent.load(images()[1] as HTMLElement)
      await Bun.sleep(100)
      expect(scrolls.scrolled).toHaveLength(opened + 1)
    } finally {
      URL.createObjectURL = urls.create
      URL.revokeObjectURL = urls.revoke
      scrolls.restore()
    }
  })
  test('a revision with a note of its change says it', async () => {
    const wire = anApi({
      [`/v1/documents/${IDs.prd}/versions/2`]: () =>
        Response.json({
          version: aVersion(2, { change_note: 'Scope reduced to checkout alone.' }),
        }),
    })
    open(`${AT}/v/2`, wire)
    await thePage()
    expect(there(screen.getByText(/Its note: Scope reduced to checkout alone\./))).toBe(true)
  })
  test('below the wide screen the rail is a button that opens it, and it closes', async () => {
    // At the width of the tests the rail is hidden, and a button stands in for it (ui.md, section 5).
    open(AT, anApi())
    await thePage()
    expect(there(screen.queryByRole('navigation', { name: 'Outline' }))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'On this page' }))
    const drawer = await until(() => screen.findByRole('dialog'))
    expect(drawer.textContent).toContain('On this page')
    expect(within(drawer).getByRole('navigation', { name: 'Outline' })).toBeTruthy()
    // The button that closes it is named, for a screen reader.
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(there(screen.queryByRole('dialog'))).toBe(false))
  })
  test('the panel of the rail closes when a line of its outline is followed', async () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06), at 390 px: the panel stayed open over the part it
    // was asked for.
    const { history } = open(AT, anApi())
    await thePage()
    fireEvent.click(screen.getByRole('button', { name: 'On this page' }))
    const drawer = await until(() => screen.findByRole('dialog'))
    // The article of the fixtures has two headings named "Goals": the first is followed.
    fireEvent.click(drawer.querySelector('.bp-outline a[href$="#goals"]') as HTMLElement)
    await waitFor(() => expect(history.location.hash).toBe('#goals'))
    await waitFor(() => expect(there(screen.queryByRole('dialog'))).toBe(false))
  })
  test('on the wide screen the rail is shown beside the article, and there is no button for it', async () => {
    await setWidth(1440)
    open(AT, anApi())
    await thePage()
    expect(there(screen.getByRole('navigation', { name: 'Outline' }))).toBe(true)
    expect(there(screen.queryByRole('button', { name: 'On this page' }))).toBe(false)
  })
  describe('a link of the article to a file of the document', () => {
    const FILE = `/v1/documents/${IDs.prd}/assets/spec.pdf`
    const withFile = (changes: Answers = {}) =>
      anApi({
        [`/v1/documents/${IDs.prd}/content`]: () =>
          new Response(`Text with [the spec](${ORIGIN}${FILE}).`),
        ...changes,
      })
    /** The local copies the page makes of a file: what was made. */
    const localCopies = () => {
      const before = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
      const made: Blob[] = []
      URL.createObjectURL = (blob: Blob): string => {
        made.push(blob)
        return `blob:copy-${made.length}`
      }
      URL.revokeObjectURL = (): void => {}
      return {
        made,
        restore: () => {
          URL.createObjectURL = before.create
          URL.revokeObjectURL = before.revoke
        },
      }
    }
    /** The links the page clicks for the person, as the browser is told of them. */
    const clicksOfThePage = () => {
      const click = HTMLAnchorElement.prototype.click
      const clicked: { href: string; download: string }[] = []
      HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
        clicked.push({ href: this.href, download: this.download })
      }
      return { clicked, restore: () => (HTMLAnchorElement.prototype.click = click) }
    }
    test('the file is sent to the browser as a download, asked for with the credentials', async () => {
      const copies = localCopies()
      const page = clicksOfThePage()
      let headers: [string, string][] = []
      const wire = withFile({
        [FILE]: (request) => {
          headers = [...request.headers]
          return new Response('%PDF-1.4 the file', {
            headers: { 'content-type': 'application/pdf' },
          })
        },
      })
      try {
        open(AT, wire)
        await thePage()
        fireEvent.click(screen.getByRole('link', { name: 'the spec' }))
        await waitFor(() =>
          expect(page.clicked).toEqual([{ href: 'blob:copy-1', download: 'spec.pdf' }]),
        )
        expect(headers).toContainEqual(['Authorization', ALICE])
        expect(await copies.made[0]?.text()).toBe('%PDF-1.4 the file')
        expect(there(document.querySelector('.bp-outcome'))).toBe(false)
      } finally {
        page.restore()
        copies.restore()
      }
    })
    test('a file is downloaded under its name, read from what its address writes', async () => {
      const copies = localCopies()
      const page = clicksOfThePage()
      const written = FILE.replace('spec.pdf', 'spec%20v2%20%C3%BC.pdf')
      const wire = anApi({
        [`/v1/documents/${IDs.prd}/content`]: () =>
          new Response(`Text with [the file](${ORIGIN}${written}).`),
        [written]: () => new Response('%PDF-1.4 the file'),
      })
      try {
        open(AT, wire)
        await thePage()
        fireEvent.click(screen.getByRole('link', { name: 'the file' }))
        await waitFor(() =>
          expect(page.clicked.map((one) => one.download)).toEqual(['spec v2 ü.pdf']),
        )
      } finally {
        page.restore()
        copies.restore()
      }
    })
    test('a file the API refuses: a panel says what failed, and Retry asks again', async () => {
      const copies = localCopies()
      const page = clicksOfThePage()
      let refused = true
      const wire = withFile({
        [FILE]: () =>
          refused
            ? problem(500, {
                title: 'Internal Server Error',
                detail: 'The store is gone.',
                requestId: 'req_file',
              })
            : new Response('%PDF-1.4 the file', { headers: { 'content-type': 'application/pdf' } }),
      })
      try {
        open(AT, wire)
        await thePage()
        fireEvent.click(screen.getByRole('link', { name: 'the spec' }))
        await screen.findByText('The file spec.pdf of this document could not be read.')
        expect(document.body.textContent).toContain('Request id: req_file')
        refused = false
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(page.clicked.map((one) => one.download)).toEqual(['spec.pdf']))
        await waitFor(() =>
          expect(
            there(screen.queryByText('The file spec.pdf of this document could not be read.')),
          ).toBe(false),
        )
      } finally {
        page.restore()
        copies.restore()
      }
    })
    test('a file the API refuses as it knows the credentials no longer: the person signs in again', async () => {
      const copies = localCopies()
      const wire = withFile({ [FILE]: () => problem(401, { title: 'Unauthorized' }) })
      const { history } = open(AT, wire)
      try {
        await thePage()
        fireEvent.click(screen.getByRole('link', { name: 'the spec' }))
        await waitFor(() => expect(history.location.pathname).toBe('/signin'))
        expect(readCredentials()).toBeUndefined()
      } finally {
        copies.restore()
      }
    })
    test('an image the API refuses as it knows the credentials no longer: the person signs in again', async () => {
      // Found in the first review of P4 (2026-12-06): the image was said to be one whose file could not be read,
      // and the credentials were kept.
      const copies = localCopies()
      const MARK = `/v1/documents/${IDs.prd}/assets/mark.png`
      const wire = anApi({
        [`/v1/documents/${IDs.prd}/content`]: () => new Response(`![mark](${ORIGIN}${MARK})`),
        [MARK]: () => problem(401, { title: 'Unauthorized' }),
      })
      const { history } = open(AT, wire)
      try {
        await thePage()
        await waitFor(() => expect(history.location.pathname).toBe('/signin'))
        expect(readCredentials()).toBeUndefined()
        expect(there(document.querySelector('.bp-image-not-read'))).toBe(false)
      } finally {
        copies.restore()
      }
    })
  })
  test('a reference the API does not know is no page', async () => {
    open('/d/nowhere/x.md', anApi({ '/v1/resolve': () => problem(404, { title: 'Not Found' }) }))
    await screen.findByText('There is no page at this address')
  })
  test('what `/d/` alone is: no page', async () => {
    open('/d/', anApi())
    await screen.findByText('There is no page at this address')
  })
})

describe('the frame around every page (ui.md, section 5)', () => {
  const browse = () => screen.getByRole('navigation', { name: 'Browse' })
  const keptState = () => kept(KEPT.navigation, START)
  test('the navigation is hidden and shown again, and the browser keeps it', async () => {
    open('/', anApi())
    await greeting()
    // Two controls hide it there: the button of the top bar, and the last line of the navigation.
    const hiding = screen.getAllByRole('button', { name: 'Hide the navigation' })
    expect(hiding).toHaveLength(2)
    fireEvent.click(hiding[0] as HTMLElement)
    await waitFor(() => expect(keptState()).toMatchObject({ collapsed: true }))
    expect(there(screen.queryByRole('button', { name: 'Show the navigation' }))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Show the navigation' }))
    await waitFor(() => expect(keptState()).toMatchObject({ collapsed: false }))
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Hide the navigation' })[1] as HTMLElement,
    )
    await waitFor(() => expect(keptState()).toMatchObject({ collapsed: true }))
  })
  test('a group of Browse opens and closes, and the browser keeps which are open', async () => {
    open('/', anApi())
    await greeting()
    const group = screen.getByRole('button', { name: /^Initiatives/ })
    expect(group.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(group)
    await waitFor(() => expect(group.getAttribute('aria-expanded')).toBe('true'))
    expect(keptState()).toMatchObject({ open: { initiative: true } })
    // Its collections, each a link to its page.
    const psd2 = within(browse()).getByRole('link', { name: 'PSD2' })
    expect(psd2.getAttribute('href')).toBe('/c/initiatives/psd2')
    fireEvent.click(group)
    await waitFor(() => expect(group.getAttribute('aria-expanded')).toBe('false'))
    expect(keptState()).toMatchObject({ open: { initiative: false } })
  })
  test('on a narrow screen the navigation opens from the button of the top bar, and closes when a link of it is followed', async () => {
    // The width of a phone: the top bar shows the button that opens the navigation, and hides the one of a laptop.
    await setWidth(390)
    open('/', anApi())
    await greeting()
    expect(there(screen.queryByRole('button', { name: 'Hide the navigation' }))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Open the navigation' }))
    await screen.findByRole('button', { name: 'Close the navigation' })
    fireEvent.click(within(browse()).getByRole('link', { name: 'Home' }))
    await screen.findByRole('button', { name: 'Open the navigation' })
  })
  test('when the API does not answer the collections, the page is shown all the same, and Browse keeps its three groups', async () => {
    const rest = anApi()
    const wire = fakeFetch((request) =>
      new URL(request.url).pathname === '/v1/collections' &&
      !new URL(request.url).searchParams.has('kind')
        ? problem(500, { title: 'Internal Server Error' })
        : rest.fetch(request),
    )
    open('/c/applications', wire)
    await screen.findByRole('heading', { name: 'Applications', level: 1 })
    expect(there(screen.getByText('2 collections'))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Applications/ }))
    // Not answered: the group is there, and says that it waits.
    expect(there(within(browse()).queryByText('Loading…'))).toBe(true)
  })
  test('gone before the API answers the collections: the answer draws nothing after', async () => {
    const rest = anApi()
    let answer: (response: Response) => void = () => {}
    const wire = fakeFetch((request) =>
      new URL(request.url).pathname === '/v1/collections'
        ? new Promise<Response>((resolve) => {
            answer = resolve
          })
        : rest.fetch(request),
    )
    open('/c/applications/checkout', wire)
    await screen.findByRole('heading', { name: 'Checkout', level: 1 })
    cleanup()
    answer(await rest.fetch(new Request('http://localhost/v1/collections')))
    expect(document.body.textContent).toBe('')
  })
})

describe('the states every screen must handle (ui.md, section 8)', () => {
  /**
   * The four pages of P4. For each: where it is, the name of its skeleton,
   * the start of what it asks of the API first (held, to see the skeleton),
   * and what it reads that may be missing (a 404 is then no page).
   */
  const SCREENS = [
    {
      name: 'Home',
      at: '/',
      skeleton: 'Loading the home page',
      first: '/v1/documents',
      missing: undefined,
    },
    {
      name: 'the collections of a kind',
      at: '/c/applications',
      skeleton: 'Loading the collections',
      first: '/v1/collections?kind=applications',
      missing: undefined,
    },
    {
      name: 'the collection',
      at: '/c/applications/checkout',
      skeleton: 'Loading the collection',
      first: '/v1/collections/applications/checkout',
      missing: '/v1/collections/applications/checkout',
    },
    {
      name: 'the document',
      at: `/d/${IDs.prd}`,
      skeleton: 'Loading the document',
      first: `/v1/documents/${IDs.prd}`,
      missing: `/v1/documents/${IDs.prd}`,
    },
  ] as const
  for (const page of SCREENS) {
    describe(`on ${page.name}`, () => {
      /** A test knows the page is drawn by what only it shows. */
      const drawn = async (): Promise<unknown> =>
        until(async () => {
          if (page.name === 'Home') return screen.findByText(homeOf('alice'))
          if (page.name === 'the collections of a kind') {
            return screen.findByRole('heading', { name: 'Applications', level: 1 })
          }
          if (page.name === 'the collection') {
            return screen.findByRole('heading', { name: 'Checkout', level: 1 })
          }
          // The article may have a heading of level 1 of its own: the title is waited for by its mark.
          await waitFor(() => {
            if (document.querySelector('.bp-title') === null) throw new Error('no band yet')
          })
          return document.querySelector('.bp-title')
        })
      /** Whether what is asked is the first call of the page. */
      const isFirst = (url: URL): boolean => `${url.pathname}${url.search}`.startsWith(page.first)
      /** The API where what the page asks first answers as `first` says. */
      const apiWhere = (first: (url: URL) => Response | Promise<Response>) => {
        const rest = anApi()
        return fakeFetch((request) => {
          const url = new URL(request.url)
          return isFirst(url) ? first(url) : rest.fetch(request)
        })
      }
      test('says the page is loading while the answer is held, and shows the page when the answer comes', async () => {
        // Who the person is is answered; what the page asks first is held, as the API would be slow.
        const rest = anApi()
        const heldBack: [URL, (answer: Response) => void][] = []
        let holding = true
        const wire = apiWhere(async (url) => {
          if (!holding) return rest.fetch(new Request(url))
          return new Promise<Response>((resolve) => heldBack.push([url, resolve]))
        })
        open(page.at, wire)
        // A skeleton of the shape of the page (ui.md, section 8), inside the frame, offered by the router one second
        // after it began to wait (its default; measured on 2026-12-06).
        const skeleton = await screen.findByRole(
          'status',
          { name: page.skeleton },
          { timeout: 4_000 },
        )
        expect(skeleton.getAttribute('aria-busy')).toBe('true')
        await signedIn()
        // It is shown until the answer comes.
        await Bun.sleep(100)
        expect(there(document.querySelector('[aria-busy="true"]'))).toBe(true)
        holding = false
        for (const [url, answer] of heldBack) answer(await rest.fetch(new Request(url)))
        await drawn()
        expect(there(document.querySelector('[aria-busy="true"]'))).toBe(false)
      })
      // A defect the browser tests found on 2026-12-05 and left for the product owner to decide, and measured here
      // as well on 2026-12-06: until the router offers the skeleton, one second after it began to wait (its default),
      // the page is empty, the frame with it. ui.md, section 8: "A skeleton of the page's shape. Never a blank page".
      // (Bun does not run a test marked todo: a test again once the router or the entry page is changed.)
      test.todo('leaves no page blank while the API has not answered')
      test(
        'says what failed when the API refuses, with the request id, and tries again',
        failing(async () => {
          let refused = true
          const wire = apiWhere(() =>
            refused
              ? problem(500, {
                  title: 'Internal Server Error',
                  detail: 'The database is gone.',
                  requestId: 'req_500',
                })
              : anApi().fetch(new Request(`http://localhost${page.first}`)),
          )
          open(page.at, wire)
          await screen.findByText('Internal Server Error')
          expect(there(screen.getByText('The database is gone.'))).toBe(true)
          expect(document.body.textContent).toContain('Request id: req_500')
          refused = false
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
          await drawn()
        }),
      )
      test('sends the person to the sign-in page when the API no longer knows them', async () => {
        const wire = anApi({ '/v1/whoami': () => problem(401, { title: 'Unauthorized' }) })
        const { history } = open(page.at, wire)
        await screen.findByRole('form', { name: 'Sign in' })
        expect(readCredentials()).toBeUndefined()
        expect(history.location.search).toBe(`?redirect=${encodeURIComponent(page.at)}`)
      })
      test('signed out all the same when the API knows the person one call and refuses the next with 401', async () => {
        // The call of the page itself refuses: the error boundary of the root sends the person to the sign-in page.
        const rest = anApi()
        const wire = fakeFetch((request) =>
          isFirst(new URL(request.url))
            ? problem(401, { title: 'Unauthorized' })
            : rest.fetch(request),
        )
        const { history } = open(page.at, wire)
        await waitFor(() => expect(history.location.pathname).toBe('/signin'))
        expect(readCredentials()).toBeUndefined()
        await screen.findByRole('form', { name: 'Sign in' })
      })
      if (page.missing === undefined) {
        test(
          'has nothing that can be missing by address: a 404 of what it reads is a refusal, with a Retry',
          failing(async () => {
            const wire = apiWhere(() => problem(404, { title: 'Not Found', requestId: 'req_404' }))
            open(page.at, wire)
            await screen.findByText('Not Found')
            expect(document.body.textContent).toContain('Request id: req_404')
            expect(there(screen.queryByRole('button', { name: 'Retry' }))).toBe(true)
            expect(there(screen.queryByText('There is no page at this address'))).toBe(false)
          }),
        )
      } else {
        test('is no page when what it reads is missing (404), with a way back', async () => {
          const rest = anApi()
          const wire = fakeFetch((request) =>
            new URL(request.url).pathname === page.missing
              ? problem(404, { title: 'Not Found' })
              : rest.fetch(request),
          )
          open(page.at, wire)
          await screen.findByText('There is no page at this address')
          // A link to Home (ui.md, section 8); the search field comes with the screen of the search.
          expect(there(screen.getByRole('link', { name: 'Back to the home page' }))).toBe(true)
        })
      }
      test(
        'says Blueprint is not ready when the API answers 503, with the request id',
        failing(async () => {
          open(
            page.at,
            anApi({
              '/v1/whoami': () => problem(503, { title: 'Request timeout', requestId: 'req_503' }),
            }),
          )
          await screen.findByText('Blueprint is not ready')
          expect(document.body.textContent).toContain('Request id: req_503')
          expect(there(screen.queryByRole('button', { name: 'Account of alice' }))).toBe(false)
        }),
      )
      test(
        'says how long to wait on a 429, with the request id, and tries again by itself',
        failing(async () => {
          let refused = true
          const wire = apiWhere(() =>
            refused
              ? problem(429, { title: 'Too Many Requests', retryAfter: '1', requestId: 'req_429' })
              : anApi().fetch(new Request(`http://localhost${page.first}`)),
          )
          open(page.at, wire)
          await waitFor(() => expect(document.body.textContent).toContain('Request id: req_429'))
          // The seconds to wait, and no Retry to press: the page tries again by itself.
          expect(there(screen.getByText(/This page tries again in 1 second\./))).toBe(true)
          expect(there(screen.queryByRole('button', { name: 'Retry' }))).toBe(false)
          refused = false
          await drawn()
        }),
      )
      test(
        'says when the API does not answer, with its address, and goes on',
        failing(async () => {
          let down = true
          const rest = anApi()
          const wire = fakeFetch((request) => {
            if (!down) return rest.fetch(request)
            if (new URL(request.url).pathname === '/v1/whoami') return principal('alice')
            throw new TypeError('Failed to fetch')
          })
          open(page.at, wire)
          await screen.findByText(/The API did not answer at/)
          expect(document.body.textContent).toContain(ORIGIN)
          expect(there(screen.getByText('The API could not be reached'))).toBe(true)
          down = false
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
          await drawn()
        }),
      )
      test('asks the API with GET alone: a page that writes nothing has no 409, no 412, no 422 and nothing to upload', async () => {
        const wire = anApi()
        open(page.at, wire)
        await drawn()
        await signedIn()
        await waitFor(() => expect(wire.asked.length).toBeGreaterThan(2))
        expect([...new Set(wire.asked.map((asked) => asked.method))]).toEqual(['GET'])
      })
    })
  }
})

describe('the link back to Home, on a page that has no page to show (ui.md, section 8)', () => {
  // Found in the first review of P4 (2026-12-06): the two links had no `preload={false}`, as every other link to a
  // screen has, and a pass of the pointer over either made the calls of Home: `GET /v1/whoami` and three listings.
  test('on the page that says there is no page at this address: a pass of the pointer over it asks for nothing', async () => {
    const wire = anApi()
    open('/d/01a228c4-0000-7000-8000-00000000dead', wire)
    const back = await screen.findByRole('link', { name: 'Back to the home page' })
    await signedIn()
    await Bun.sleep(200)
    const before = wire.asked.length
    fireEvent.mouseEnter(back)
    await Bun.sleep(300)
    expect(wire.asked.slice(before).map((asked) => asked.url)).toEqual([])
    // Followed, Home is loaded: the link leads there.
    fireEvent.click(back)
    await greeting()
  })
  test(
    'on the page of a refusal: the same',
    failing(async () => {
      const wire = anApi({
        [`/v1/documents/${IDs.prd}`]: () =>
          problem(500, { title: 'Internal Server Error', detail: 'The database is gone.' }),
      })
      open(`/d/${IDs.prd}`, wire)
      const back = await screen.findByRole('link', { name: 'Back to the home page' })
      await Bun.sleep(200)
      const before = wire.asked.length
      fireEvent.mouseEnter(back)
      await Bun.sleep(300)
      expect(wire.asked.slice(before).map((asked) => asked.url)).toEqual([])
    }),
  )
})
