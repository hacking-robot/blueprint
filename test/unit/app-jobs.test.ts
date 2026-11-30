import { describe, expect, test } from 'bun:test'
import { problemTypes } from '../../src/domain/problems'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials, fakeToken } from '../helpers/auth'
import { aJob } from '../helpers/job'

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
const asAlice = () => ({ Authorization: basicCredentials('alice', HUMANS.alice) })
const asBob = () => ({ Authorization: basicCredentials('bob', HUMANS.bob) })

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
const DOCUMENT = '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a'
const OTHER = '01a228e7-8402-7e42-8a6b-0a1b2c3d4e5f'
const cursorOf = (id: string) => Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url')

describe('the routes of jobs: who may call them', () => {
  const routes: [method: string, path: string][] = [
    ['GET', '/v1/jobs'],
    ['GET', `/v1/jobs/${DOCUMENT}`],
    ['POST', `/v1/jobs/${DOCUMENT}/retry`],
  ]

  test('every one of them needs credentials', async () => {
    const { app } = createTestApp()
    for (const [method, path] of routes) {
      const response = await app.request(path, { method })
      expect(response.status, `${method} ${path}`).toBe(401)
    }
  })

  test('a person may read jobs and put one back, because a person needs no scope', async () => {
    // The stand-in holds the jobs of the examples: one that is done and one that is dead.
    const { app } = createTestApp()
    expect((await app.request('/v1/jobs', { headers: asAlice() })).status).toBe(200)
    const listed = (await (await app.request('/v1/jobs', { headers: asAlice() })).json()) as {
      jobs: { id: string; status: string }[]
    }
    const dead = listed.jobs.find((job) => job.status === 'dead')
    expect(dead).toBeDefined()
    const retried = await app.request(`/v1/jobs/${dead?.id}/retry`, {
      method: 'POST',
      headers: asBob(),
    })
    expect(retried.status).toBe(200)
    expect(((await retried.json()) as { status: string }).status).toBe('pending')
  })

  test('every one of them is administration: a service client needs the admin scope', async () => {
    const { app, auth } = createTestApp()
    auth.add('reader', ['docs:read'])
    auth.add('writer', ['docs:read', 'docs:write', 'docs:delete', 'collections:admin'])
    auth.add('boss', ['admin'])
    for (const [method, path] of routes) {
      for (const name of ['reader', 'writer']) {
        const refused = await app.request(path, { method, headers: bearer(fakeToken(name)) })
        expect(refused.status, `${method} ${path} as ${name}`).toBe(403)
        expect((await problemOf(refused)).detail).toContain('"admin"')
      }
      const allowed = await app.request(path, { method, headers: bearer(fakeToken('boss')) })
      expect(allowed.status, `${method} ${path} as boss`).not.toBe(403)
    }
  })
})

describe('listing jobs', () => {
  test('answers the jobs the most recently created first, with no cursor after the last', async () => {
    const { app, jobs } = createTestApp()
    jobs.jobs = [
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000003', document_id: DOCUMENT }, 'done'),
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000002', document_id: DOCUMENT }, 'running'),
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000001', document_id: OTHER }, 'dead'),
    ]
    const response = await app.request('/v1/jobs', { headers: asAlice() })
    expect(response.status).toBe(200)
    const page = (await response.json()) as {
      jobs: { id: string; max_attempts: number }[]
      next_cursor: string | null
    }
    expect(page.jobs.map((job) => job.id.slice(-1))).toEqual(['3', '2', '1'])
    expect(page.jobs.every((job) => job.max_attempts === 5)).toBe(true)
    expect(page.next_cursor).toBeNull()
    // Every parameter was read once, as the route validates it.
    expect(jobs.calls.list).toEqual([{}])
  })

  test('sends the filters, the page size and the cursor to the service', async () => {
    const { app, jobs } = createTestApp()
    const cursor = cursorOf('01a228c3-b809-7e41-9a6b-000000000003')
    const response = await app.request(
      `/v1/jobs?status=dead&document_id=${OTHER}&limit=1&cursor=${cursor}`,
      { headers: asAlice() },
    )
    expect(response.status).toBe(200)
    expect(jobs.calls.list).toEqual([{ status: 'dead', documentId: OTHER, limit: 1, cursor }])
  })

  test('pages with a cursor that names the last job of the page before', async () => {
    const { app, jobs } = createTestApp()
    jobs.jobs = [
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000004', document_id: DOCUMENT }),
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000003', document_id: DOCUMENT }),
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000002', document_id: DOCUMENT }),
      aJob({ id: '01a228c3-b809-7e41-9a6b-000000000001', document_id: DOCUMENT }),
    ]
    const first = (await (
      await app.request('/v1/jobs?limit=3', { headers: asAlice() })
    ).json()) as { jobs: { id: string }[]; next_cursor: string | null }
    expect(first.jobs.map((job) => job.id.slice(-1))).toEqual(['4', '3', '2'])
    expect(first.next_cursor).toBe(cursorOf('01a228c3-b809-7e41-9a6b-000000000002'))
    const second = (await (
      await app.request(`/v1/jobs?limit=3&cursor=${first.next_cursor}`, { headers: asAlice() })
    ).json()) as { jobs: { id: string }[]; next_cursor: string | null }
    expect(second.jobs.map((job) => job.id.slice(-1))).toEqual(['1'])
    expect(second.next_cursor).toBeNull()
  })

  test('refuses a cursor this service did not give, as a problem about query.cursor', async () => {
    const { app, jobs } = createTestApp()
    const response = await app.request('/v1/jobs?cursor=bm90IGEgY3Vyc29y', { headers: asAlice() })
    expect(response.status).toBe(400)
    const problem = await problemOf(response)
    expect(problem.type).toBe(problemType(problemTypes.requestValidation))
    expect(problem.errors).toEqual([
      {
        path: 'query.cursor',
        message: 'is not a cursor this service gave. Send the next_cursor of an answer as it is',
      },
    ])
    // The stand-in records the call before it refuses the cursor, as a service that logs would.
    expect(jobs.calls.list).toEqual([{ cursor: 'bm90IGEgY3Vyc29y' }])
  })

  test('refuses what the query does not name, a parameter sent twice, and a value out of range', async () => {
    const { app } = createTestApp()
    // An unknown key of a strict object is reported at the root, `query`, and not at the key.
    const refused: [string, [path: string, contains?: string][]][] = [
      ['?status=lost', [['query.status']]],
      ['?limit=0', [['query.limit', 'must be 1 or more']]],
      ['?limit=201', [['query.limit', 'may be at most 200']]],
      ['?limit=abc', [['query.limit', 'number']]],
      ['?document_id=checkout', [['query.document_id', 'uuid']]],
      ['?cursor=', [['query.cursor', 'is empty']]],
      ['?type=index', [['query']]],
      ['?status=dead&status=pending', [['query.status', 'was sent more than once. Send it once']]],
      ['?limit=5&limit=6', [['query.limit', 'was sent more than once. Send it once']]],
    ]
    for (const [query, expected] of refused) {
      const response = await app.request(`/v1/jobs${query}`, { headers: asAlice() })
      expect(response.status, query).toBe(400)
      const problem = await problemOf(response)
      expect(problem.type, query).toBe(problemType(problemTypes.requestValidation))
      expect(
        problem.errors?.map((issue) => issue.path),
        query,
      ).toEqual(expected.map(([path]) => path))
      for (const [path, contains] of expected) {
        if (contains !== undefined) {
          const message = problem.errors?.find((issue) => issue.path === path)?.message ?? ''
          expect(message.toLowerCase(), query).toContain(contains.toLowerCase())
        }
      }
    }
  })
})

describe('reading a job', () => {
  test('answers the job, with every field the reference names', async () => {
    const { app, jobs } = createTestApp()
    const dead = aJob(
      {
        id: '01a228e7-8418-7e42-9a6b-1c2d3e4f5a6b',
        document_id: OTHER,
        revision: 3,
        attempts: 5,
        status: 'dead',
        last_error: 'Indexing the file took longer than 30 s and was stopped',
      },
      'dead',
    )
    jobs.jobs = [dead]
    const response = await app.request(`/v1/jobs/${dead.id}`, { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(dead)
    // The identifier is read without regard to its case.
    expect(
      (await app.request(`/v1/jobs/${dead.id.toUpperCase()}`, { headers: asAlice() })).status,
    ).toBe(200)
  })

  test('answers 404 for a job that is not there, and 400 for an identifier that is no UUID', async () => {
    const { app } = createTestApp()
    const missing = await app.request(`/v1/jobs/${DOCUMENT}`, { headers: asAlice() })
    expect(missing.status).toBe(404)
    expect((await problemOf(missing)).detail).toBe('No job exists at this path or identifier.')
    const malformed = await app.request('/v1/jobs/not-a-uuid', { headers: asAlice() })
    expect(malformed.status).toBe(400)
    expect((await problemOf(malformed)).errors?.map((issue) => issue.path)).toEqual(['param.id'])
  })
})

describe('putting a dead job back on the queue', () => {
  test('answers the job as pending, with who asked for it in what request', async () => {
    const { app, jobs } = createTestApp()
    const dead = aJob(
      {
        id: '01a228e7-8418-7e42-9a6b-1c2d3e4f5a6b',
        document_id: OTHER,
        status: 'dead',
        attempts: 5,
      },
      'dead',
    )
    jobs.jobs = [dead]
    const response = await app.request(`/v1/jobs/${dead.id}/retry`, {
      method: 'POST',
      headers: asAlice(),
    })
    expect(response.status).toBe(200)
    const retried = (await response.json()) as {
      status: string
      attempts: number
      run_at: string
      finished_at: null
    }
    expect(retried.status).toBe('pending')
    expect(retried.attempts).toBe(0)
    expect(retried.finished_at).toBeNull()
    expect(jobs.retries).toEqual([
      { id: dead.id, by: { kind: 'human', name: 'alice' }, requestId: expect.any(String) },
    ])
  })

  test('answers 409 for a job that is not dead, and leaves it as it was', async () => {
    const { app, jobs } = createTestApp()
    const ids = {
      pending: '01a228c3-b809-7e41-9a6b-000000000001',
      running: '01a228c3-b809-7e41-9a6b-000000000002',
      done: '01a228c3-b809-7e41-9a6b-000000000003',
    } as const
    for (const status of ['pending', 'running', 'done'] as const) {
      const job = aJob({ id: ids[status], document_id: DOCUMENT, status }, status)
      jobs.jobs = [job]
      const response = await app.request(`/v1/jobs/${job.id}/retry`, {
        method: 'POST',
        headers: asAlice(),
      })
      expect(response.status, status).toBe(409)
      const problem = await problemOf(response)
      expect(problem.type).toBe(problemType(problemTypes.conflict))
      expect(problem.detail).toContain('Only a dead job is put back on the queue')
      expect(jobs.jobs[0]).toEqual(job)
    }
  })

  test('answers 404 when no job has the identifier, and 400 when it is no UUID', async () => {
    const { app } = createTestApp()
    expect(
      (await app.request(`/v1/jobs/${DOCUMENT}/retry`, { method: 'POST', headers: asAlice() }))
        .status,
    ).toBe(404)
    expect(
      (await app.request('/v1/jobs/not-a-uuid/retry', { method: 'POST', headers: asAlice() }))
        .status,
    ).toBe(400)
  })

  test('takes a body it does not read, and none at all', async () => {
    const { app, jobs } = createTestApp()
    const dead = aJob({ id: '01a228e7-8418-7e42-9a6b-1c2d3e4f5a6b', document_id: OTHER }, 'dead')
    jobs.jobs = [dead]
    const withBody = await app.request(`/v1/jobs/${dead.id}/retry`, {
      method: 'POST',
      headers: { ...asAlice(), 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(withBody.status).toBe(200)
  })
})
