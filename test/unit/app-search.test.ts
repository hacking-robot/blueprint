import { describe, expect, test } from 'bun:test'
import {
  type SearchResponse,
  type SearchResult,
  searchBindingOf,
  searchCursorAfter,
} from '../../src/domain/search'
import { EXAMPLES } from '../../src/routes/openapi'
import { SENT_TOO_OFTEN } from '../../src/routes/validation'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'

interface ProblemBody {
  type: string
  status: number
  detail?: string
  errors?: { path: string; message: string }[]
}

const alice = { Authorization: basicCredentials('alice', HUMANS.alice) }

describe('GET /v1/search route', () => {
  test('requires credentials and the search scope (humans are always allowed)', async () => {
    const { app, auth } = createTestApp()
    const unauth = await app.request('/v1/search?q=ledger')
    expect(unauth.status).toBe(401)

    const reader = auth.add('reader', ['docs:read'])
    const forbidden = await app.request('/v1/search?q=ledger', {
      headers: { Authorization: `Bearer ${reader.token}` },
    })
    expect(forbidden.status).toBe(403)
    expect(((await forbidden.json()) as ProblemBody).detail).toContain('search')

    const searcher = auth.add('searcher', ['search'])
    const ok = await app.request('/v1/search?q=ledger', {
      headers: { Authorization: `Bearer ${searcher.token}` },
    })
    expect(ok.status).toBe(200)

    const human = await app.request('/v1/search?q=ledger', { headers: alice })
    expect(human.status).toBe(200)
  })

  test('validates q, mode, lifecycle, filters, limits, and repeated parameters', async () => {
    const { app } = createTestApp()
    const check400 = async (qs: string) => {
      const response = await app.request(`/v1/search?${qs}`, { headers: alice })
      expect(response.status, qs).toBe(400)
      return (await response.json()) as ProblemBody
    }

    expect((await check400('')).errors?.[0]?.path).toBe('query.q')
    expect((await check400('q=')).errors?.[0]?.path).toBe('query.q')
    expect((await check400('q=%20%20')).errors?.[0]?.path).toBe('query.q')
    expect((await check400('q=ledger&mode=semantic')).errors?.[0]?.path).toBe('query.mode')
    expect((await check400('q=ledger&mode=hybrid')).errors?.[0]?.path).toBe('query.mode')
    expect((await check400('q=ledger&lifecycle=gone')).errors?.[0]?.path).toBe('query.lifecycle')
    expect((await check400('q=ledger&include_deleted=true')).status).toBe(400)
    expect((await check400('q=ledger&only_deleted=true')).status).toBe(400)
    expect((await check400('q=ledger&sort=updated:desc')).status).toBe(400)
    expect((await check400('q=ledger&limit=0')).errors?.[0]?.path).toBe('query.limit')
    expect((await check400('q=ledger&limit=101')).errors?.[0]?.path).toBe('query.limit')
    expect((await check400('q=ledger&cursor=not-a-cursor')).errors?.[0]?.path).toBe('query.cursor')
    expect(
      (await check400('q=ledger&updated_after=2026-11-10&updated_before=2026-11-01')).errors?.[0]
        ?.path,
    ).toBe('query.updated_before')

    // Single-valued parameters sent twice are refused cleanly.
    for (const duplicate of [
      'q=a&q=b',
      'q=a&mode=keyword&mode=keyword',
      'q=a&lifecycle=active&lifecycle=all',
      'q=a&limit=10&limit=20',
      'q=a&count=true&count=false',
      'q=a&path=applications/checkout&path=applications/ledger',
    ]) {
      const body = await check400(duplicate)
      expect(body.errors?.some((e) => e.message === SENT_TOO_OFTEN)).toBe(true)
    }

    // Repeatable filter parameters succeed when sent multiple times.
    const repeated = await app.request(
      '/v1/search?q=ledger&type=prd&type=runbook&status=draft&status=in-review&tag=checkout&tag=reconciliation',
      { headers: alice },
    )
    expect(repeated.status).toBe(200)
  })

  test('forwards query and filters to the search service and returns paginated results', async () => {
    const base = EXAMPLES.search.answer.results[0] as unknown as SearchResult
    const second: SearchResult = {
      ...base,
      document: {
        ...base.document,
        id: '01a228c3-b808-7e41-9a6b-000000000001',
        path: 'applications/checkout/prd/second.md',
        updated_at: '2026-11-28T19:24:05.000Z',
        header: {
          ...base.document.header,
          id: '01a228c3-b808-7e41-9a6b-000000000001',
          status: 'deprecated',
        },
      },
      score: 0.4,
    }
    const { app, search } = createTestApp()
    search.results = [base, second]

    // Default lifecycle=active excludes the deprecated document.
    const activeOnly = await app.request('/v1/search?q=ledger&count=true', { headers: alice })
    expect(activeOnly.status).toBe(200)
    const activeBody = (await activeOnly.json()) as SearchResponse
    expect(activeBody.results.map((r) => r.document.id)).toEqual([base.document.id])
    expect(activeBody.count).toBe(1)
    expect(activeBody.next_cursor).toBeNull()

    // lifecycle=all paginates across both documents.
    const page1 = await app.request('/v1/search?q=ledger&lifecycle=all&limit=1&count=true', {
      headers: alice,
    })
    expect(page1.status).toBe(200)
    const body1 = (await page1.json()) as SearchResponse
    expect(body1.results.map((r) => r.document.id)).toEqual([base.document.id])
    expect(body1.count).toBe(2)
    expect(body1.next_cursor).not.toBeNull()

    const page2 = await app.request(
      `/v1/search?q=ledger&lifecycle=all&limit=1&cursor=${encodeURIComponent(body1.next_cursor ?? '')}`,
      { headers: alice },
    )
    expect(page2.status).toBe(200)
    const body2 = (await page2.json()) as SearchResponse
    expect(body2.results.map((r) => r.document.id)).toEqual([second.document.id])
    expect(body2.next_cursor).toBeNull()
    expect(body2.count).toBeNull()

    // Sending that cursor with another query is a 400.
    const other = await searchBindingOf('keyword', 'ledger')
    const wrongQuery = await app.request(
      `/v1/search?q=other&cursor=${encodeURIComponent(
        searchCursorAfter(other, {
          score: 0.8,
          updatedAt: base.document.updated_at,
          id: base.document.id,
        }),
      )}`,
      { headers: alice },
    )
    expect(wrongQuery.status).toBe(400)
  })

  test('applies every filter and tie-breaker consistently in the route stand-in', async () => {
    const base = EXAMPLES.search.answer.results[0] as unknown as SearchResult
    const sameScoreOlder: SearchResult = {
      ...base,
      document: {
        ...base.document,
        id: '01a228c3-b808-7e41-9a6b-000000000002',
        updated_at: '2026-11-28T19:24:05.000Z',
        header: { ...base.document.header, id: '01a228c3-b808-7e41-9a6b-000000000002' },
      },
    }
    const sameScoreSameTimeLowerId: SearchResult = {
      ...base,
      document: {
        ...base.document,
        id: '01a228c3-b808-7e41-9a6b-000000000001',
        header: { ...base.document.header, id: '01a228c3-b808-7e41-9a6b-000000000001' },
      },
    }
    const { app, search } = createTestApp()
    search.results = [sameScoreOlder, sameScoreSameTimeLowerId, base]

    const idsOf = async (qs: string) => {
      const resp = await app.request(`/v1/search?q=ledger&${qs}`, { headers: alice })
      expect(resp.status, qs).toBe(200)
      return ((await resp.json()) as SearchResponse).results.map((r) => r.document.id)
    }

    // Score tie -> updated_at desc -> id desc, paginated one by one.
    const all = await idsOf('limit=10')
    expect(all).toEqual([
      base.document.id,
      sameScoreSameTimeLowerId.document.id,
      sameScoreOlder.document.id,
    ])
    const p1 = (await (
      await app.request('/v1/search?q=ledger&limit=1', { headers: alice })
    ).json()) as SearchResponse
    const p2 = (await (
      await app.request(
        `/v1/search?q=ledger&limit=1&cursor=${encodeURIComponent(p1.next_cursor ?? '')}`,
        {
          headers: alice,
        },
      )
    ).json()) as SearchResponse
    const p3 = (await (
      await app.request(
        `/v1/search?q=ledger&limit=1&cursor=${encodeURIComponent(p2.next_cursor ?? '')}`,
        {
          headers: alice,
        },
      )
    ).json()) as SearchResponse
    expect([
      ...p1.results.map((r) => r.document.id),
      ...p2.results.map((r) => r.document.id),
      ...p3.results.map((r) => r.document.id),
    ]).toEqual(all)

    // Non-matching filters each exclude the results cleanly.
    for (const empty of [
      'collection=applications/other',
      'path=applications/other',
      'type=adr',
      'status=approved',
      'stage=implemented',
      'owner=other-team',
      'tag=other',
      'label=team=other',
      'classification=public',
      'milestone=v9.9',
      'updated_after=2026-12-01',
      'updated_before=2026-11-01',
    ]) {
      expect(await idsOf(empty), empty).toEqual([])
    }
  })
})
