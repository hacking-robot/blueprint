import { describe, expect, test } from 'bun:test'
import { problemTypes } from '../../src/domain/problems'
import { templateOf } from '../../src/domain/templates'
import { documentTypes } from '../../src/markdown/header/schema'
import { EXAMPLES } from '../../src/routes/openapi'
import { createTestApp, HUMANS, TODAY } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'

const asAlice = () => ({ Authorization: basicCredentials('alice', HUMANS.alice) })
const asBob = () => ({ Authorization: basicCredentials('bob', HUMANS.bob) })
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })

async function problemOf(response: Response) {
  return (await response.json()) as {
    type: string
    title: string
    status: number
    detail?: string
    errors?: { path: string; message: string }[]
  }
}

const problemType = (name: string) => `https://blueprint.example/problems/${name}`

describe('reading a template: who may', () => {
  test('needs credentials', async () => {
    const { app } = createTestApp()
    for (const type of documentTypes) {
      expect((await app.request(`/v1/templates/${type}`)).status, type).toBe(401)
    }
  })

  test('a person may read every template, since a person needs no scope', async () => {
    const { app } = createTestApp()
    for (const type of documentTypes) {
      expect((await app.request(`/v1/templates/${type}`, { headers: asBob() })).status).toBe(200)
    }
  })

  test('a service client needs the scope to read a document, and no more', async () => {
    const { app, auth } = createTestApp()
    const reader = auth.add('reader', ['docs:read'])
    const writer = auth.add('writer', ['docs:write'])
    expect((await app.request('/v1/templates/prd', { headers: bearer(reader.token) })).status).toBe(
      200,
    )
    // Writing documents does not include reading one, nor the template of one.
    const refused = await app.request('/v1/templates/prd', { headers: bearer(writer.token) })
    expect(refused.status).toBe(403)
    expect((await problemOf(refused)).detail).toContain('"docs:read"')
  })
})

describe('reading a template: what it answers', () => {
  test('the template of the type, as text, with the headers of a Markdown document and the length of its bytes', async () => {
    const { app } = createTestApp()
    const response = await app.request('/v1/templates/prd', { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    // It names who reads it, so a cache asks again before it reuses it.
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    // Not a download.
    expect(response.headers.get('Content-Disposition')).toBeNull()
    const text = await response.text()
    const bytes = new TextEncoder().encode(text)
    expect(response.headers.get('Content-Length')).toBe(String(bytes.byteLength))
    // The example of the reference is the template of this day, for this account.
    expect(text).toBe(EXAMPLES.templates.prd)
    expect(text).toBe(templateOf('prd', { actor: 'alice', today: TODAY }))
  })

  test('carries X-Request-Id on GET and HEAD, echoing a client-supplied identifier', async () => {
    const { app } = createTestApp()
    for (const method of ['GET', 'HEAD'] as const) {
      const generated = await app.request('/v1/templates/prd', { method, headers: asAlice() })
      expect(generated.status, method).toBe(200)
      expect(generated.headers.get('X-Request-Id'), method).toMatch(/^[\da-f-]{36}$/)
      expect(generated.headers.get('X-Content-Type-Options'), method).toBe('nosniff')
      expect(generated.headers.get('Content-Length'), method).toBe(
        String(new TextEncoder().encode(EXAMPLES.templates.prd).byteLength),
      )
      if (method === 'HEAD') expect(await generated.text()).toBe('')

      const echoed = await app.request('/v1/templates/prd', {
        method,
        headers: { ...asAlice(), 'X-Request-Id': 'req-template-check' },
      })
      expect(echoed.status, `${method} echo`).toBe(200)
      expect(echoed.headers.get('X-Request-Id'), `${method} echo`).toBe('req-template-check')
    }
  })

  test('the template of each of the six types', async () => {
    const { app } = createTestApp()
    for (const type of documentTypes) {
      const response = await app.request(`/v1/templates/${type}`, { headers: asAlice() })
      expect(response.status, type).toBe(200)
      const text = await response.text()
      expect(text, type).toContain(`\ntype: ${type}\n`)
      expect(text, type).toBe(templateOf(type, { actor: 'alice', today: TODAY }))
    }
  })

  test('reads the type as a header writes it: lowercase, and in no other case', async () => {
    const { app } = createTestApp()
    expect((await app.request('/v1/templates/ADR', { headers: asAlice() })).status).toBe(400)
    expect((await app.request('/v1/templates/adr', { headers: asAlice() })).status).toBe(200)
  })

  test('is about the account that reads it: the owner, and the day of the clock', async () => {
    const clock = new Date('2031-01-05T00:00:00Z')
    const { app, auth } = createTestApp({ today: () => clock })
    const bobs = await (await app.request('/v1/templates/adr', { headers: asBob() })).text()
    expect(bobs).toContain('owners: [bob]')
    expect(bobs).toContain('decision_makers: [bob]')
    expect(bobs).toContain('date: 2031-01-05')
    expect(bobs).toContain('# authors: [bob]')
    const pipeline = auth.add('my-pipeline', ['docs:read'])
    const clients = await (
      await app.request('/v1/templates/rfc', { headers: bearer(pipeline.token) })
    ).text()
    expect(clients).toContain('owners: [my-pipeline]')
    expect(clients).toContain('# authors: [my-pipeline]')
    expect(clients).toContain('start_date: 2031-01-05')
    // The type read is the one asked for.
    expect(clients).toContain('\ntype: rfc\n')
  })
})

describe('reading a template: what is refused', () => {
  test('a type that is not one of the six, naming them', async () => {
    const { app } = createTestApp()
    for (const type of ['spec', 'PRDs', 'documents', '0']) {
      const response = await app.request(`/v1/templates/${type}`, { headers: asAlice() })
      expect(response.status, type).toBe(400)
      const problem = await problemOf(response)
      expect(problem.type, type).toBe(problemType(problemTypes.requestValidation))
      expect(
        problem.errors?.map((issue) => issue.path),
        type,
      ).toEqual(['param.type'])
      for (const known of documentTypes) {
        expect(problem.errors?.[0]?.message, type).toContain(known)
      }
    }
  })

  test('the path without a type', async () => {
    const { app } = createTestApp()
    for (const path of ['/v1/templates', '/v1/templates/', '/v1/templates/prd/More']) {
      const response = await app.request(path, { headers: asAlice() })
      // A route that is not there: with credentials the answer says so.
      expect(response.status, path).toBe(404)
    }
  })

  test('is a fault of the service when the name of the caller is not a slug, and never an invalid file', async () => {
    const { app, auth } = createTestApp()
    // The configuration refuses such a name; the stand-in can make one, to see what the route does with it.
    const odd = auth.add('Not A Slug', ['docs:read'])
    const response = await app.request('/v1/templates/prd', { headers: bearer(odd.token) })
    expect(response.status).toBe(500)
    const problem = await problemOf(response)
    expect(problem.type).toBe(problemType(problemTypes.internal))
    expect(problem.detail).toBeUndefined()
    expect(JSON.stringify(problem)).not.toContain('Not A Slug')
  })
})
