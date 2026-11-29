import { describe, expect, test } from 'bun:test'
import { scopes } from '../../src/domain/auth/scopes'
import { problemTypes } from '../../src/domain/problems'
import { createTestApp, HUMANS, READY, readinessWith } from '../helpers/app'
import { basicCredentials, fakeToken } from '../helpers/auth'

type TestApp = ReturnType<typeof createTestApp>['app']

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
const basic = (name: string, password: string) => ({
  Authorization: basicCredentials(name, password),
})
const asAlice = () => basic('alice', HUMANS.alice)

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

describe('identifying the caller', () => {
  test('a request without credentials gets a 401 problem and a Bearer challenge', async () => {
    const response = await createTestApp().app.request('/v1/whoami')
    expect(response.status).toBe(401)
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    const challenge = response.headers.get('WWW-Authenticate')
    expect(challenge).toBe('Bearer realm="blueprint"')
    // A Basic challenge would make a browser open its own sign-in prompt (ui.md, 7.7).
    expect(challenge).not.toMatch(/[Bb]asic/)
    const body = await problemOf(response)
    expect(body.type).toBe(problemType(problemTypes.unauthorized))
    expect(body.status).toBe(401)
    expect(body.request_id).toBe(response.headers.get('X-Request-Id') ?? '')
  })

  test('a person is identified by the account and holds every scope', async () => {
    const response = await createTestApp().app.request('/v1/whoami', {
      headers: basic('alice', HUMANS.alice),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ kind: 'human', name: 'alice', scopes: [...scopes] })
  })

  test('a wrong password and an unknown account get the same answer as no credentials', async () => {
    const { app, auth } = createTestApp()
    for (const credentials of [
      basic('alice', 'not-her-password'),
      basic('nobody', HUMANS.alice),
      basic('alice', ''),
    ]) {
      const response = await app.request('/v1/whoami', { headers: credentials })
      expect(response.status).toBe(401)
      expect((await problemOf(response)).detail).toBe('The credentials are not recognised.')
    }
    expect(auth.calls.authenticateToken).toHaveLength(0)
  })

  test('Basic credentials that are not a name and a password are refused', async () => {
    const { app } = createTestApp()
    const notAPair = { Authorization: `Basic ${Buffer.from('no colon here').toString('base64')}` }
    expect((await app.request('/v1/whoami', { headers: notAPair })).status).toBe(401)
    expect((await app.request('/v1/whoami', { headers: { Authorization: 'Basic ' } })).status).toBe(
      401,
    )
  })

  test('a service token identifies the client, with the scopes of the token', async () => {
    const { app, auth } = createTestApp()
    auth.add('ci', ['docs:write', 'search'])
    const response = await app.request('/v1/whoami', { headers: bearer(fakeToken('ci')) })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      kind: 'service',
      name: 'ci',
      scopes: ['docs:write', 'search'],
    })
  })

  test('the scheme is read without regard to case', async () => {
    const { app, auth } = createTestApp()
    auth.add('ci', ['docs:read'])
    const response = await app.request('/v1/whoami', {
      headers: { Authorization: `bearer ${fakeToken('ci')}` },
    })
    expect(response.status).toBe(200)
  })

  test('an unknown or revoked token, or one of the wrong shape, gets a 401', async () => {
    const { app, auth } = createTestApp()
    const revoked = auth.add('old', ['docs:read'])
    revoked.revoked = true
    const tokens = [
      fakeToken('nobody'),
      revoked.token,
      'bp_',
      `sk_${'x'.repeat(43)}`,
      fakeToken('ci').slice(0, 20),
      `${fakeToken('ci')}!`,
    ]
    for (const token of tokens) {
      const response = await app.request('/v1/whoami', { headers: bearer(token) })
      expect(response.status).toBe(401)
    }
    // A token of the wrong shape is not looked up at all.
    expect(auth.calls.authenticateToken).toEqual([fakeToken('nobody'), revoked.token])
  })

  test('a scheme the API does not take is named in the answer', async () => {
    const { app } = createTestApp()
    const digest = await app.request('/v1/whoami', { headers: { Authorization: 'Digest abc' } })
    expect(digest.status).toBe(401)
    expect((await problemOf(digest)).detail).toContain('"digest"')
    const garbage = await app.request('/v1/whoami', { headers: { Authorization: '<script> x' } })
    expect((await problemOf(garbage)).detail).not.toContain('<script>')
  })

  test('an unknown route under /v1 needs credentials before it says that it does not exist', async () => {
    const { app } = createTestApp()
    expect((await app.request('/v1/nothing-here')).status).toBe(401)
    expect((await app.request('/v1/nothing-here', { headers: asAlice() })).status).toBe(404)
  })

  test('the OpenAPI document and the health routes need no credentials', async () => {
    const { app } = createTestApp()
    for (const path of ['/v1/openapi.json', '/healthz', '/readyz']) {
      expect((await app.request(path)).status).toBe(200)
    }
  })
})

describe('scopes', () => {
  function withClient(name: string, clientScopes: (typeof scopes)[number]) {
    const test = createTestApp()
    test.auth.add(name, [clientScopes])
    return { app: test.app, headers: bearer(fakeToken(name)) }
  }

  test('a client without the scope of a route gets a 403 that names the scope', async () => {
    const { app, headers } = withClient('reader', 'docs:read')
    const response = await app.request('/v1/clients', { headers })
    expect(response.status).toBe(403)
    const body = await problemOf(response)
    expect(body.type).toBe(problemType(problemTypes.forbidden))
    expect(body.detail).toContain('"admin"')
    expect(body.detail).toContain('docs:read')
  })

  test('a client with the admin scope may list clients', async () => {
    const { app, headers } = withClient('operator', 'admin')
    const response = await app.request('/v1/clients', { headers })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { clients: { name: string; scopes: string[] }[] }
    expect(body.clients.map((client) => client.name)).toEqual(['operator'])
  })

  test('a person may list clients, because a person needs no scope', async () => {
    const { app, auth } = createTestApp()
    auth.add('ci', ['docs:read'])
    const response = await app.request('/v1/clients', { headers: basic('bob', HUMANS.bob) })
    expect(response.status).toBe(200)
  })
})

describe('creating a client', () => {
  function post(app: TestApp, body: unknown, headers: Record<string, string>) {
    return app.request('/v1/clients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  }

  test('a person creates a client and receives its token once', async () => {
    const { app, auth } = createTestApp()
    const response = await post(
      app,
      { name: 'ci-pipeline', scopes: ['docs:write', 'search'] },
      asAlice(),
    )
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      client: { id: string; name: string; scopes: string[]; revoked_at: null }
      token: string
    }
    expect(body.client.name).toBe('ci-pipeline')
    expect(body.client.scopes).toEqual(['docs:write', 'search'])
    expect(body.client.revoked_at).toBeNull()
    expect(body.token).toBe(fakeToken('ci-pipeline'))
    expect(response.headers.get('Location')).toBe(`/v1/clients/${body.client.id}`)
    // The write is attributed to the person, with the identifier of the request.
    expect(auth.calls.createClient[0]).toMatchObject({
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
    expect((await app.request('/v1/whoami', { headers: bearer(body.token) })).status).toBe(200)
  })

  test('a client with the admin scope may create one, and the write is attributed to it', async () => {
    const { app, auth } = createTestApp()
    auth.add('operator', ['admin'])
    const response = await post(
      app,
      { name: 'ci', scopes: ['docs:read'] },
      bearer(fakeToken('operator')),
    )
    expect(response.status).toBe(201)
    expect(auth.calls.createClient[0]?.by).toMatchObject({ kind: 'service', name: 'operator' })
  })

  test('a body that does not match the schema gets a 400 with one issue per field', async () => {
    const { app, auth } = createTestApp()
    const response = await post(app, { name: 'CI Pipeline', scopes: [] }, asAlice())
    expect(response.status).toBe(400)
    const body = await problemOf(response)
    expect(body.type).toBe(problemType(problemTypes.requestValidation))
    expect(body.errors?.map((issue) => issue.path).sort()).toEqual(['body.name', 'body.scopes'])
    const unknownScope = await post(app, { name: 'ci', scopes: ['docs:admin'] }, asAlice())
    expect((await problemOf(unknownScope)).errors?.[0]?.path).toBe('body.scopes.0')
    const missingBody = await post(app, { scopes: ['docs:read'] }, asAlice())
    expect((await problemOf(missingBody)).errors?.[0]?.path).toBe('body.name')
    expect(auth.calls.createClient).toHaveLength(0)
  })

  test('a body that is not JSON gets a 400, and a body in another media type a 415', async () => {
    const { app } = createTestApp()
    const broken = await post(app, '{"name": "ci", ', asAlice())
    expect(broken.status).toBe(400)
    const brokenBody = await problemOf(broken)
    expect(brokenBody.type).toBe(problemType(problemTypes.requestValidation))
    expect(brokenBody.errors).toEqual([{ path: 'body', message: 'Malformed JSON in request body' }])
    const empty = await post(app, '', asAlice())
    expect(empty.status).toBe(400)
    const form = await app.request('/v1/clients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...asAlice() },
      body: 'name=ci',
    })
    expect(form.status).toBe(415)
    expect((await problemOf(form)).type).toBe(problemType(problemTypes.unsupportedMediaType))
  })

  test('a name that a live client has already gets a 409', async () => {
    const { app, auth } = createTestApp()
    auth.add('ci', ['docs:read'])
    const response = await post(app, { name: 'ci', scopes: ['docs:write'] }, asAlice())
    expect(response.status).toBe(409)
    const body = await problemOf(response)
    expect(body.type).toBe(problemType(problemTypes.conflict))
    expect(body.detail).toContain('"ci"')
  })
})

describe('revoking a client', () => {
  function revoke(app: TestApp, id: string, headers: Record<string, string>) {
    return app.request(`/v1/clients/${id}`, { method: 'DELETE', headers })
  }

  test('a person revokes a client, which stops its token at once', async () => {
    const { app, auth } = createTestApp()
    const client = auth.add('ci', ['docs:read'])
    const response = await revoke(app, client.view.id, basic('bob', HUMANS.bob))
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(auth.calls.revokeClient[0]).toMatchObject({
      id: client.view.id,
      by: { kind: 'human', name: 'bob' },
      requestId: response.headers.get('X-Request-Id'),
    })
    expect((await app.request('/v1/whoami', { headers: bearer(client.token) })).status).toBe(401)
  })

  test('a client without the admin scope cannot revoke', async () => {
    const { app, auth } = createTestApp()
    const victim = auth.add('victim', ['docs:read'])
    auth.add('reader', ['docs:read'])
    expect((await revoke(app, victim.view.id, bearer(fakeToken('reader')))).status).toBe(403)
    expect(auth.calls.revokeClient).toHaveLength(0)
  })

  test('an identifier that is not a UUID gets a 400, and an unknown client a 404', async () => {
    const { app } = createTestApp()
    const notUuid = await revoke(app, 'ci', asAlice())
    expect(notUuid.status).toBe(400)
    expect((await problemOf(notUuid)).errors?.[0]?.path).toBe('param.id')
    const missing = await revoke(app, '11111111-1111-7111-8111-111111111111', asAlice())
    expect(missing.status).toBe(404)
    expect((await problemOf(missing)).type).toBe(problemType(problemTypes.notFound))
  })

  test('revoking a client that was revoked already is not an error', async () => {
    const { app, auth } = createTestApp()
    const client = auth.add('ci', ['docs:read'])
    expect((await revoke(app, client.view.id, asAlice())).status).toBe(204)
    expect((await revoke(app, client.view.id, asAlice())).status).toBe(204)
  })
})

describe('the health routes with credentials configured', () => {
  test('readiness answers without credentials, whatever the backend state', async () => {
    const { app } = createTestApp({ readiness: readinessWith({ ...READY, status: 'unavailable' }) })
    expect((await app.request('/readyz')).status).toBe(503)
    expect((await app.request('/healthz')).status).toBe(200)
  })
})
