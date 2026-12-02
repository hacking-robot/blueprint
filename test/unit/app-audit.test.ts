import { describe, expect, test } from 'bun:test'
import { auditCursorAfter } from '../../src/domain/audit'
import { cursorOf } from '../../src/domain/cursor'
import { problemTypes } from '../../src/domain/problems'
import { EXAMPLES } from '../../src/routes/openapi'
import { createTestApp, HUMANS } from '../helpers/app'
import { anAuditEvent } from '../helpers/audit'
import { basicCredentials, fakeToken } from '../helpers/auth'

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
const asAlice = () => ({ Authorization: basicCredentials('alice', HUMANS.alice) })

async function problemOf(response: Response) {
  return (await response.json()) as {
    type: string
    title: string
    status: number
    detail?: string
    request_id: string
    errors?: { path: string; message: string }[]
  }
}

const problemType = (name: string) => `https://blueprint.example/problems/${name}`

const DOCUMENT = EXAMPLES.document.id
const CLIENT = EXAMPLES.client.id
const OTHER = '01a228e7-8402-7e42-8a6b-0a1b2c3d4e5f'

interface Page {
  events: { id: string; action: string; actor: string; ts: string }[]
  next_cursor: string | null
}

const pageOf = async (response: Response): Promise<Page> => (await response.json()) as Page

/** Six events, the oldest first, three to a millisecond. */
const IDS = [
  '01a228c3-b80a-7e41-9a6b-000000000001',
  '01a228c5-0000-7e41-9a6b-000000000002',
  '01a228c6-0000-7e41-9a6b-000000000003',
  '01a228c7-0000-7e41-9a6b-000000000004',
  '01a228c8-0000-7e41-9a6b-000000000005',
  '01a228c9-0000-7e41-9a6b-000000000006',
] as const
const TIMES = [
  '2026-11-29T19:24:05.000Z',
  '2026-11-29T19:31:12.000Z',
  '2026-11-29T19:31:12.000Z',
  '2026-11-29T19:40:27.000Z',
  '2026-11-29T19:52:40.000Z',
  '2026-11-29T19:52:40.000Z',
] as const

/** The stand-in with the six events, by three actors and of four actions, about two documents. */
function seeded() {
  const setup = createTestApp()
  const actors = ['my-pipeline', 'alice', 'bob'] as const
  const actions = [
    'document.created',
    'document.updated',
    'document.moved',
    'document.deleted',
  ] as const
  setup.audit.events = IDS.map((id, at) =>
    anAuditEvent({
      id,
      ts: TIMES[at] ?? '',
      action: actions[at % 4] ?? 'document.updated',
      actor: actors[at % 3] ?? 'alice',
      // A human account has no client.
      client_id: at % 3 === 0 ? CLIENT : null,
      document_id: at % 2 === 0 ? DOCUMENT : OTHER,
      revision: at + 1,
    }),
  )
  return setup
}

describe('the audit log: who may read it', () => {
  test('needs credentials', async () => {
    const { app } = createTestApp()
    expect((await app.request('/v1/audit')).status).toBe(401)
    expect((await app.request(`/v1/audit?document=${DOCUMENT}`)).status).toBe(401)
  })

  test('a person may read it, because a person needs no scope', async () => {
    const { app } = createTestApp()
    const response = await app.request('/v1/audit', { headers: asAlice() })
    expect(response.status).toBe(200)
  })

  test('is administration: a service client needs the admin scope, and no other', async () => {
    const { app, auth } = createTestApp()
    auth.add('reader', ['docs:read'])
    auth.add('writer', [
      'docs:read',
      'docs:write',
      'docs:delete',
      'assets:write',
      'collections:admin',
    ])
    for (const name of ['reader', 'writer']) {
      const refused = await app.request(`/v1/audit?document=${DOCUMENT}`, {
        headers: bearer(fakeToken(name)),
      })
      expect(refused.status, name).toBe(403)
      const problem = await problemOf(refused)
      expect(problem.type, name).toBe(problemType(problemTypes.forbidden))
      expect(problem.detail, name).toContain('"admin"')
    }
    // The events of one document are the same administration.
    const boss = auth.add('boss', ['admin'])
    expect((await app.request('/v1/audit', { headers: bearer(boss.token) })).status).toBe(200)
  })
})

describe('listing audit events', () => {
  test('answers the events the newest first, with no cursor after the last', async () => {
    const { app, audit } = seeded()
    const response = await app.request(`/v1/audit?document=${DOCUMENT}`, { headers: asAlice() })
    expect(response.status).toBe(200)
    // A page is revalidated with the service before a cache reuses it.
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    const page = await pageOf(response)
    // Of the document: the first, the third and the fifth; the newest first.
    expect(page.events.map((event) => event.id.slice(-1))).toEqual(['5', '3', '1'])
    expect(page.next_cursor).toBeNull()
    // Every field of an event is answered.
    expect(Object.keys(page.events[0] ?? {}).sort()).toEqual([
      'action',
      'actor',
      'client_id',
      'detail',
      'document_id',
      'id',
      'request_id',
      'revision',
      'ts',
    ])
    // The filters were read once, as the route validates them, and nothing else was sent.
    expect(audit.calls).toEqual([
      { filter: { documentId: DOCUMENT }, limit: undefined, cursor: undefined },
    ])
  })

  test('sends the filters, the page size and the cursor to the service', async () => {
    const { app, audit } = createTestApp()
    const cursor = auditCursorAfter({ ts: '2026-11-29T19:40:27.123456Z', id: IDS[3] ?? '' })
    const query = new URLSearchParams({
      document: DOCUMENT,
      client: CLIENT,
      from: '2026-11-29',
      to: '2026-11-30T10:00:00Z',
      limit: '2',
      cursor,
    })
    // A filter that may be sent more than once is.
    query.append('actor', 'my-pipeline')
    query.append('actor', 'alice')
    query.append('action', 'document.updated')
    query.append('action', 'document.moved')
    const response = await app.request(`/v1/audit?${query}`, { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(audit.calls).toEqual([
      {
        filter: {
          documentId: DOCUMENT,
          clientId: CLIENT,
          actors: ['my-pipeline', 'alice'],
          actions: ['document.updated', 'document.moved'],
          from: '2026-11-29T00:00:00.000000Z',
          to: '2026-11-30T10:00:00.000000Z',
        },
        limit: 2,
        cursor,
      },
    ])
  })

  test('reads an identifier without regard to the case of its letters, as the service spells it', async () => {
    const { app, audit } = createTestApp()
    const response = await app.request(`/v1/audit?document=${DOCUMENT.toUpperCase()}`, {
      headers: asAlice(),
    })
    expect(response.status).toBe(200)
    expect(audit.calls[0]?.filter.documentId).toBe(DOCUMENT.toUpperCase())
  })

  test('pages with a cursor that names the last event of the page before', async () => {
    const { app } = seeded()
    const first = await pageOf(await app.request('/v1/audit?limit=4', { headers: asAlice() }))
    expect(first.events.map((event) => event.id.slice(-1))).toEqual(['6', '5', '4', '3'])
    expect(first.next_cursor).toBe(
      auditCursorAfter({ ts: '2026-11-29T19:31:12.000000Z', id: IDS[2] ?? '' }),
    )
    const second = await pageOf(
      await app.request(`/v1/audit?limit=4&cursor=${first.next_cursor}`, { headers: asAlice() }),
    )
    expect(second.events.map((event) => event.id.slice(-1))).toEqual(['2', '1'])
    expect(second.next_cursor).toBeNull()
    // A last page that is exactly full says that nothing follows.
    const full = await pageOf(await app.request('/v1/audit?limit=3', { headers: asAlice() }))
    expect(full.events).toHaveLength(3)
    const last = await pageOf(
      await app.request(`/v1/audit?limit=3&cursor=${full.next_cursor}`, { headers: asAlice() }),
    )
    expect(last.events).toHaveLength(3)
    expect(last.next_cursor).toBeNull()
  })

  test('refuses a cursor this service did not give, as a problem about query.cursor', async () => {
    const { app, audit } = createTestApp()
    for (const cursor of [
      'bm90IGEgY3Vyc29y',
      // A time cut to the millisecond: the store keeps microseconds, and a walk from it would skip events.
      cursorOf({ ts: '2026-11-29T19:40:27.123Z', id: IDS[3] }),
      cursorOf({ id: IDS[3] }),
      cursorOf({ ts: '2026-11-29T19:40:27.123456Z' }),
    ]) {
      const response = await app.request(`/v1/audit?cursor=${cursor}`, { headers: asAlice() })
      expect(response.status, cursor).toBe(400)
      const problem = await problemOf(response)
      expect(problem.type, cursor).toBe(problemType(problemTypes.requestValidation))
      expect(problem.errors, cursor).toEqual([
        {
          path: 'query.cursor',
          message: 'is not a cursor this service gave. Send the next_cursor of an answer as it is',
        },
      ])
    }
    // The stand-in records the call before it refuses the cursor, as a service that logs would.
    expect(audit.calls).toHaveLength(4)
  })

  test('refuses what the query does not name, a parameter sent twice, and a value at fault', async () => {
    const { app } = createTestApp()
    // An unknown key of a strict object is reported at the root, `query`, and not at the key.
    const refused: [string, [path: string, contains?: string][]][] = [
      ['?document_id=x', [['query']]],
      ['?document=checkout', [['query.document', 'uuid']]],
      ['?client=checkout', [['query.client', 'uuid']]],
      [`?actor=${'a'.repeat(129)}`, [['query.actor', 'longer than']]],
      ['?actor=', [['query.actor', 'empty']]],
      ['?action=document.updatd', [['query.action', 'document.updated']]],
      ['?from=yesterday', [['query.from', 'day']]],
      ['?from=0000-01-01', [['query.from', '0000']]],
      ['?to=0000-01-01', [['query.to', '0000']]],
      ['?from=2026-11-30&to=2026-11-29', [['query.to', 'not after from']]],
      ['?from=2026-11-29&to=2026-11-29', [['query.to', 'not after from']]],
      ['?limit=0', [['query.limit', '1 or more']]],
      ['?limit=201', [['query.limit', 'at most 200']]],
      ['?limit=abc', [['query.limit', 'number']]],
      ['?cursor=', [['query.cursor', 'empty']]],
      [`?document=${DOCUMENT}&document=${OTHER}`, [['query.document', 'more than once']]],
      [`?client=${CLIENT}&client=${CLIENT}`, [['query.client', 'more than once']]],
      ['?from=2026-11-29&from=2026-11-30', [['query.from', 'more than once']]],
      ['?limit=5&limit=6', [['query.limit', 'more than once']]],
    ]
    for (const [query, expected] of refused) {
      const response = await app.request(`/v1/audit${query}`, { headers: asAlice() })
      expect(response.status, query).toBe(400)
      const problem = await problemOf(response)
      expect(problem.type, query).toBe(problemType(problemTypes.requestValidation))
      expect(problem.request_id, query).toBe(response.headers.get('X-Request-Id') ?? '')
      expect(
        problem.errors?.map((issue) => issue.path),
        query,
      ).toEqual(expected.map(([path]) => path))
      for (const [path, contains] of expected) {
        if (contains === undefined) continue
        const message = problem.errors?.find((issue) => issue.path === path)?.message ?? ''
        expect(message.toLowerCase(), query).toContain(contains.toLowerCase())
      }
    }
  })

  test('takes several values of actor and of action, and both bounds of a range', async () => {
    const { app, audit } = createTestApp()
    const response = await app.request(
      `/v1/audit?actor=my-pipeline&actor=alice&action=document.created&action=document.deleted&from=2026-11-29&to=2026-11-30`,
      { headers: asAlice() },
    )
    expect(response.status).toBe(200)
    expect(audit.calls[0]?.filter.actions).toEqual(['document.created', 'document.deleted'])
  })

  test('keeps year-10000 sub-microsecond bounds accurate in the stand-in service', async () => {
    const { app } = seeded()
    const afterAll = await pageOf(
      await app.request('/v1/audit?from=9999-12-31T23:59:59.9999999Z', { headers: asAlice() }),
    )
    expect(afterAll.events).toEqual([])
    const beforeAll = await pageOf(
      await app.request('/v1/audit?to=9999-12-31T23:59:59.9999999Z', { headers: asAlice() }),
    )
    expect(beforeAll.events).toHaveLength(IDS.length)
  })

  test('answers the example of the reference, as the reference sends it', async () => {
    const { app } = createTestApp()
    const query = new URLSearchParams()
    for (const [name, value] of Object.entries(EXAMPLES.auditList.request)) {
      for (const one of Array.isArray(value) ? value : [value]) query.append(name, String(one))
    }
    const response = await app.request(`/v1/audit?${query}`, { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(EXAMPLES.auditList.answer)
  })
})
