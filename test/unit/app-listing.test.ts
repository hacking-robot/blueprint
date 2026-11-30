import { describe, expect, test } from 'bun:test'
import { cursorOf } from '../../src/domain/cursor'
import type { DocumentView } from '../../src/domain/documents'
import { NOT_A_CURSOR } from '../../src/domain/listing'
import { problemTypes } from '../../src/domain/problems'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { aDocument, EXAMPLE_DOCUMENT, type FakeDocument } from '../helpers/document'

/**
 * The routes of the listing and of the folders (R1.7), through the application
 * with the stand-in of the service: what each answers, what it refuses, what
 * it asks of the service, and who may ask for the documents that are deleted.
 * The order and the cursor are the stand-in's, which applies the rules of the
 * domain; the integration tests hold the store to them.
 */

type TestApp = ReturnType<typeof createTestApp>['app']

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
const asAlice = () => ({ Authorization: basicCredentials('alice', HUMANS.alice) })
const alice = { kind: 'human', name: 'alice' } as const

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
const errorsOf = async (response: Response) =>
  ((await problemOf(response)).errors ?? []).map((issue) => [issue.path, issue.message] as const)

interface Listed {
  id: string
  path: string
  deleted_at: string | null
  aliases: string[]
  header: Record<string, unknown>
}
interface Page {
  documents: Listed[]
  next_cursor: string | null
  count: number | null
}

const at = (minute: number) => `2026-11-29T12:${String(minute).padStart(2, '0')}:00.000Z`
const idOf = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`

interface Seed {
  path: string
  title: string
  status: string
  stage?: string
  milestone?: string
  tags?: string[]
  labels?: Record<string, string>
  owners?: string[]
  summary?: string
  updated: string
}

/** A document of the listing of the tests, as the stand-in holds it. */
function listed(n: number, seed: Seed): FakeDocument {
  const view = {
    id: idOf(n),
    path: seed.path,
    collection: seed.path.split('/').slice(0, 2).join('/'),
    created_at: at(0),
    updated_at: seed.updated,
    header: {
      ...EXAMPLE_DOCUMENT.header,
      status: seed.status,
      owners: seed.owners ?? ['payments-platform'],
      tags: seed.tags ?? [],
      labels: seed.labels ?? {},
      ...(seed.stage === undefined ? {} : { stage: seed.stage }),
      ...(seed.milestone === undefined ? {} : { milestone: seed.milestone }),
      ...(seed.summary === undefined ? {} : { summary: seed.summary }),
      title: seed.title,
    },
  } as unknown as Partial<DocumentView>
  return aDocument(view)
}

/**
 * Seven documents: six of the collection of the examples, in three folders,
 * and one of another collection. The number of each is the order in which
 * they were written, and their ids end in it.
 */
const SEED: Record<number, Seed> = {
  1: {
    path: 'applications/checkout/prd/Zebra.md',
    title: 'Zebra',
    status: 'draft',
    milestone: 'v2',
    tags: ['a'],
    labels: { team: 'x' },
    summary: 'Reconcile the payments of a day',
    updated: at(10),
  },
  2: {
    path: 'applications/checkout/prd/apple.md',
    title: 'apple pie',
    status: 'in-review',
    stage: 'not-started',
    tags: ['a', 'b'],
    labels: { team: 'y' },
    owners: ['alice'],
    updated: at(20),
  },
  3: {
    path: 'applications/checkout/adr/12.md',
    title: 'ADR 12',
    status: 'approved',
    stage: 'in-progress',
    milestone: 'v10',
    owners: ['payments-platform', 'bob'],
    updated: at(30),
  },
  4: {
    path: 'applications/checkout/adr/3.md',
    title: 'adr 3',
    status: 'draft',
    milestone: 'V1',
    tags: ['b'],
    labels: { team: 'x', area: 'q1' },
    owners: ['bob'],
    updated: at(15),
  },
  5: {
    path: 'applications/checkout/runbooks/deploy.md',
    title: 'Deploy checkout',
    status: 'rejected',
    stage: 'implemented',
    milestone: 'v1.1',
    tags: ['deploy'],
    updated: at(5),
  },
  6: {
    path: 'applications/ledger/prd/report.md',
    title: 'Ledger report',
    status: 'draft',
    tags: ['report'],
    labels: { team: 'z' },
    owners: ['ledger-team'],
    updated: at(25),
  },
  7: {
    path: 'applications/checkout/adr/2026/dec.md',
    title: 'December notes',
    status: 'withdrawn',
    updated: at(7),
  },
}

function seeded() {
  const test = createTestApp()
  for (const [n, seed] of Object.entries(SEED)) test.documents.add(listed(Number(n), seed))
  return test
}

/** The ids of the documents a listing answers, in their order. */
async function idsOf(app: TestApp, query: string, headers: Record<string, string> = asAlice()) {
  const response = await app.request(`/v1/documents${query === '' ? '' : `?${query}`}`, { headers })
  expect(response.status, query).toBe(200)
  const page = (await response.json()) as Page
  return page.documents.map((document) => Number(document.id.slice(-1)))
}

describe('the listing', () => {
  test('needs credentials, and the scope docs:read', async () => {
    const { app, auth } = seeded()
    expect((await app.request('/v1/documents')).status).toBe(401)
    const reader = auth.add('reader', ['docs:read'])
    const writer = auth.add('writer', ['docs:write'])
    const refused = await app.request('/v1/documents', { headers: bearer(writer.token) })
    expect(refused.status).toBe(403)
    // A body is read once.
    const problem = await problemOf(refused)
    expect(problem.type).toBe(problemType(problemTypes.forbidden))
    expect(problem.detail).toContain('docs:read')
    expect((await app.request('/v1/documents', { headers: bearer(reader.token) })).status).toBe(200)
    // A caller without the scope is answered about the scope before anything is read of the query.
    const wrongQuery = await app.request('/v1/documents?bogus=1', { headers: bearer(writer.token) })
    expect(wrongQuery.status).toBe(403)
  })

  test('answers the documents that are not deleted, the newest first, and says to revalidate before a cache reuses the page', async () => {
    const { app } = seeded()
    const response = await app.request('/v1/documents', { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(response.headers.get('Content-Type')).toBe('application/json')
    const page = (await response.json()) as Page
    expect(page.documents.map((document) => Number(document.id.slice(-1)))).toEqual([
      3, 6, 2, 4, 1, 7, 5,
    ])
    // No cursor after the last page, and no count unless it was asked for.
    expect(page.next_cursor).toBeNull()
    expect(page.count).toBeNull()
    // A document is shown as its read shows it, and says it is not deleted.
    const first = page.documents[0] as Listed
    expect(first.deleted_at).toBeNull()
    expect(first.path).toBe('applications/checkout/adr/12.md')
    expect(first).toHaveProperty('header.title', 'ADR 12')
    expect(first).toHaveProperty('revision', 1)
    expect(first).toHaveProperty('aliases', [])
  })

  test('counts the documents the filters match when count=true is sent', async () => {
    const { app } = seeded()
    const response = await app.request(
      '/v1/documents?status=draft&status=in-review&count=true&limit=2',
      {
        headers: asAlice(),
      },
    )
    const page = (await response.json()) as Page
    expect(page.documents).toHaveLength(2)
    expect(page.count).toBe(4)
    expect(page.next_cursor).not.toBeNull()
  })

  test('holds 50 documents a page unless limit says otherwise, and 200 at most', async () => {
    const { app } = seeded()
    expect((await idsOf(app, 'limit=2')).length).toBe(2)
    for (const limit of ['0', '201', '-1', '1.5', 'x', '']) {
      const response = await app.request(`/v1/documents?limit=${limit}`, { headers: asAlice() })
      expect(response.status, limit).toBe(400)
      expect((await errorsOf(response))[0]?.[0]).toBe('query.limit')
    }
  })

  test('gives the service the query as it was validated', async () => {
    const { app, documents } = seeded()
    await app.request(
      '/v1/documents?collection=applications/checkout&collection=applications/ledger&status=draft&status=in-review&sort=title:asc&limit=2&count=true&q=%20pay%20',
      { headers: asAlice() },
    )
    expect(documents.calls.list.at(-1)).toEqual({
      collection: ['applications/checkout', 'applications/ledger'],
      status: ['draft', 'in-review'],
      sort: 'title:asc',
      limit: 2,
      count: 'true',
      q: ' pay ',
    })
    // What was not sent is not there: no default is put in the place of a parameter left out.
    await app.request('/v1/documents', { headers: asAlice() })
    expect(documents.calls.list.at(-1)).toEqual({})
  })

  test('refuses a parameter it does not read, a sort it does not know, and filters that disagree', async () => {
    const { app } = seeded()
    expect(
      await errorsOf(await app.request('/v1/documents?bogus=1', { headers: asAlice() })),
    ).toEqual([['query', 'Unrecognized key: "bogus"']])
    expect(
      await errorsOf(await app.request('/v1/documents?sort=name', { headers: asAlice() })),
    ).toEqual([['query.sort', expect.stringContaining('Write one of updated, created')]])
    expect(
      await errorsOf(await app.request('/v1/documents?only_deleted=true', { headers: asAlice() })),
    ).toEqual([['query.only_deleted', expect.stringContaining('include_deleted=true')]])
    expect(
      await errorsOf(
        await app.request('/v1/documents?updated_after=2026-11-02&updated_before=2026-11-01', {
          headers: asAlice(),
        }),
      ),
    ).toEqual([['query.updated_before', expect.stringContaining('is not after updated_after')]])
  })

  test('refuses a parameter sent more than once where it is read once, saying so', async () => {
    const { app } = seeded()
    for (const parameter of ['limit', 'cursor', 'sort', 'q', 'path', 'count', 'include_deleted']) {
      const response = await app.request(`/v1/documents?${parameter}=a&${parameter}=b`, {
        headers: asAlice(),
      })
      expect(response.status, parameter).toBe(400)
      expect(await errorsOf(response), parameter).toEqual([
        [`query.${parameter}`, 'was sent more than once. Send it once'],
      ])
    }
    // Where it is read more than once, each value is read.
    expect(await idsOf(app, 'status=withdrawn&status=rejected')).toEqual([7, 5])
  })

  test('refuses a cursor that is not one the service gave, or one made for another order', async () => {
    const { app } = seeded()
    for (const cursor of ['not-a-cursor', 'e30', ' WyJhIl0']) {
      const response = await app.request(`/v1/documents?cursor=${encodeURIComponent(cursor)}`, {
        headers: asAlice(),
      })
      expect(response.status, cursor).toBe(400)
      const problem = await problemOf(response)
      expect(problem.errors?.[0]?.path).toBe('query.cursor')
      expect(problem.type).toBe(problemType(problemTypes.requestValidation))
    }
    const first = (await (
      await app.request('/v1/documents?limit=2&sort=title:asc', { headers: asAlice() })
    ).json()) as Page
    expect(first.next_cursor).not.toBeNull()
    const reused = await app.request(
      `/v1/documents?limit=2&sort=title:desc&cursor=${first.next_cursor}`,
      {
        headers: asAlice(),
      },
    )
    expect(reused.status).toBe(400)
    expect((await errorsOf(reused))[0]?.[0]).toBe('query.cursor')
    expect(await idsOf(app, `limit=2&sort=title:asc&cursor=${first.next_cursor}`)).toEqual([2, 7])
  })

  test('refuses a cursor whose key the store could not compare: a null character, or a time the store does not keep', async () => {
    const { app } = seeded()
    const id = idOf(1)
    const crafted = [
      // On every field of text, in both directions of the comparison: the store refuses a null character.
      ...[
        'path:asc',
        'title:desc',
        'milestone:asc',
        'type:asc',
        'status:desc',
        'stage:asc',
      ].flatMap((sort) => ['a\u0000b', '\u0000'].map((key) => ({ sort, key, id }))),
      // A time as Zod reads it and the store refused it: an offset beyond 15:59, and the year 0000.
      // And a time that is not as the service writes one, which no cursor of this service names.
      ...['updated:desc', 'created:asc'].flatMap((sort) =>
        [
          '2026-11-01T10:00:00+18:00',
          '2026-11-01T10:00:00-23:59',
          '0000-01-01T00:00:00.000Z',
          '2026-11-01',
          '2026-11-01T10:00:00Z',
        ].map((key) => ({ sort, key, id })),
      ),
    ]
    for (const { sort, key, id } of crafted) {
      const how = `${sort} with ${JSON.stringify(key)}`
      const response = await app.request(
        `/v1/documents?sort=${sort}&cursor=${encodeURIComponent(cursorOf({ sort, key, id }))}`,
        { headers: asAlice() },
      )
      expect(response.status, how).toBe(400)
      expect(await errorsOf(response), how).toEqual([['query.cursor', NOT_A_CURSOR]])
    }
    // A cursor the service made, with a time as it writes one, is read: the page after the two newest.
    const first = (await (
      await app.request('/v1/documents?limit=2&sort=updated:desc', { headers: asAlice() })
    ).json()) as Page
    expect(await idsOf(app, `limit=2&sort=updated:desc&cursor=${first.next_cursor}`)).toEqual([
      2, 4,
    ])
  })

  test('refuses a time in the year 0000 and a milestone that is blank, on both routes', async () => {
    const { app } = seeded()
    const noYear = 'names the year 0000, which the store does not keep. Its first year is 0001'
    for (const route of [
      '/v1/documents',
      '/v1/documents/folders?collection=applications/checkout',
    ]) {
      for (const parameter of ['updated_after', 'updated_before']) {
        const [path, query] = route.split('?') as [string, string | undefined]
        const response = await app.request(
          `${path}?${query === undefined ? '' : `${query}&`}${parameter}=0000-01-01`,
          { headers: asAlice() },
        )
        expect(response.status, `${route} ${parameter}`).toBe(400)
        expect(await errorsOf(response)).toEqual([[`query.${parameter}`, noYear]])
      }
    }
    // The first year is read, as before.
    expect(
      (await app.request('/v1/documents?updated_before=0001-01-01', { headers: asAlice() })).status,
    ).toBe(200)
    // A milestone that is blank is empty, as the header refuses it; the empty string was refused already. Among several, the one at fault is named by its place.
    expect(
      await errorsOf(await app.request('/v1/documents?milestone=%20', { headers: asAlice() })),
    ).toEqual([['query.milestone', 'is empty']])
    expect(
      await errorsOf(
        await app.request('/v1/documents?milestone=v2&milestone=%20', { headers: asAlice() }),
      ),
    ).toEqual([['query.milestone.1', 'is empty']])
    expect(await idsOf(app, 'milestone=v2&sort=path')).toEqual([1])
  })

  test('walks from page to page following next_cursor, without repeating or skipping a document', async () => {
    const { app } = seeded()
    for (const sort of ['updated:desc', 'title:asc', 'milestone:desc', 'path', 'stage:desc']) {
      const seen: number[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const query = new URLSearchParams({ limit: '2', sort })
        if (cursor !== null) query.set('cursor', cursor)
        const response = await app.request(`/v1/documents?${query}`, { headers: asAlice() })
        expect(response.status, sort).toBe(200)
        const page = (await response.json()) as Page
        expect(page.documents.length, sort).toBeGreaterThan(0)
        seen.push(...page.documents.map((document) => Number(document.id.slice(-1))))
        cursor = page.next_cursor
        pages += 1
      } while (cursor !== null)
      expect(seen.sort(), sort).toEqual([1, 2, 3, 4, 5, 6, 7])
      expect(pages, sort).toBe(4)
    }
  })

  test('orders by the field asked for: titles without regard to the case of their letters, and a document without a milestone last', async () => {
    const { app } = seeded()
    expect(await idsOf(app, 'sort=title')).toEqual([3, 4, 2, 7, 5, 6, 1])
    expect(await idsOf(app, 'sort=title:desc')).toEqual([1, 6, 5, 7, 2, 4, 3])
    expect(await idsOf(app, 'sort=milestone')).toEqual([4, 5, 3, 1, 2, 6, 7])
    expect(await idsOf(app, 'sort=milestone:desc')).toEqual([1, 3, 5, 4, 7, 6, 2])
    // By their bytes: "2026" before "3.md", and "Zebra" before "apple".
    expect(await idsOf(app, 'sort=path')).toEqual([3, 7, 4, 1, 2, 5, 6])
    expect(await idsOf(app, 'sort=status')).toEqual([3, 1, 4, 6, 2, 5, 7])
    // The newest first when the direction is left out for a time.
    expect(await idsOf(app, 'sort=updated:asc')).toEqual([5, 7, 1, 4, 2, 6, 3])
  })

  test('meets every filter, any of the values of one sent more than once, and every label named', async () => {
    const { app } = seeded()
    expect(await idsOf(app, 'collection=applications/checkout')).toEqual([3, 2, 4, 1, 7, 5])
    expect(
      await idsOf(app, 'collection=applications/checkout&collection=applications/ledger'),
    ).toEqual([3, 6, 2, 4, 1, 7, 5])
    expect(await idsOf(app, 'collection=applications/nowhere')).toEqual([])
    expect(await idsOf(app, 'status=draft')).toEqual([6, 4, 1])
    expect(await idsOf(app, 'status=draft&status=in-review')).toEqual([6, 2, 4, 1])
    expect(await idsOf(app, 'stage=not-started&stage=in-progress')).toEqual([3, 2])
    expect(await idsOf(app, 'owner=bob')).toEqual([3, 4])
    expect(await idsOf(app, 'tag=a')).toEqual([2, 1])
    expect(await idsOf(app, 'tag=a&tag=b')).toEqual([2, 4, 1])
    expect(await idsOf(app, 'label=team=x')).toEqual([4, 1])
    expect(await idsOf(app, 'label=team=x&label=area=q1')).toEqual([4])
    // The same label twice, with two values: no document has both.
    expect(await idsOf(app, 'label=team=x&label=team=y')).toEqual([])
    expect(await idsOf(app, 'classification=confidential')).toEqual([3, 6, 2, 4, 1, 7, 5])
    expect(await idsOf(app, 'milestone=v10')).toEqual([3])
    expect(await idsOf(app, 'milestone=v2&milestone=v10')).toEqual([3, 1])
    // A milestone is read as its header writes it.
    expect(await idsOf(app, 'milestone=v1')).toEqual([])
    expect(await idsOf(app, 'q=RECONCILE')).toEqual([1])
    // In the title, whatever the case.
    expect(await idsOf(app, 'q=adr')).toEqual([3, 4])
    // A wildcard is taken as itself.
    expect(await idsOf(app, `q=${encodeURIComponent('%')}`)).toEqual([])
    expect(
      await idsOf(
        app,
        'status=draft&tag=a&owner=payments-platform&collection=applications/checkout',
      ),
    ).toEqual([1])
  })

  test('lists the documents of a folder and of every folder under it', async () => {
    const { app } = seeded()
    expect(await idsOf(app, 'path=applications/checkout/adr')).toEqual([3, 4, 7])
    expect(await idsOf(app, 'path=applications/checkout/adr/2026')).toEqual([7])
    expect(await idsOf(app, 'path=/applications/checkout/')).toEqual([3, 2, 4, 1, 7, 5])
    // A folder is a whole segment: checkout is not the folder of checkout-v2.
    expect(await idsOf(app, 'path=applications/checkout-')).toEqual([])
    expect(await idsOf(app, 'path=applications')).toEqual([3, 6, 2, 4, 1, 7, 5])
    expect(await idsOf(app, 'path=applications/checkout/prd/some.md')).toEqual([])
  })

  test('lists the documents updated in a range of time', async () => {
    const { app } = seeded()
    expect(await idsOf(app, `updated_after=${encodeURIComponent(at(15))}`)).toEqual([3, 6, 2, 4])
    expect(await idsOf(app, `updated_before=${encodeURIComponent(at(15))}`)).toEqual([1, 7, 5])
    // The time after is in the range, and the time before is not.
    expect(
      await idsOf(
        app,
        `updated_after=${encodeURIComponent(at(5))}&updated_before=${encodeURIComponent(at(15))}`,
      ),
    ).toEqual([1, 7, 5])
    // A day is read in UTC.
    expect(await idsOf(app, 'updated_before=2026-11-29')).toEqual([])
    expect(await idsOf(app, 'updated_before=2026-11-30')).toEqual([3, 6, 2, 4, 1, 7, 5])
  })

  test('leaves out the documents that are deleted; include_deleted lists them with the time of their deletion; only_deleted keeps them alone', async () => {
    const { app, documents } = seeded()
    await documents.service.delete(idOf(4), alice, 'request-id')
    await documents.service.delete(idOf(7), alice, 'request-id')
    expect(await idsOf(app, '')).toEqual([3, 6, 2, 1, 5])
    expect(await idsOf(app, 'include_deleted=false')).toEqual([3, 6, 2, 1, 5])

    const withDeleted = await app.request('/v1/documents?include_deleted=true', {
      headers: asAlice(),
    })
    expect(withDeleted.status).toBe(200)
    const page = (await withDeleted.json()) as Page
    expect(page.documents.map((document) => Number(document.id.slice(-1)))).toEqual([
      3, 6, 2, 4, 1, 7, 5,
    ])
    expect(page.documents.find((document) => document.id === idOf(4))?.deleted_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T/,
    )
    expect(page.documents.find((document) => document.id === idOf(3))?.deleted_at).toBeNull()

    expect(await idsOf(app, 'include_deleted=true&only_deleted=true')).toEqual([4, 7])
    expect(await idsOf(app, 'include_deleted=true&only_deleted=false')).toEqual([
      3, 6, 2, 4, 1, 7, 5,
    ])
    // The count follows the same rule.
    const counted = (await (
      await app.request('/v1/documents?include_deleted=true&only_deleted=true&count=true', {
        headers: asAlice(),
      })
    ).json()) as Page
    expect(counted.count).toBe(2)
  })

  test('lets only a caller who may delete ask for the documents that are deleted, whatever else is wrong with the query', async () => {
    const { app, auth, documents } = seeded()
    const reader = auth.add('reader', ['docs:read'])
    const writer = auth.add('writer', ['docs:read', 'docs:write'])
    const eraser = auth.add('eraser', ['docs:read', 'docs:delete'])
    await documents.service.delete(idOf(4), alice, 'request-id')
    for (const client of [reader, writer]) {
      for (const query of [
        'include_deleted=true',
        'include_deleted=true&only_deleted=true',
        'include_deleted=true&bogus=1',
        'include_deleted=true&limit=0',
      ]) {
        const response = await app.request(`/v1/documents?${query}`, {
          headers: bearer(client.token),
        })
        expect(response.status, `${client.view.name} ${query}`).toBe(403)
        const problem = await problemOf(response)
        expect(problem.type).toBe('https://blueprint.example/problems/forbidden')
        expect(problem.detail, query).toContain('docs:delete')
      }
    }
    expect(
      (await app.request('/v1/documents?include_deleted=true', { headers: bearer(eraser.token) }))
        .status,
    ).toBe(200)
    expect(
      (await app.request('/v1/documents?include_deleted=true', { headers: asAlice() })).status,
    ).toBe(200)
    // Without the parameter, a client that may only read gets the documents that are not deleted.
    expect((await app.request('/v1/documents', { headers: bearer(reader.token) })).status).toBe(200)
    // Anything but true is not asking for them.
    expect(
      (await app.request('/v1/documents?include_deleted=false', { headers: bearer(reader.token) }))
        .status,
    ).toBe(200)
  })

  test('is the list of the documents of a folder for the portal, read by a person', async () => {
    const { app } = seeded()
    const response = await app.request(
      '/v1/documents?collection=applications/checkout&status=draft&status=in-review&status=approved&sort=updated:desc&limit=10&count=true',
      { headers: asAlice() },
    )
    const page = (await response.json()) as Page
    expect(page.count).toBe(4)
    expect(page.documents.map((document) => document.path)).toEqual([
      'applications/checkout/adr/12.md',
      'applications/checkout/prd/apple.md',
      'applications/checkout/adr/3.md',
      'applications/checkout/prd/Zebra.md',
    ])
  })
})

describe('the folders of a collection', () => {
  interface Folders {
    path: string
    folders: { path: string; count: number }[]
  }

  async function foldersOf(
    app: TestApp,
    query: string,
    headers: Record<string, string> = asAlice(),
  ) {
    const response = await app.request(`/v1/documents/folders?${query}`, { headers })
    expect(response.status, query).toBe(200)
    return (await response.json()) as Folders
  }

  test('is a route of its own, and no document identifier', async () => {
    const { app, documents } = seeded()
    expect(await foldersOf(app, 'collection=applications/checkout')).toEqual({
      path: 'applications/checkout',
      folders: [
        { path: 'applications/checkout/adr', count: 3 },
        { path: 'applications/checkout/prd', count: 2 },
        { path: 'applications/checkout/runbooks', count: 1 },
      ],
    })
    expect(documents.calls.get).toEqual([])
    expect(documents.calls.folders).toHaveLength(1)
    expect(documents.calls.folders[0]).toEqual({ collection: 'applications/checkout' })
    // Without a folder to list, the fault is about the query, not about an identifier.
    const none = await app.request('/v1/documents/folders', { headers: asAlice() })
    expect(none.status).toBe(400)
    expect(await errorsOf(none)).toEqual([['query', expect.stringContaining('names no folder')]])
  })

  test('needs credentials, and the scope docs:read', async () => {
    const { app, auth } = seeded()
    expect(
      (await app.request('/v1/documents/folders?collection=applications/checkout')).status,
    ).toBe(401)
    const writer = auth.add('writer', ['docs:write'])
    const refused = await app.request('/v1/documents/folders?collection=applications/checkout', {
      headers: bearer(writer.token),
    })
    expect(refused.status).toBe(403)
    expect((await problemOf(refused)).detail).toContain('docs:read')
  })

  test('lists the folders directly under a collection, each with the documents under it, those in the folders below included', async () => {
    const { app } = seeded()
    const ofCheckout = {
      path: 'applications/checkout',
      folders: [
        // 12.md and 3.md, and the one in 2026 under them.
        { path: 'applications/checkout/adr', count: 3 },
        { path: 'applications/checkout/prd', count: 2 },
        { path: 'applications/checkout/runbooks', count: 1 },
      ],
    }
    expect(await foldersOf(app, 'collection=applications/checkout')).toEqual(ofCheckout)
    expect(await foldersOf(app, 'collection=applications/ledger')).toEqual({
      path: 'applications/ledger',
      folders: [{ path: 'applications/ledger/prd', count: 1 }],
    })
    // The path of the collection itself says the same, and a kind alone lists every collection of the kind.
    expect(await foldersOf(app, 'path=applications/checkout')).toEqual(ofCheckout)
    expect(await foldersOf(app, 'path=applications')).toEqual({
      path: 'applications',
      folders: [
        { path: 'applications/checkout', count: 6 },
        { path: 'applications/ledger', count: 1 },
      ],
    })
    // A collection that does not exist has no folders.
    expect(await foldersOf(app, 'collection=applications/nowhere')).toEqual({
      path: 'applications/nowhere',
      folders: [],
    })
  })

  test('lists the folders under one folder, which must be the collection or a folder under it', async () => {
    const { app } = seeded()
    expect(await foldersOf(app, 'path=applications/checkout/adr')).toEqual({
      path: 'applications/checkout/adr',
      folders: [{ path: 'applications/checkout/adr/2026', count: 1 }],
    })
    expect(
      await foldersOf(app, 'collection=applications/checkout&path=/applications/checkout/adr/'),
    ).toEqual({
      path: 'applications/checkout/adr',
      folders: [{ path: 'applications/checkout/adr/2026', count: 1 }],
    })
    // A folder with no folder under it.
    expect(await foldersOf(app, 'path=applications/checkout/adr/2026')).toEqual({
      path: 'applications/checkout/adr/2026',
      folders: [],
    })
    for (const query of [
      'collection=applications/checkout&path=applications/ledger',
      'collection=applications/checkout&path=applications/checkout-v2/x',
      'collection=applications/ledger&path=applications/checkout/adr',
    ]) {
      const response = await app.request(`/v1/documents/folders?${query}`, { headers: asAlice() })
      expect(response.status, query).toBe(400)
      expect((await errorsOf(response))[0]?.[0]).toBe('query.path')
    }
  })

  test('counts the documents that meet the filters of the listing', async () => {
    const { app } = seeded()
    expect(await foldersOf(app, 'collection=applications/checkout&status=draft')).toEqual({
      path: 'applications/checkout',
      folders: [
        { path: 'applications/checkout/adr', count: 1 },
        { path: 'applications/checkout/prd', count: 1 },
      ],
    })
    expect(await foldersOf(app, 'collection=applications/checkout&owner=bob')).toEqual({
      path: 'applications/checkout',
      folders: [{ path: 'applications/checkout/adr', count: 2 }],
    })
    // With no document left, no folder is listed.
    expect(await foldersOf(app, 'collection=applications/checkout&status=deprecated')).toEqual({
      path: 'applications/checkout',
      folders: [],
    })
  })

  test('takes the filters of the listing, one collection, and nothing of its paging or order', async () => {
    const { app } = seeded()
    for (const parameter of ['limit', 'cursor', 'count', 'sort']) {
      const response = await app.request(
        `/v1/documents/folders?collection=applications/checkout&${parameter}=1`,
        {
          headers: asAlice(),
        },
      )
      expect(response.status, parameter).toBe(400)
      expect(await errorsOf(response), parameter).toEqual([
        ['query', `Unrecognized key: "${parameter}"`],
      ])
    }
    expect(
      await errorsOf(
        await app.request(
          '/v1/documents/folders?collection=applications/checkout&collection=applications/ledger',
          {
            headers: asAlice(),
          },
        ),
      ),
    ).toEqual([['query.collection', 'was sent more than once. Send it once']])
    expect(
      await errorsOf(
        await app.request('/v1/documents/folders?status=draft&status=in-review', {
          headers: asAlice(),
        }),
      ),
    ).toEqual([['query', expect.stringContaining('names no folder')]])
    expect(
      await errorsOf(
        await app.request('/v1/documents/folders?collection=checkout', { headers: asAlice() }),
      ),
    ).toEqual([['query.collection', expect.stringContaining('address of a collection')]])
  })

  test('does not count a document that is deleted unless a caller who may delete asks for the documents that are deleted', async () => {
    const { app, auth, documents } = seeded()
    const reader = auth.add('reader', ['docs:read'])
    const eraser = auth.add('eraser', ['docs:read', 'docs:delete'])
    await documents.service.delete(idOf(4), alice, 'request-id')
    await documents.service.delete(idOf(7), alice, 'request-id')
    expect(await foldersOf(app, 'collection=applications/checkout')).toEqual({
      path: 'applications/checkout',
      folders: [
        { path: 'applications/checkout/adr', count: 1 },
        { path: 'applications/checkout/prd', count: 2 },
        { path: 'applications/checkout/runbooks', count: 1 },
      ],
    })
    // A folder with no document left that is not deleted is not listed.
    expect(await foldersOf(app, 'path=applications/checkout/adr')).toEqual({
      path: 'applications/checkout/adr',
      folders: [],
    })
    const refused = await app.request(
      '/v1/documents/folders?collection=applications/checkout&include_deleted=true',
      {
        headers: bearer(reader.token),
      },
    )
    expect(refused.status).toBe(403)
    expect((await problemOf(refused)).detail).toContain('docs:delete')
    for (const headers of [asAlice(), bearer(eraser.token)]) {
      expect(
        await foldersOf(app, 'collection=applications/checkout&include_deleted=true', headers),
      ).toEqual({
        path: 'applications/checkout',
        folders: [
          { path: 'applications/checkout/adr', count: 3 },
          { path: 'applications/checkout/prd', count: 2 },
          { path: 'applications/checkout/runbooks', count: 1 },
        ],
      })
      expect(
        await foldersOf(
          app,
          'path=applications/checkout/adr&include_deleted=true&only_deleted=true',
          headers,
        ),
      ).toEqual({
        path: 'applications/checkout/adr',
        folders: [{ path: 'applications/checkout/adr/2026', count: 1 }],
      })
    }
  })
})
