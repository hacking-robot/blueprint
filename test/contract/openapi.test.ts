import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { jsonContent, requestExample } from '../../src/routes/openapi'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { exampleOf, faultsOfReference, fits } from '../helpers/reference'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** The committed document. API changes show up as a diff of this file. */
const snapshotPath = new URL('./snapshots/openapi.json', import.meta.url)

async function currentDocument(): Promise<string> {
  const response = await createTestApp({ role: 'api' }).app.request('/v1/openapi.json')
  if (response.status !== 200) throw new Error(`OpenAPI route answered ${response.status}`)
  return `${JSON.stringify(await response.json(), null, 2)}\n`
}

async function document(): Promise<Json> {
  return JSON.parse(await currentDocument()) as Json
}

/** The operation of a path in the document, as an object to change. */
async function operation(method: string, path: string): Promise<Record<string, Json>> {
  const whole = await currentDocument()
  const parsed = JSON.parse(whole) as {
    paths: Record<string, Record<string, Record<string, Json>>>
  }
  const found = parsed.paths[path]?.[method]
  if (found === undefined) throw new Error(`No ${method.toUpperCase()} ${path} in the document`)
  return found
}

describe('the OpenAPI document', () => {
  test('equals its committed snapshot', async () => {
    const current = await currentDocument()
    if (process.env.UPDATE_SNAPSHOTS === '1') {
      await Bun.write(snapshotPath, current)
    }
    expect(current).toBe(await Bun.file(snapshotPath).text())
  })
})

describe('the reference', () => {
  test('gives every operation a summary, a description, and an example of its request and of its answer', async () => {
    expect(faultsOfReference(await document())).toEqual([])
  })

  test('names an operation without a summary', async () => {
    const whoami = await operation('get', '/v1/whoami')
    delete whoami.summary
    expect(faultsOfReference({ paths: { '/v1/whoami': { get: whoami } } })).toEqual([
      'GET /v1/whoami: no summary',
    ])
  })

  test('names an operation without a description', async () => {
    const whoami = await operation('get', '/v1/whoami')
    delete whoami.description
    expect(faultsOfReference({ paths: { '/v1/whoami': { get: whoami } } })).toEqual([
      'GET /v1/whoami: no description',
    ])
  })

  test('names an operation without an example of its answer', async () => {
    const whoami = await operation('get', '/v1/whoami')
    const responses = whoami.responses as unknown as {
      '200': { content: { 'application/json': Record<string, Json> } }
    }
    delete responses['200'].content['application/json'].example
    expect(faultsOfReference({ paths: { '/v1/whoami': { get: whoami } } })).toEqual([
      'GET /v1/whoami: no example of its 200 answer',
    ])
  })

  test('names an operation without an example of its request', async () => {
    // The example of a request travels with its schema.
    const whole = (await document()) as unknown as Record<string, Json>
    const schemas = (whole.components as { schemas: Record<string, Json> }).schemas
    const without = { ...whole, components: { schemas: { ...schemas, CreateClientRequest: {} } } }
    expect(faultsOfReference(without)).toEqual(['POST /v1/clients: no example of its request'])
  })

  test('names an operation that describes no successful answer', async () => {
    const revoke = await operation('delete', '/v1/clients/{id}')
    const responses = revoke.responses as Record<string, Json>
    delete responses['204']
    expect(faultsOfReference({ paths: { '/v1/clients/{id}': { delete: revoke } } })).toEqual([
      'DELETE /v1/clients/{id}: no successful answer described',
    ])
  })

  test('takes an answer without content, such as a 204, as its own example', () => {
    const document: Json = {
      paths: {
        '/v1/clients/{id}': {
          delete: {
            summary: 'Revoke',
            description: 'Revokes the client.',
            responses: { '204': { description: 'No body.' } },
          },
        },
      },
    }
    expect(faultsOfReference(document)).toEqual([])
  })

  test('answers with the shape of each example when the example is what is sent', async () => {
    const { app, auth } = createTestApp()
    // A client for the list; the example of the create creates "my-pipeline", so this one has another name.
    auth.add('docs-bot', ['docs:read'])
    const revoked = auth.add('ci', ['docs:read'])
    const whole = await document()
    const paths = (whole as { paths: Record<string, Record<string, Record<string, Json>>> }).paths
    let checked = 0
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, value] of Object.entries(methods)) {
        const operation = value as unknown as {
          requestBody?: { content?: Record<string, Record<string, Json>> }
          responses?: Record<string, { content?: Record<string, Record<string, Json>> }>
        }
        const success = Object.entries(operation.responses ?? {}).find(([status]) =>
          status.startsWith('2'),
        )
        if (success === undefined) throw new Error(`No success described for ${method} ${path}`)
        const [status, response] = success
        const name = `${method.toUpperCase()} ${path}`
        const request = Object.values(operation.requestBody?.content ?? {})[0]
        const body = request === undefined ? undefined : exampleOf(request, whole)
        const answer = await app.request(path.replace('{id}', revoked.view.id), {
          method: method.toUpperCase(),
          headers: {
            Authorization: basicCredentials('alice', HUMANS.alice),
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        expect(answer.status, name).toBe(Number(status))
        const example = Object.values(response.content ?? {}).map((media) =>
          exampleOf(media, whole),
        )[0]
        const text = await answer.text()
        if (example === undefined) {
          expect(text, name).toBe('')
          continue
        }
        expect(text, name).not.toBe('')
        expect(fits(example, JSON.parse(text) as Json), name).toEqual([])
        checked += 1
      }
    }
    expect(checked).toBe(6)
  })

  test('stops the service on an example that does not match its schema', () => {
    expect(() => jsonContent(z.object({ name: z.string() }), { name: 5 })).toThrow(
      'An example in the reference does not match its schema',
    )
    expect(() => requestExample(z.object({ name: z.string() }), {})).toThrow(
      'An example in the reference does not match its schema',
    )
    expect(() => jsonContent(z.object({ name: z.string() }), { name: 'a' })).not.toThrow()
  })

  test('finds where an example and an answer part ways', () => {
    const example: Json = { a: 'text', list: [{ n: 1 }], none: null, flag: true }
    expect(
      fits(example, { a: 'x', list: [{ n: 2, more: 1 }], none: null, flag: false, extra: 1 }),
    ).toEqual([])
    expect(fits(example, { a: 'x', list: [], none: null, flag: true })).toEqual([])
    expect(fits(example, { a: 1, list: [{ n: 'x' }], none: 1, flag: 'yes' })).toEqual([
      '$.a: string in the example, number in the answer',
      '$.list[0].n: number in the example, string in the answer',
      '$.flag: boolean in the example, string in the answer',
    ])
    expect(fits({ a: { b: [1] } }, { a: { c: 1 } })).toEqual([
      '$.a.b: in the example, not in the answer',
    ])
    // A null on either side passes.
    expect(fits({ a: 'text', list: [1] }, { a: null, list: null })).toEqual([])
    expect(fits({ a: null }, { a: 'text' })).toEqual([])
    expect(fits({ a: [1] }, { a: { b: 1 } })).toEqual([
      '$.a: a list in the example, not in the answer',
    ])
    expect(fits({ a: {} }, { a: [] })).toEqual(['$.a: a block in the example, not in the answer'])
    expect(fits({ a: 1 }, {})).toEqual(['$.a: in the example, not in the answer'])
  })

  test('reads the example of a body from the body itself or from the schema it refers to', () => {
    const document: Json = {
      components: {
        schemas: {
          Request: { examples: [{ name: 'a' }] },
          Other: { example: { name: 'b' } },
          None: {},
        },
      },
    }
    expect(exampleOf({ example: { name: 'here' } }, document)).toEqual({ name: 'here' })
    expect(exampleOf({ schema: { $ref: '#/components/schemas/Request' } }, document)).toEqual({
      name: 'a',
    })
    expect(exampleOf({ schema: { $ref: '#/components/schemas/Other' } }, document)).toEqual({
      name: 'b',
    })
    expect(exampleOf({ schema: { $ref: '#/components/schemas/None' } }, document)).toBeUndefined()
    expect(
      exampleOf({ schema: { $ref: '#/components/schemas/Missing' } }, document),
    ).toBeUndefined()
    expect(exampleOf({ schema: { $ref: '#/components/schemas/None' } }, null)).toBeUndefined()
  })
})
