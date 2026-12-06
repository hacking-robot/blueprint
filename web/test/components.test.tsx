import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { Document, Header } from '../src/api/client'
import type { ApiProblemError } from '../src/api/problems'
import { registerDom } from './helpers/dom'
import { drawIn } from './helpers/draw'
import { aDocument, aJob, aRefusal, IDs } from './helpers/fixtures'
import { takeThePageDown } from './helpers/services'

// The DOM, then what draws and what reads the window.
registerDom()
const { cleanup, fireEvent, screen, waitFor } = await import('@testing-library/react')
const { StageBadge, StatusBadge, TypeLabel } = await import('../src/components/Badges')
const { Breadcrumb, crumbsOf } = await import('../src/components/Breadcrumb')
const { EmptyState } = await import('../src/components/EmptyState')
const { FIELDS, Facts, stringsOf } = await import('../src/components/Facts')
const { HeaderBand } = await import('../src/components/HeaderBand')
const { detailsOf, IndexFailure, IndexStateMark, INDEX_POLL_MS } = await import(
  '../src/components/IndexStateMark'
)
const { readCredentials, keepCredentials } = await import('../src/credentials')
const { stepsOf } = await import('../src/documents')

afterAll(takeThePageDown)
afterEach(() => {
  cleanup()
})

/** Timers a test fires by hand: what a part asked to run later, and what it stopped. */
function manualTimers() {
  const timers: { run: () => void; ms: number; stopped: boolean }[] = []
  const schedule = (run: () => void, ms: number): (() => void) => {
    const timer = { run, ms, stopped: false }
    timers.push(timer)
    return () => {
      timer.stopped = true
    }
  }
  /** Runs the last timer that was asked for and not stopped, as the browser would when its time comes. */
  const fire = async (): Promise<void> => {
    const next = timers.filter((timer) => !timer.stopped).at(-1)
    if (next === undefined) throw new Error('nothing was asked to run')
    next.stopped = true
    next.run()
    // What the run asked for is answered, and the page is drawn for it.
    await new Promise((done) => setTimeout(done, 0))
  }
  return { schedule, timers, fire, live: () => timers.filter((timer) => !timer.stopped).length }
}

describe('the badges (ui.md, section 9)', () => {
  test('a status is a badge of its colour, and its text says which it is', async () => {
    const colours = {
      draft: 'gray',
      'in-review': 'yellow',
      approved: 'green',
      rejected: 'red',
      withdrawn: 'orange',
      superseded: 'violet',
      deprecated: 'gray',
    } as const
    const drawn = await drawIn(
      (Object.keys(colours) as (keyof typeof colours)[]).map((status) => (
        <StatusBadge key={status} status={status} />
      )),
    )
    for (const [status, colour] of Object.entries(colours)) {
      const badge = drawn.container.querySelector(`[data-status="${status}"]`)
      expect(badge?.textContent).toBe(status)
      // Mantine writes the colour into the badge's variables.
      expect(badge?.getAttribute('style')).toContain(`--mantine-color-${colour}`)
    }
  })
  test('a stage is an outlined badge in the neutral colour', async () => {
    const drawn = await drawIn(<StageBadge stage="in-progress" />)
    const badge = drawn.container.querySelector('.bp-stage')
    expect(badge?.textContent).toBe('in-progress')
    expect(badge?.getAttribute('style')).toContain('--badge-bg: transparent')
  })
  test('the type of a document is its icon and its name', async () => {
    const types = ['prd', 'architecture', 'adr', 'rfc', 'runbook', 'guide'] as const
    const drawn = await drawIn(types.map((type) => <TypeLabel key={type} type={type} />))
    const labels = [...drawn.container.querySelectorAll('.bp-type')]
    expect(labels.map((label) => label.textContent)).toEqual([...types])
    // An icon alone means nothing: it is not announced.
    expect(
      labels.every((label) => label.querySelector('svg')?.getAttribute('aria-hidden') === 'true'),
    ).toBe(true)
  })
})

describe('the breadcrumb (ui.md, section 5)', () => {
  const crumbs = crumbsOf(
    'applications/checkout/prd/arch/checkout-v2.md',
    'applications',
    'checkout',
    stepsOf('applications/checkout/prd/arch/checkout-v2.md'),
  )
  test('the crumbs of a document: its collection, then each folder after it, then the file', () => {
    expect(crumbs.map((crumb) => crumb.name)).toEqual(['checkout', 'prd', 'arch', 'checkout-v2.md'])
  })
  test('each step is a link but the last, and a folder step opens the collection in that folder', async () => {
    const drawn = await drawIn(<Breadcrumb crumbs={crumbs} />)
    const links = [...drawn.container.querySelectorAll('a')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])
    expect(links).toEqual([
      ['checkout', '/c/applications/checkout'],
      ['prd', '/c/applications/checkout?path=applications%2Fcheckout%2Fprd'],
      ['arch', '/c/applications/checkout?path=applications%2Fcheckout%2Fprd%2Farch'],
    ])
    expect(drawn.container.querySelector('[aria-current="page"]')?.textContent).toBe(
      'checkout-v2.md',
    )
  })
  test('the first step may lead to the collections of a kind, and a step may lead nowhere', async () => {
    const drawn = await drawIn(
      <Breadcrumb
        crumbs={[
          { name: 'Applications', where: { route: 'kinds', kind: 'applications' } },
          { name: 'nowhere' },
          { name: 'Checkout' },
        ]}
      />,
    )
    const links = [...drawn.container.querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/c/applications'])
    // A step that leads nowhere is text; only the last says it is the page.
    const texts = [...drawn.container.querySelectorAll('span')]
    expect(texts.map((text) => [text.textContent, text.getAttribute('aria-current')])).toEqual([
      ['nowhere', null],
      ['Checkout', 'page'],
    ])
  })
})

describe('the empty state of a screen (ui.md, section 8)', () => {
  test('a short sentence, the action that fixes it, and what a person may need to know', async () => {
    const drawn = await drawIn(
      <EmptyState
        sentence="No documents yet."
        action={<button type="button">Reset</button>}
        note="The button to create one comes with the next screens."
      />,
    )
    const state = drawn.container.querySelector('[role="status"]')
    expect(state?.textContent).toBe(
      'No documents yet.The button to create one comes with the next screens.Reset',
    )
  })
  test('a sentence alone', async () => {
    const drawn = await drawIn(<EmptyState sentence="Nothing here." />)
    expect(drawn.container.querySelector('[role="status"]')?.textContent).toBe('Nothing here.')
  })
})

describe('the Facts card (ui.md, sections 4 and 6.4)', () => {
  test('a field of the type names one string, or each of a list; anything else names nothing', () => {
    expect(stringsOf('P1')).toEqual(['P1'])
    expect(stringsOf(['a', 'b'])).toEqual(['a', 'b'])
    expect(stringsOf(['a', 7, '', null, 'b'])).toEqual(['a', 'b'])
    expect(stringsOf('')).toEqual([])
    expect(stringsOf(7)).toEqual([])
    expect(stringsOf(null)).toEqual([])
    expect(stringsOf({ a: 'a' })).toEqual([])
    expect(stringsOf(undefined)).toEqual([])
  })
  test('each type has the fields of its block, in the order of the header', () => {
    expect(Object.keys(FIELDS).sort()).toEqual([
      'adr',
      'architecture',
      'guide',
      'prd',
      'rfc',
      'runbook',
    ])
    expect(FIELDS.prd.map((field) => field.name)).toEqual([
      'priority',
      'initiative',
      'applications',
      'infrastructure',
      'stakeholders',
    ])
    expect(FIELDS.architecture.map((field) => field.shown)).toEqual([
      'text',
      'text',
      'collections',
      'collections',
      'collections',
      'documents',
      'text',
    ])
    expect(FIELDS.adr.every((field) => field.shown === 'text')).toBe(true)
    expect(FIELDS.rfc.map((field) => field.shown)).toEqual(['text', 'outside'])
    expect(FIELDS.runbook.map((field) => field.name)).toEqual(['applications', 'infrastructure'])
    expect(FIELDS.guide).toEqual([
      { name: 'applies_to', label: 'Applies to', shown: 'collections' },
    ])
  })
  test('a PRD: its priority and its stakeholders as text, and each collection and document it names as a link', async () => {
    const drawn = await drawIn(<Facts header={aDocument().header} />)
    const facts = [...drawn.container.querySelectorAll('.bp-fact')].map((fact) => [
      fact.querySelector('dt')?.textContent,
      fact.querySelector('dd')?.textContent,
    ])
    // A field that is not set (an empty list) is not shown.
    expect(facts).toEqual([
      ['Priority', 'P1'],
      ['Initiative', 'initiatives/psd2'],
      ['Applications', 'applications/checkout'],
      ['Stakeholders', 'payments-platform'],
    ])
    const links = [...drawn.container.querySelectorAll('dd a')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])
    expect(links).toEqual([
      ['initiatives/psd2', '/c/initiatives/psd2'],
      ['applications/checkout', '/c/applications/checkout'],
    ])
  })
  test('an architecture: its decisions are links to the documents they name', async () => {
    const header = aDocument({ type: 'architecture' }).header
    const drawn = await drawIn(<Facts header={header} />)
    const links = [...drawn.container.querySelectorAll('dd a')].map((link) =>
      link.getAttribute('href'),
    )
    expect(links).toContain('/d/applications/checkout/adr/2026-11-12-use-outbox-for-events.md')
    expect(drawn.container.textContent).toContain('Levelcontainer')
  })
  test('an ADR, an RFC and a runbook', async () => {
    const adr = await drawIn(<Facts header={aDocument({ type: 'adr' }).header} />)
    expect([...adr.container.querySelectorAll('.bp-fact dd')].map((dd) => dd.textContent)).toEqual([
      '2026-11-12',
      'alice',
    ])
    const rfc = await drawIn(<Facts header={aDocument({ type: 'rfc' }).header} />)
    const outside = rfc.container.querySelector('dd a')
    expect(outside?.getAttribute('href')).toBe('https://example.atlassian.net/browse/PAY-142')
    expect(outside?.getAttribute('target')).toBe('_blank')
    expect(outside?.getAttribute('rel')).toContain('noopener')
    const runbook = await drawIn(<Facts header={aDocument({ type: 'runbook' }).header} />)
    expect(
      [...runbook.container.querySelectorAll('.bp-fact')].map(
        (fact) => fact.querySelector('dt')?.textContent,
      ),
    ).toEqual(['Applications'])
  })
  test('several values of one field are told apart by commas', async () => {
    const header = aDocument({ type: 'architecture' }).header
    const drawn = await drawIn(
      <Facts
        header={
          {
            ...header,
            architecture: {
              ...(header.architecture as Record<string, unknown>),
              views: ['container', 'runtime', 'container'],
            },
          } as Header
        }
      />,
    )
    const views = [...drawn.container.querySelectorAll('.bp-fact')].find((fact) =>
      fact.textContent?.startsWith('Views'),
    )
    expect(views?.querySelector('dd')?.textContent).toBe('container, runtime, container')
  })
  test('a type with none of its fields set shows a sentence, as does a header without its block', async () => {
    const header = aDocument({ type: 'adr' }).header
    const empty = await drawIn(
      <Facts
        header={
          {
            ...header,
            adr: { date: '', decision_makers: [], consulted: [], informed: [] },
          } as Header
        }
      />,
    )
    expect(empty.container.textContent).toContain('No field of its type is set.')
    // The API holds every block to its schema; a header that gave none is read as one with nothing set.
    const none = await drawIn(<Facts header={{ ...header, adr: null } as unknown as Header} />)
    expect(none.container.textContent).toContain('No field of its type is set.')
  })
})

describe('the band above a document (ui.md, section 6.4)', () => {
  const band = (more: Partial<Parameters<typeof HeaderBand>[0]> = {}) => (
    <HeaderBand type="prd" status="in-review" stage={undefined} title="Checkout v2" {...more}>
      <p>owners: payments-platform</p>
    </HeaderBand>
  )
  test('the badges of the type and the status, the title, and the line under it', async () => {
    const drawn = await drawIn(band())
    expect(drawn.container.querySelector('[data-status="in-review"]')?.textContent).toBe(
      'in-review',
    )
    expect(drawn.container.querySelector('.bp-type')?.textContent).toBe('prd')
    expect(drawn.container.querySelector('h1')?.textContent).toBe('Checkout v2')
    expect(drawn.container.textContent).toContain('owners: payments-platform')
  })
  test('a stage, when the document has one, is a badge beside the status', async () => {
    const drawn = await drawIn(band({ stage: 'deferred' }))
    expect(drawn.container.querySelector('.bp-stage')?.textContent).toBe('deferred')
  })
  test('a deprecated document has its title struck through', async () => {
    const drawn = await drawIn(band({ status: 'deprecated' }))
    expect(drawn.container.querySelector('h1 s')?.textContent).toBe('Checkout v2')
  })
  test('a superseded document is followed by what supersedes it, and the actions stand at the right', async () => {
    const drawn = await drawIn(
      band({
        status: 'superseded',
        supersededBy: (
          <>
            superseded by <a href="/d/x">x.md</a>
          </>
        ),
        actions: <button type="button">Download</button>,
      }),
    )
    expect(drawn.container.querySelector('.bp-superseded')?.textContent?.trim()).toBe(
      'superseded by x.md',
    )
    expect(drawn.container.querySelector('.bp-band-actions')?.textContent).toBe('Download')
  })
})

describe('the mark of the index state (ui.md, sections 7.4 and 8)', () => {
  const prd = aDocument()
  test('what each state says, for the pointer and for a screen reader', () => {
    expect(detailsOf({ ...prd, index_status: 'pending' })).toContain('Queued for indexing')
    expect(detailsOf({ ...prd, index_status: 'indexing' })).toContain('Being indexed')
    expect(detailsOf({ ...prd, index_status: 'indexed', indexed_revision: 4 })).toBe(
      'Indexed: revision 4.',
    )
    expect(detailsOf({ ...prd, index_status: 'indexed', indexed_revision: null })).toBe('Indexed.')
    expect(detailsOf({ ...prd, index_status: 'failed' })).toContain('Indexing failed')
  })
  test('the state is written beside its details, and a change of it is told to a screen reader', async () => {
    const drawn = await drawIn(
      <>
        <IndexStateMark
          api={{ document: async () => prd }}
          document={{ ...prd, index_status: 'pending' }}
        />
        <IndexStateMark
          api={{ document: async () => prd }}
          document={{ ...prd, index_status: 'indexing' }}
        />
        <IndexStateMark
          api={{ document: async () => prd }}
          document={{ ...prd, index_status: 'indexed' }}
        />
        <IndexStateMark
          api={{ document: async () => prd }}
          document={{ ...prd, index_status: 'failed' }}
        />
      </>,
    )
    const marks = [...drawn.container.querySelectorAll('.bp-index')]
    expect(
      marks.map((mark) => [
        mark.querySelector('[role="status"]')?.textContent,
        mark.getAttribute('data-index-status'),
      ]),
    ).toEqual([
      [
        'Index: queued. Queued for indexing: the document is not found by search until a worker has indexed it.',
        'pending',
      ],
      [
        'Index: indexing. Being indexed: the document is not found by search until the worker is done.',
        'indexing',
      ],
      ['Index: indexed. Indexed: revision 4.', 'indexed'],
      [
        'Index: failed. Indexing failed: the document is not found by search. It can still be read.',
        'failed',
      ],
    ])
    // The details are for the pointer as well.
    expect(marks[0]?.getAttribute('title')).toBe(detailsOf({ ...prd, index_status: 'pending' }))
    expect(marks[3]?.getAttribute('title')).toBe(detailsOf({ ...prd, index_status: 'failed' }))
  })
  test('the mark of a row reads nothing again: it listens for nobody', async () => {
    let asked = 0
    const timers = manualTimers()
    await drawIn(
      <IndexStateMark
        api={{
          document: async () => {
            asked += 1
            return prd
          },
        }}
        document={{ ...prd, index_status: 'pending' }}
        schedule={timers.schedule}
      />,
    )
    expect(asked).toBe(0)
    expect(timers.timers).toHaveLength(0)
  })
  test('while the document waits, it is read again every few seconds until it no longer waits', async () => {
    const answers: Document[] = [
      { ...prd, index_status: 'pending' },
      { ...prd, index_status: 'indexing' },
      { ...prd, index_status: 'indexed', indexed_revision: 4 },
    ]
    let asked = 0
    const read: unknown[] = []
    const timers = manualTimers()
    await drawIn(
      <IndexStateMark
        api={{
          document: async () => {
            const next = answers[asked]
            asked += 1
            return next ?? prd
          },
        }}
        document={{ ...prd, index_status: 'pending' }}
        onRead={(next) => read.push(next)}
        schedule={timers.schedule}
      />,
    )
    // Nothing is asked before the first few seconds have passed.
    expect(asked).toBe(0)
    expect(timers.timers.map((timer) => timer.ms)).toEqual([INDEX_POLL_MS])
    await timers.fire()
    expect(asked).toBe(1)
    // Still waiting: asked again.
    expect(timers.live()).toBe(1)
    await timers.fire()
    expect(asked).toBe(2)
    await timers.fire()
    expect(read.map((next) => (next as { index_status: string }).index_status)).toEqual([
      'pending',
      'indexing',
      'indexed',
    ])
    // Indexed: nothing more is asked.
    expect(timers.live()).toBe(0)
    await expect(timers.fire()).rejects.toThrow('nothing was asked to run')
  })
  test('the API asks to wait longer on a 429, and is asked again then; another refusal is waited out as usual', async () => {
    const answers: (ApiProblemError | Document)[] = [
      aRefusal(429, 'Too Many Requests', { retryAfter: 7 }),
      aRefusal(503, 'Service not ready'),
      { ...prd, index_status: 'indexed' },
    ]
    let asked = 0
    const timers = manualTimers()
    await drawIn(
      <IndexStateMark
        api={{
          document: async () => {
            const next = answers[asked]
            asked += 1
            if (next instanceof Error) throw next
            return next ?? prd
          },
        }}
        document={{ ...prd, index_status: 'pending' }}
        onRead={() => {}}
        schedule={timers.schedule}
      />,
    )
    await timers.fire()
    expect(timers.timers.at(-1)?.ms).toBe(7_000)
    await timers.fire()
    expect(timers.timers.at(-1)?.ms).toBe(INDEX_POLL_MS)
    await timers.fire()
    expect(timers.live()).toBe(0)
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    keepCredentials({ authorization: 'Basic YWxpY2U6d29uZGVybGFuZA==' })
    const timers = manualTimers()
    const drawn = await drawIn(
      <IndexStateMark
        api={{
          document: async () => {
            throw aRefusal(401, 'Unauthorized')
          },
        }}
        document={{ ...prd, index_status: 'pending' }}
        onRead={() => {}}
        schedule={timers.schedule}
      />,
    )
    await timers.fire()
    await waitFor(() => expect(drawn.container.textContent).toContain('The sign-in page'))
    expect(drawn.at()).toContain('/signin?redirect=')
    expect(readCredentials()).toBeUndefined()
    expect(timers.live()).toBe(0)
  })
  test('a page that goes away asks no more', async () => {
    let asked = 0
    const timers = manualTimers()
    const drawn = await drawIn(
      <IndexStateMark
        api={{
          document: async () => {
            asked += 1
            return prd
          },
        }}
        document={{ ...prd, index_status: 'pending' }}
        onRead={() => {}}
        schedule={timers.schedule}
      />,
    )
    drawn.takeDown()
    expect(timers.live()).toBe(0)
    expect(asked).toBe(0)
  })
})

describe('why an indexing failed (ui.md, section 7.4)', () => {
  const prd = { id: IDs.prd, revision: 4 }
  test('the error of the last attempt of the job of the revision shown, read from the jobs that are dead', async () => {
    const asked: unknown[] = []
    const drawn = await drawIn(
      <IndexFailure
        api={{
          jobs: async (query) => {
            asked.push(query)
            return {
              jobs: [
                aJob({ revision: 3, last_error: 'the older' }),
                aJob({ last_error: 'The Markdown parser took longer than 30 s' }),
              ],
              next_cursor: null,
            }
          },
        }}
        document={prd}
      />,
    )
    expect(drawn.container.textContent).toContain('Reading why the indexing failed')
    await waitFor(() =>
      expect(drawn.container.textContent).toContain('The Markdown parser took longer than 30 s'),
    )
    expect(asked).toEqual([{ status: 'dead', document_id: IDs.prd, limit: 5 }])
    expect(drawn.container.textContent).toContain(
      'The document can be read. The last attempt of its indexing said:',
    )
    expect(drawn.container.textContent).toContain(
      'The button to try the indexing again comes with the screens that write.',
    )
    expect(drawn.container.querySelector('.bp-index-error')?.textContent).toBe(
      'The Markdown parser took longer than 30 s',
    )
  })
  test('when the API gives no job for the document', async () => {
    const drawn = await drawIn(
      <IndexFailure api={{ jobs: async () => ({ jobs: [], next_cursor: null }) }} document={prd} />,
    )
    await waitFor(() =>
      expect(drawn.container.textContent).toContain('The API gives no error for it.'),
    )
  })
  test('what could not be read is said, and Retry asks again', async () => {
    let asked = 0
    const drawn = await drawIn(
      <IndexFailure
        api={{
          jobs: async () => {
            asked += 1
            if (asked === 1) throw aRefusal(500, 'Internal Server Error', { requestId: 'req-7' })
            return { jobs: [aJob()], next_cursor: null }
          },
        }}
        document={prd}
      />,
    )
    await waitFor(() =>
      expect(drawn.container.textContent).toContain('Why the indexing failed could not be read.'),
    )
    expect(drawn.container.textContent).toContain('req-7')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(drawn.container.textContent).toContain('The Markdown parser took longer than 30 s'),
    )
    expect(asked).toBe(2)
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    keepCredentials({ authorization: 'Basic YWxpY2U6d29uZGVybGFuZA==' })
    const drawn = await drawIn(
      <IndexFailure
        api={{
          jobs: async () => {
            throw aRefusal(401, 'Unauthorized')
          },
        }}
        document={prd}
      />,
    )
    await waitFor(() => expect(drawn.container.textContent).toContain('The sign-in page'))
    expect(readCredentials()).toBeUndefined()
  })
  test('an answer that comes after the panel is gone is dropped', async () => {
    let answer: (value: { jobs: []; next_cursor: null }) => void = () => {}
    const drawn = await drawIn(
      <IndexFailure
        api={{
          jobs: () =>
            new Promise((done) => {
              answer = done
            }),
        }}
        document={prd}
      />,
    )
    drawn.takeDown()
    answer({ jobs: [], next_cursor: null })
    await new Promise((done) => setTimeout(done, 0))
    expect(document.body.textContent).not.toContain('The API gives no error for it.')
  })
})
