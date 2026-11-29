import { describe, expect, test } from 'bun:test'
import { problemTypes } from '../../src/domain/problems'
import { processMarkdownHeader } from '../../src/markdown/header'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials, fakeToken } from '../helpers/auth'
import { aCollection } from '../helpers/collection'
import { encode, MINIMAL_DOCUMENT, NEW_ID, NOW } from '../helpers/header'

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
const errorsOf = async (response: Response) =>
  ((await problemOf(response)).errors ?? []).map((issue) => [issue.path, issue.message] as const)

/** A patch of the example collection, as alice. The body may be text, for what an object literal cannot hold. */
const change = (app: TestApp, body: string | object) =>
  app.request('/v1/collections/applications/checkout', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...asAlice() },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

const CHECKOUT = {
  kind: 'application',
  slug: 'checkout',
  name: 'Checkout',
  owners: ['payments-platform'],
}

describe('the routes of collections: who may call them', () => {
  const routes: [method: string, path: string, body?: unknown][] = [
    ['GET', '/v1/collections'],
    ['POST', '/v1/collections', CHECKOUT],
    ['GET', '/v1/collections/applications/checkout'],
    ['PATCH', '/v1/collections/applications/checkout', { name: 'Till' }],
    ['DELETE', '/v1/collections/applications/checkout'],
  ]

  test('every one of them needs credentials', async () => {
    const { app } = createTestApp()
    for (const [method, path, body] of routes) {
      const response = await app.request(path, {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' } }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      expect(response.status, `${method} ${path}`).toBe(401)
    }
  })

  test('a person may read and change collections, because a person needs no scope', async () => {
    const { app } = createTestApp()
    const created = await app.request('/v1/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: JSON.stringify(CHECKOUT),
    })
    expect(created.status).toBe(201)
    expect((await app.request('/v1/collections', { headers: asAlice() })).status).toBe(200)
    expect(
      (await app.request('/v1/collections/applications/checkout', { headers: asAlice() })).status,
    ).toBe(200)
  })

  test('reading needs the docs:read scope, and changing needs collections:admin', async () => {
    const { app, auth } = createTestApp()
    auth.add('catalog', ['collections:admin'])
    auth.add('reader', ['docs:read'])
    auth.add('writer', ['docs:write'])
    const catalog = bearer(fakeToken('catalog'))
    const reader = bearer(fakeToken('reader'))
    const writer = bearer(fakeToken('writer'))

    expect((await app.request('/v1/collections', { headers: reader })).status).toBe(200)
    const listed = await app.request('/v1/collections', { headers: catalog })
    expect(listed.status).toBe(403)
    expect((await problemOf(listed)).detail).toContain('"docs:read"')

    const create = (headers: Record<string, string>) =>
      app.request('/v1/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(CHECKOUT),
      })
    expect((await create(catalog)).status).toBe(201)
    const refused = await create(writer)
    expect(refused.status).toBe(403)
    expect((await problemOf(refused)).detail).toContain('"collections:admin"')
    expect((await create(reader)).status).toBe(403)
  })
})

describe('listing collections', () => {
  test('answers every collection, archived ones included, and those of one kind when asked', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    collections.add(aCollection({ slug: 'ledger', address: 'applications/ledger', name: 'Ledger' }))
    collections.add(
      aCollection({
        kind: 'infrastructure',
        slug: 'kafka',
        address: 'infrastructure/kafka',
        name: 'Kafka',
        status: 'archived',
        archived_at: '2026-11-29T12:30:00.000Z',
      }),
    )
    const every = await app.request('/v1/collections', { headers: asAlice() })
    expect(every.status).toBe(200)
    const body = (await every.json()) as { collections: { address: string; status: string }[] }
    expect(body.collections.map((collection) => collection.address)).toEqual([
      'applications/checkout',
      'applications/ledger',
      'infrastructure/kafka',
    ])
    expect(body.collections[2]?.status).toBe('archived')

    const applications = await app.request('/v1/collections?kind=applications', {
      headers: asAlice(),
    })
    expect(
      ((await applications.json()) as { collections: { address: string }[] }).collections.map(
        (collection) => collection.address,
      ),
    ).toEqual(['applications/checkout', 'applications/ledger'])
  })

  test('refuses a kind that is not written as the API writes it, and a parameter it does not know', async () => {
    const { app } = createTestApp()
    const singular = await app.request('/v1/collections?kind=application', { headers: asAlice() })
    expect(singular.status).toBe(400)
    expect((await problemOf(singular)).type).toBe(problemType(problemTypes.requestValidation))
    expect(
      (
        await errorsOf(
          await app.request('/v1/collections?kind=application', { headers: asAlice() }),
        )
      )[0]?.[0],
    ).toBe('query.kind')
    const unknown = await app.request('/v1/collections?other=1', { headers: asAlice() })
    expect(unknown.status).toBe(400)
    expect((await errorsOf(unknown))[0]?.[0]).toBe('query')
  })
})

describe('creating a collection', () => {
  function post(app: TestApp, body: unknown, headers: Record<string, string>) {
    return app.request('/v1/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  }

  test('answers 201 with the collection and where it is', async () => {
    const { app, collections } = createTestApp()
    const response = await post(
      app,
      { ...CHECKOUT, description: 'The checkout service', default_classification: 'confidential' },
      asAlice(),
    )
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      collection: { kind: string; slug: string; address: string; name: string }
    }
    expect(body.collection).toMatchObject({
      kind: 'application',
      slug: 'checkout',
      address: 'applications/checkout',
      name: 'Checkout',
    })
    expect(response.headers.get('Location')).toBe('/v1/collections/applications/checkout')
    // The write is attributed to the person, with the identifier of the request.
    expect(collections.calls.create[0]).toMatchObject({
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
  })

  test('the name is stored without the spaces at its ends', async () => {
    const { app, collections } = createTestApp()
    await post(app, { ...CHECKOUT, name: '  Checkout  ' }, asAlice())
    expect(collections.calls.create[0]?.input.name).toBe('Checkout')
  })

  test('a slug that a collection has gets a 409', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    const response = await post(app, CHECKOUT, asAlice())
    expect(response.status).toBe(409)
    const body = await problemOf(response)
    expect(body.type).toBe(problemType(problemTypes.conflict))
    expect(body.detail).toContain('applications/checkout')
  })

  test('refuses a body that does not match the schema, field by field', async () => {
    const { app, collections } = createTestApp()
    const cases: [unknown, string][] = [
      [{ ...CHECKOUT, kind: 'applications' }, 'body.kind'],
      [{ ...CHECKOUT, slug: 'Checkout' }, 'body.slug'],
      [{ ...CHECKOUT, name: '   ' }, 'body.name'],
      [{ ...CHECKOUT, owners: [] }, 'body.owners'],
      [{ ...CHECKOUT, owners: ['a', 'a'] }, 'body.owners.1'],
      [{ ...CHECKOUT, default_classification: 'secret' }, 'body.default_classification'],
      [{ ...CHECKOUT, discription: 'A typo' }, 'body'],
      [{ ...CHECKOUT, status: 'active' }, 'body'],
    ]
    for (const [body, path] of cases) {
      const response = await post(app, body, asAlice())
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(
        (await errorsOf(response)).some(([where]) => where === path),
        path,
      ).toBe(true)
    }
    // A label with an empty value is refused where it stands, as it is in a header, and is not a failure of the service.
    const label = await post(app, { ...CHECKOUT, labels: { team: null } }, asAlice())
    expect(label.status).toBe(400)
    expect((await errorsOf(label))[0]?.[0]).toBe('body.labels.team')
    const unknownKey = await post(app, { ...CHECKOUT, discription: 'A typo' }, asAlice())
    expect((await errorsOf(unknownKey))[0]?.[1]).toContain('"discription"')
    expect(collections.calls.create).toHaveLength(0)
  })

  test('refuses text the store could not give back as it was sent: a null character, or half of a surrogate pair', async () => {
    const { app, collections } = createTestApp()
    const nul = await post(app, { ...CHECKOUT, name: 'Checkout\u0000' }, asAlice())
    expect(nul.status).toBe(400)
    expect((await errorsOf(nul))[0]?.[0]).toBe('body.name')
    for (const half of ['a\uD800b', 'a\uDC00b']) {
      const broken = await post(app, { ...CHECKOUT, description: half }, asAlice())
      expect(broken.status, JSON.stringify(half)).toBe(400)
      expect((await errorsOf(broken))[0]?.[0]).toBe('body.description')
    }
    expect(collections.calls.create).toHaveLength(0)
  })

  test('takes a whole pair, such as an emoji, in the name and in the description', async () => {
    // Found in the review of R1.3: the check for half of a pair read the text by its units, so a whole pair matched too, and an emoji was refused as "half of a pair".
    const { app, collections } = createTestApp()
    const name = 'Checkout 🛒'
    const description = 'Ships 🚀 every week'
    const created = await post(app, { ...CHECKOUT, name, description }, asAlice())
    expect(created.status).toBe(201)
    // What the route hands the service is the text as it was sent.
    expect(collections.calls.create[0]?.input).toMatchObject({ name, description })
    expect(((await created.json()) as { collection: unknown }).collection).toMatchObject({
      name,
      description,
    })
    collections.add(aCollection())
    const changed = await change(app, { description: 'Ledger, pricing and 𝕏' })
    expect(changed.status).toBe(200)
  })

  test('refuses a label key called __proto__, which would otherwise be left out in silence', async () => {
    // Found in the review of R1.3. The record of Zod drops the key without a word, so a patch that sent it read as "no labels at all", and cleared them.
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    // Sent as text, since JSON.stringify cannot write such a key from an object literal.
    const onCreate = await post(
      app,
      '{"kind":"application","slug":"till","name":"Till","owners":["payments-platform"],"labels":{"team":"a","__proto__":"x"}}',
      asAlice(),
    )
    expect(onCreate.status).toBe(400)
    expect((await errorsOf(onCreate))[0]).toEqual([
      'body.labels.__proto__',
      'is a key the service cannot keep. "__proto__" is reserved, and it would be left out in silence. Choose another name',
    ])
    expect(collections.calls.create).toHaveLength(0)

    const onPatch = await change(app, '{"labels":{"__proto__":"x"}}')
    expect(onPatch.status).toBe(400)
    expect((await errorsOf(onPatch))[0]?.[0]).toBe('body.labels.__proto__')
    // The patch never reached the service: the labels are as they were.
    expect(collections.calls.update).toHaveLength(0)
    expect(await collections.service.get('application', 'checkout')).toMatchObject({
      labels: { team: 'payments' },
    })

    // At the top of the body, it is a key the body does not know.
    const onTop = await post(
      app,
      '{"kind":"application","slug":"till","name":"Till","owners":["payments-platform"],"__proto__":{"name":"Till"}}',
      asAlice(),
    )
    expect(onTop.status).toBe(400)
    expect((await errorsOf(onTop))[0]?.[1]).toContain('"__proto__"')
    expect(collections.calls.create).toHaveLength(0)
  })

  test('refuses more labels than a collection may carry', async () => {
    const { app } = createTestApp()
    const labels = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`k${index}`, 'v']))
    const response = await post(app, { ...CHECKOUT, labels }, asAlice())
    expect(response.status).toBe(400)
    expect((await errorsOf(response))[0]?.[0]).toBe('body.labels')
  })

  test('a body that is not JSON gets a 400, and a body in another media type a 415', async () => {
    const { app } = createTestApp()
    const broken = await post(app, '{"name": "Checkout", ', asAlice())
    expect(broken.status).toBe(400)
    const form = await app.request('/v1/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...asAlice() },
      body: 'name=Checkout',
    })
    expect(form.status).toBe(415)
    expect((await problemOf(form)).type).toBe(problemType(problemTypes.unsupportedMediaType))
  })
})

describe('reading a collection', () => {
  test('answers the collection of a kind with a slug, archived or not', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    collections.add(
      aCollection({
        kind: 'initiative',
        slug: 'psd2',
        address: 'initiatives/psd2',
        status: 'archived',
        archived_at: '2026-11-29T12:30:00.000Z',
      }),
    )
    const active = await app.request('/v1/collections/applications/checkout', {
      headers: asAlice(),
    })
    expect(active.status).toBe(200)
    expect(((await active.json()) as { collection: { status: string } }).collection.status).toBe(
      'active',
    )
    const archived = await app.request('/v1/collections/initiatives/psd2', { headers: asAlice() })
    expect(archived.status).toBe(200)
    expect(((await archived.json()) as { collection: { status: string } }).collection.status).toBe(
      'archived',
    )
  })

  test('answers 404 for a collection that does not exist', async () => {
    const { app } = createTestApp()
    const response = await app.request('/v1/collections/applications/ghost', {
      headers: asAlice(),
    })
    expect(response.status).toBe(404)
    expect((await problemOf(response)).type).toBe(problemType(problemTypes.notFound))
  })

  test('refuses a kind or a slug that is not written as the API writes it', async () => {
    const { app } = createTestApp()
    const singular = await app.request('/v1/collections/application/checkout', {
      headers: asAlice(),
    })
    expect(singular.status).toBe(400)
    expect((await errorsOf(singular))[0]?.[0]).toBe('param.kind')
    const capital = await app.request('/v1/collections/applications/Checkout', {
      headers: asAlice(),
    })
    expect(capital.status).toBe(400)
    expect((await errorsOf(capital))[0]?.[0]).toBe('param.slug')
  })
})

describe('changing a collection', () => {
  function patch(app: TestApp, slug: string, body: unknown, headers: Record<string, string>) {
    return app.request(`/v1/collections/applications/${slug}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  }

  test('answers the collection after the change, and the write is attributed', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    const response = await patch(
      app,
      'checkout',
      { description: 'The checkout service', labels: { team: 'payments', tier: 'critical' } },
      asAlice(),
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { collection: { description: string; labels: object } }
    expect(body.collection.description).toBe('The checkout service')
    expect(body.collection.labels).toEqual({ team: 'payments', tier: 'critical' })
    expect(collections.calls.update[0]).toMatchObject({
      kind: 'application',
      slug: 'checkout',
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
  })

  test('a field left out stays, and a field set to null is cleared', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection({ default_classification: 'confidential' }))
    const cleared = await patch(
      app,
      'checkout',
      { description: null, default_classification: null, labels: null },
      asAlice(),
    )
    expect(cleared.status).toBe(200)
    const collection = (await cleared.json()) as { collection: Record<string, unknown> }
    expect(collection.collection).toMatchObject({
      name: 'Checkout',
      owners: ['payments-platform'],
      description: null,
      default_classification: null,
      labels: {},
    })
  })

  test('answers 404 for a collection that does not exist', async () => {
    const { app } = createTestApp()
    const response = await patch(app, 'ghost', { name: 'Ghost' }, asAlice())
    expect(response.status).toBe(404)
  })

  test('refuses a patch that changes nothing, and fields that cannot change', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    const cases: [unknown, string][] = [
      [{}, 'body'],
      [{ status: 'active' }, 'body'],
      [{ kind: 'initiative' }, 'body'],
      [{ slug: 'till' }, 'body'],
      [{ name: '' }, 'body.name'],
      [{ owners: ['payments-platform', 'payments-platform'] }, 'body.owners.1'],
    ]
    for (const [body, path] of cases) {
      const response = await patch(app, 'checkout', body, asAlice())
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(
        (await errorsOf(response)).some(([where]) => where === path),
        path,
      ).toBe(true)
    }
    expect(collections.calls.update).toHaveLength(0)
  })

  test('a body in another media type gets a 415', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    const response = await app.request('/v1/collections/applications/checkout', {
      method: 'PATCH',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: 'name=Till',
    })
    expect(response.status).toBe(415)
  })
})

describe('archiving a collection', () => {
  function archive(app: TestApp, slug: string, headers: Record<string, string>) {
    return app.request(`/v1/collections/applications/${slug}`, { method: 'DELETE', headers })
  }

  test('answers 204 with no body, and the write is attributed', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    const response = await archive(app, 'checkout', asAlice())
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(collections.calls.archive[0]).toMatchObject({
      kind: 'application',
      slug: 'checkout',
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
  })

  test('archiving a collection that was archived already is not an error, and changes nothing the second time', async () => {
    const { app, collections } = createTestApp()
    collections.add(aCollection())
    const read = async () =>
      (await (
        await app.request('/v1/collections/applications/checkout', { headers: asAlice() })
      ).json()) as {
        collection: unknown
      }
    expect((await archive(app, 'checkout', asAlice())).status).toBe(204)
    const archived = await read()
    expect(archived.collection).toMatchObject({ status: 'archived' })
    expect((await archive(app, 'checkout', asAlice())).status).toBe(204)
    // The second request changed nothing: the collection is what the first request left.
    expect((await read()).collection).toEqual(archived.collection)
    expect(collections.calls.archive).toHaveLength(2)
  })

  test('answers 404 for a collection that does not exist', async () => {
    const { app } = createTestApp()
    const response = await archive(app, 'ghost', asAlice())
    expect(response.status).toBe(404)
    expect((await problemOf(response)).type).toBe(problemType(problemTypes.notFound))
  })

  test('a kind written otherwise than as its segment gets a 400', async () => {
    const { app } = createTestApp()
    const response = await app.request('/v1/collections/application/checkout', {
      method: 'DELETE',
      headers: asAlice(),
    })
    expect(response.status).toBe(400)
    expect((await errorsOf(response))[0]?.[0]).toBe('param.kind')
  })
})

describe('the index of collections that the header module asks', () => {
  test('knows a collection once it is created over the API, and knows it is archived', async () => {
    const { app, collections } = createTestApp()
    const file = () =>
      processMarkdownHeader(encode(MINIMAL_DOCUMENT), {
        actor: 'david',
        path: 'applications/checkout/runbooks/reconcile.md',
        now: NOW,
        newId: () => NEW_ID,
        references: {
          collection: (address) => collections.service.stateOf(address),
          document: async () => true,
        },
      })

    // Before the collection exists, the header that names it is refused.
    const missing = await file()
    expect(missing.ok ? [] : missing.issues.map((issue) => issue.message)).toEqual([
      'names a collection that does not exist: applications/checkout',
    ])

    const created = await app.request('/v1/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: JSON.stringify(CHECKOUT),
    })
    expect(created.status).toBe(201)
    expect((await file()).ok).toBe(true)

    const archived = await app.request('/v1/collections/applications/checkout', {
      method: 'DELETE',
      headers: asAlice(),
    })
    expect(archived.status).toBe(204)
    const refused = await file()
    expect(refused.ok ? [] : refused.issues.map((issue) => issue.message)).toEqual([
      'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
    ])

    // A text that is not the address of a collection is missing, and is no error of the index.
    expect(await collections.service.stateOf('nonsense')).toBe('missing')
    expect(collections.calls.asked).toEqual([
      'applications/checkout',
      'applications/checkout',
      'applications/checkout',
      'nonsense',
    ])
  })
})
