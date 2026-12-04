import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { ASSET_BODY_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from '../../src/app'
import { scopes } from '../../src/domain/auth/scopes'
import {
  DEFAULT_PAGE_SIZE,
  type DocumentView,
  ifMatchSatisfied,
  MAX_PAGE_SIZE,
} from '../../src/domain/documents'
import { problemTypes, problemTypeUri } from '../../src/domain/problems'
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from '../../src/domain/search'
import { EXAMPLES, jsonContent, problemContent, requestExample } from '../../src/routes/openapi'
import { createTestApp, HUMANS } from '../helpers/app'
import { anAsset } from '../helpers/asset'
import { basicCredentials } from '../helpers/auth'
import { aCollection } from '../helpers/collection'
import { aDocument } from '../helpers/document'
import { addressOf, exampleOf, faultsOfReference, fits, type Operation } from '../helpers/reference'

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

  const problemExample = (status: number, type: string): Json => ({
    type: `https://blueprint.example/problems/${type}`,
    title: `Error ${status}`,
    status,
    request_id: 'req-1',
  })

  const problem = (status: number, type: string): Json => ({
    description: `Error ${status}.`,
    content: { 'application/problem+json': { example: problemExample(status, type) } },
  })

  /** A status with one example per reason, named as OpenAPI names them. */
  const namedProblems = (...examples: Json[]): Json => ({
    description: 'More than one reason.',
    content: {
      'application/problem+json': {
        examples: Object.fromEntries(
          examples.map((value, index) => [
            `example${index + 1}`,
            { summary: `Example ${index + 1}`, value },
          ]),
        ),
      },
    },
  })

  const baseErrors = {
    '500': problem(500, 'internal'),
    '503': problem(503, 'request-timeout'),
  }

  test('takes an answer without content, such as a 204, as its own example', () => {
    const document: Json = {
      paths: {
        '/v1/clients/{id}': {
          delete: {
            summary: 'Revoke',
            description: 'Revokes the client.',
            tags: ['Access and audit'],
            responses: { '204': { description: 'No body.' }, ...baseErrors },
          },
        },
      },
    }
    expect(faultsOfReference(document)).toEqual([])
  })

  test('names an example that is empty or null, which is none', () => {
    const described = {
      summary: 'A summary',
      description: 'A description.',
      tags: ['Meta'],
      responses: { '204': { description: 'No body.' }, ...baseErrors },
    }
    const answer = (media: Json): Json => ({
      ...described,
      responses: { '200': { description: 'A body.', content: media }, ...baseErrors },
    })
    const request = (media: Json): Json => ({
      ...described,
      requestBody: { content: media },
      responses: {
        '204': { description: 'No body.' },
        '400': problem(400, 'request-validation'),
        '413': problem(413, 'payload-too-large'),
        '415': problem(415, 'unsupported-media-type'),
        ...baseErrors,
      },
    })
    const json = (media: Json): Json => ({ 'application/json': media })
    expect(faultsOfReference({ paths: { '/a': { get: answer(json({ examples: {} })) } } })).toEqual(
      ['GET /a: no example of its 200 answer'],
    )
    expect(
      faultsOfReference({ paths: { '/a': { get: answer(json({ example: null })) } } }),
    ).toEqual(['GET /a: no example of its 200 answer'])
    expect(
      faultsOfReference({ paths: { '/a': { post: request(json({ schema: { examples: [] } })) } } }),
    ).toEqual(['POST /a: no example of its request'])
    // An example that is null at the head of a list is passed over for the next one.
    expect(
      faultsOfReference({
        paths: { '/a': { post: request(json({ schema: { examples: [null, 1] } })) } },
      }),
    ).toEqual([])
  })

  test('names a parameter without an example, wherever the example may stand', () => {
    const described = {
      summary: 'A summary',
      description: 'A description.',
      tags: ['Meta'],
      responses: {
        '204': { description: 'No body.' },
        '400': problem(400, 'request-validation'),
        ...baseErrors,
      },
    }
    const document: Json = {
      components: {
        parameters: { Shared: { name: 'shared', in: 'query', example: 'x' } },
        schemas: { Limited: { examples: [20] } },
      },
    }
    expect(
      faultsOfReference({
        paths: {
          '/a/{id}': { get: { ...described, parameters: [{ name: 'id', in: 'path' }] } },
        },
      }),
    ).toEqual(['GET /a/{id}: no example of its path parameter id'])
    const parameters: Json[] = [
      { name: 'id', in: 'path', examples: ['1'] },
      { name: 'q', in: 'query', schema: { examples: ['2'] } },
      { name: 'limit', in: 'query', schema: { $ref: '#/components/schemas/Limited' } },
      { $ref: '#/components/parameters/Shared' },
      { name: 'none', in: 'query', examples: [] },
      // One that names a component which is not there.
      { $ref: '#/components/parameters/Missing' },
    ]
    expect(
      faultsOfReference({
        ...document,
        paths: { '/a/{id}': { get: { ...described, parameters } } },
      }),
    ).toEqual([
      'GET /a/{id}: no example of its query parameter none',
      'GET /a/{id}: no example of its parameter #/components/parameters/Missing',
    ])
  })

  test('names missing or undeclared area tags and missing or malformed error responses', () => {
    const ok204 = { description: 'No body.' }
    expect(
      faultsOfReference({
        tags: [{ name: 'Meta', description: 'Meta.' }],
        paths: {
          '/no-tag': {
            get: {
              summary: 'No tag',
              description: 'Missing tag.',
              responses: { '204': ok204, ...baseErrors },
            },
          },
          '/bad-tag': {
            get: {
              summary: 'Bad tag',
              description: 'Undeclared tag.',
              tags: ['Unknown'],
              responses: { '204': ok204, ...baseErrors },
            },
          },
          '/missing-errors': {
            post: {
              summary: 'Missing errors',
              description: 'Missing required errors.',
              tags: ['Meta'],
              security: [{ bearerAuth: [] }],
              parameters: [
                { name: 'id', in: 'path', example: '1' },
                { name: 'If-Match', in: 'header', example: '"etag"' },
              ],
              requestBody: { content: { 'application/json': { example: { a: 1 } } } },
              responses: { '204': ok204 },
            },
          },
          '/bad-error-shape': {
            get: {
              summary: 'Bad error shape',
              description: 'Malformed error responses.',
              tags: ['Meta'],
              responses: {
                '204': ok204,
                '400': { description: '', content: { 'application/problem+json': {} } },
                '404': { description: 'Missing content.' },
                '500': problem(404, 'not-found'),
                '503': problem(503, 'request-timeout'),
              },
            },
          },
          '/named-errors': {
            get: {
              summary: 'Named errors',
              description: 'The second of its named examples has another status.',
              tags: ['Meta'],
              responses: {
                '204': ok204,
                '403': namedProblems(
                  problemExample(403, 'forbidden'),
                  problemExample(404, 'not-found'),
                ),
                ...baseErrors,
              },
            },
          },
          '/listed-errors': {
            get: {
              summary: 'Listed errors',
              description: 'The second of a plain list of examples has another status.',
              tags: ['Meta'],
              responses: {
                '204': ok204,
                '403': {
                  description: 'Two reasons.',
                  content: {
                    'application/problem+json': {
                      examples: [
                        problemExample(403, 'forbidden'),
                        problemExample(404, 'not-found'),
                      ],
                    },
                  },
                },
                ...baseErrors,
              },
            },
          },
        },
      }),
    ).toEqual([
      'GET /no-tag: no area tag',
      'GET /bad-tag: undeclared area tag "Unknown"',
      'POST /missing-errors: no 400 error response described',
      'POST /missing-errors: no 401 error response described',
      'POST /missing-errors: no 412 error response described',
      'POST /missing-errors: no 413 error response described',
      'POST /missing-errors: no 415 error response described',
      'POST /missing-errors: no 500 error response described',
      'POST /missing-errors: no 503 error response described',
      'GET /bad-error-shape: no description of its 400 error',
      'GET /bad-error-shape: no example of its 400 error',
      'GET /bad-error-shape: no content for its 404 error',
      'GET /bad-error-shape: 500 problem example has status 404',
      'GET /named-errors: 403 problem example has status 404',
      'GET /listed-errors: 403 problem example has status 404',
    ])
  })

  test('names 400 problem examples whose issue paths do not belong to the operation, and media types setting both example and examples', () => {
    const ok204 = { description: 'No body.' }
    const bad400 = (path: string): Json => ({
      description: 'Bad request.',
      content: {
        'application/problem+json': {
          example: {
            type: 'https://blueprint.example/problems/request-validation',
            title: 'Request validation failed',
            status: 400,
            request_id: 'req-1',
            errors: [{ path, message: 'invalid' }],
          },
        },
      },
    })
    expect(
      faultsOfReference({
        tags: [{ name: 'Meta', description: 'Meta.' }],
        paths: {
          '/wrong-param/{id}': {
            get: {
              summary: 'Wrong param',
              description: 'Names an absent path parameter.',
              tags: ['Meta'],
              parameters: [{ name: 'id', in: 'path', example: '1' }],
              responses: { '204': ok204, '400': bad400('param.slug'), ...baseErrors },
            },
          },
          '/wrong-query': {
            get: {
              summary: 'Wrong query',
              description: 'Names an absent query parameter.',
              tags: ['Meta'],
              parameters: [{ name: 'kind', in: 'query', example: 'applications' }],
              responses: { '204': ok204, '400': bad400('query.limit'), ...baseErrors },
            },
          },
          '/no-query': {
            get: {
              summary: 'No query',
              description: 'Names query with no query parameters.',
              tags: ['Meta'],
              responses: { '204': ok204, '400': bad400('query'), ...baseErrors },
            },
          },
          '/no-body': {
            get: {
              summary: 'No body',
              description: 'Names body with no request body.',
              tags: ['Meta'],
              responses: { '204': ok204, '400': bad400('body.name'), ...baseErrors },
            },
          },
          '/both-examples': {
            post: {
              summary: 'Both examples',
              description: 'Sets both example and examples on request, 200 and 500.',
              tags: ['Meta'],
              requestBody: {
                content: {
                  'application/json': {
                    example: { a: 1 },
                    examples: { one: { summary: 'One', value: { a: 1 } } },
                  },
                },
              },
              responses: {
                '200': {
                  description: 'OK.',
                  content: {
                    'application/json': {
                      example: { ok: true },
                      examples: { one: { summary: 'One', value: { ok: true } } },
                    },
                  },
                },
                '400': bad400('body.a'),
                '413': problem(413, 'payload-too-large'),
                '415': problem(415, 'unsupported-media-type'),
                '500': {
                  description: 'Internal.',
                  content: {
                    'application/problem+json': {
                      example: problemExample(500, 'internal'),
                      examples: { one: { summary: 'One', value: problemExample(500, 'internal') } },
                    },
                  },
                },
                '503': problem(503, 'request-timeout'),
              },
            },
          },
          '/named-without-value': {
            get: {
              summary: 'Named without value',
              description: 'A named example without a value is none.',
              tags: ['Meta'],
              responses: {
                '204': ok204,
                '403': {
                  description: 'Forbidden.',
                  content: {
                    'application/problem+json': {
                      examples: { empty: { summary: 'Missing value' } },
                    },
                  },
                },
                ...baseErrors,
              },
            },
          },
        },
      }),
    ).toEqual([
      'GET /wrong-param/{id}: 400 problem example names absent path parameter "slug"',
      'GET /wrong-query: 400 problem example names absent query parameter "limit"',
      'GET /no-query: 400 problem example names query on an operation with no query parameters',
      'GET /no-body: 400 problem example names body on an operation with no request body',
      'POST /both-examples: request sets both example and examples',
      'POST /both-examples: 200 answer sets both example and examples',
      'POST /both-examples: 500 error sets both example and examples',
      'GET /named-without-value: no example of its 403 error',
    ])
  })

  test('describes every route the service registers, the page of the reference included', async () => {
    const { app } = createTestApp()
    // A route is registered once per handler of its chain; middleware is left out.
    const registered = [
      ...new Set(
        app.routes
          .filter((route) => route.method !== 'ALL')
          .map((route) => `${route.method} ${route.path.replace(/:([A-Za-z]+)/g, '{$1}')}`),
      ),
    ].sort()
    const whole = (await document()) as unknown as {
      paths: Record<string, Record<string, unknown>>
    }
    const described = [
      ...new Set(
        Object.entries(whole.paths).flatMap(([path, methods]) =>
          Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
        ),
      ),
    ].sort()
    expect(described).toEqual(registered)
    // prd.md, section 9: the page of the reference is an operation of the Meta area.
    expect(whole.paths['/docs']?.get).toBeDefined()
  })

  test('groups every R1 operation under the areas of prd.md section 9 in order', async () => {
    const whole = (await document()) as unknown as {
      tags: { name: string; description?: string }[]
      paths: Record<string, Record<string, { tags?: string[] }>>
    }
    const expectedAreas = [
      'Collections',
      'Documents',
      'Versions',
      'Derived data',
      'Assets',
      'Search',
      'Templates',
      'Operations',
      'Access and audit',
      'Meta',
    ]
    expect(whole.tags.map((tag) => tag.name)).toEqual(expectedAreas)
    for (const tag of whole.tags) {
      expect(tag.description?.trim()).toBeTruthy()
    }
    const counts = new Map<string, number>(expectedAreas.map((area) => [area, 0]))
    for (const methods of Object.values(whole.paths)) {
      for (const op of Object.values(methods)) {
        expect(op.tags?.length).toBe(1)
        const area = op.tags?.[0] ?? ''
        expect(counts.has(area), `unexpected area "${area}"`).toBe(true)
        counts.set(area, (counts.get(area) ?? 0) + 1)
      }
    }
    for (const [area, count] of counts) {
      expect(count, `area "${area}" has no operations`).toBeGreaterThan(0)
    }
    // Check the specific re-grouped routes from R1.D2.
    expect(whole.paths['/v1/jobs']?.get?.tags).toEqual(['Operations'])
    expect(whole.paths['/v1/jobs/{id}']?.get?.tags).toEqual(['Operations'])
    expect(whole.paths['/v1/jobs/{id}/retry']?.post?.tags).toEqual(['Operations'])
    expect(whole.paths['/v1/clients']?.get?.tags).toEqual(['Access and audit'])
    expect(whole.paths['/v1/clients']?.post?.tags).toEqual(['Access and audit'])
    expect(whole.paths['/v1/clients/{id}']?.delete?.tags).toEqual(['Access and audit'])
    expect(whole.paths['/v1/audit']?.get?.tags).toEqual(['Access and audit'])
  })

  test('introduces the five API conventions in info.description', async () => {
    const whole = (await document()) as unknown as { info: { description: string } }
    const intro = whole.info.description
    for (const heading of [
      '## Credentials',
      '## Scopes',
      '## Errors',
      '## Concurrency',
      '## Pagination',
    ]) {
      expect(intro).toContain(heading)
    }
    for (const scope of scopes) {
      expect(intro).toContain(`\`${scope}\``)
    }
    for (const kind of Object.values(problemTypes)) {
      expect(intro).toContain(problemTypeUri(kind))
    }
    expect(intro).toContain('WWW-Authenticate: Bearer realm="blueprint"')
    expect(intro).toContain('If-Match')
    expect(intro).toContain('ETag')
    expect(intro).toContain('next_cursor')
    // The numbers are those of the code they describe.
    expect(intro).toContain(`${DEFAULT_PAGE_SIZE}\` / \`${MAX_PAGE_SIZE}\``)
    expect(intro).toContain(`${DEFAULT_SEARCH_LIMIT}\` / \`${MAX_SEARCH_LIMIT}\``)
    expect(intro).toContain(`${REQUEST_TIMEOUT_MS / 1000} seconds`)
    expect(intro).toContain(`${ASSET_BODY_TIMEOUT_MS / 60_000} minutes`)
    // A weak validator never satisfies `If-Match` (RFC 9110, section 13.1.1), whatever a revision is.
    const etag = `"${EXAMPLES.document.id}-r1"`
    expect(ifMatchSatisfied(`W/${etag}`, etag)).toBe(false)
    expect(intro).toContain('A weak validator (`W/"…"`) never matches')
    expect(intro).not.toContain('weak `ETag`')
    // A body that stops arriving is closed out without an answer: it is no 503 (measured on Bun.serve in the review of R1.D2).
    expect(intro).toContain('close the connection with no answer')
    expect(intro).not.toContain('idle silence')
    // A body over the server's own limit is no problem document.
    expect(intro).toContain('empty `413`')
    // The authentication answers three ways, and the introduction names them all (the third review of R1.D2).
    expect(intro).toContain('or a scheme other than Basic and Bearer')
    expect(intro).not.toContain('Missing, malformed or unrecognised credentials')
  })

  test('shows the three answers of the authentication on the 401 of every authenticated operation', async () => {
    const { app } = createTestApp()
    // The authentication answers three ways (routes/auth.ts): no credentials, credentials it does not recognise, and a scheme it does not take.
    const requests: { headers: Record<string, string>; detail: string }[] = [
      {
        headers: {},
        detail: 'This route needs the credentials of an account, or a service token.',
      },
      {
        // A token of the shape the service reads, which no client has.
        headers: { Authorization: `Bearer bp_${'0'.repeat(43)}` },
        detail: 'The credentials are not recognised.',
      },
      {
        headers: { Authorization: 'Digest abc' },
        detail:
          'The Authorization header carries "digest". This API takes Basic credentials or a Bearer token.',
      },
    ]
    const answers: Json[] = []
    for (const { headers, detail } of requests) {
      const res = await app.request('/v1/whoami', { headers })
      expect(res.status).toBe(401)
      const body = (await res.json()) as Json
      expect((body as { detail: string }).detail).toBe(detail)
      answers.push(body)
    }
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<string, Record<string, Operation>>
    let authenticated = 0
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const name = `${method.toUpperCase()} ${path}`
        const media = operation.responses?.['401']?.content?.['application/problem+json']
        if (operation.security === undefined || operation.security.length === 0) {
          // The public operations document no 401.
          expect(media, name).toBeUndefined()
          continue
        }
        authenticated += 1
        // An example per reason, in the order of the requests, and each the answer to its request.
        const examples = Object.values(media?.examples ?? {}) as { value: Json }[]
        expect(
          examples.map((example) => (example.value as { detail?: string }).detail),
          name,
        ).toEqual(requests.map((request) => request.detail))
        for (const [index, example] of examples.entries())
          expect(fits(example.value, answers[index] ?? null), name).toEqual([])
      }
    }
    // Every operation under /v1: of the 42, the four public ones are not.
    expect(authenticated).toBe(38)
  })

  test('says of the ETag and of Cache-Control what the answers carry', async () => {
    const { app, auth, collections, documents, assets } = createTestApp()
    auth.add(EXAMPLES.client.name, [...EXAMPLES.client.scopes])
    collections.add(aCollection())
    const human = basicCredentials('alice', HUMANS.alice)
    const bytes = new TextEncoder().encode(EXAMPLES.documentContent)
    const id = auth.add('doc-owner', ['docs:read']).view.id
    documents.add(
      aDocument(
        // The header carries the id too, as the service stamped it: a write that sends the header back compares the two.
        {
          ...EXAMPLES.document,
          id,
          header: { ...EXAMPLES.document.header, id },
        } as unknown as Partial<DocumentView>,
        bytes,
      ),
    )
    assets.add(
      anAsset(
        id,
        { ...EXAMPLES.asset, document_id: id },
        new TextEncoder().encode(EXAMPLES.assetContent),
      ),
    )
    const d = `/v1/documents/${id}`
    const a = `${d}/assets/${EXAMPLES.asset.name}`
    /** What an answer carries: its ETag and its Cache-Control. */
    const carries = async (path: string, init: RequestInit = {}) => {
      const res = await app.request(path, {
        ...init,
        headers: { Authorization: human, ...((init.headers as Record<string, string>) ?? {}) },
      })
      await res.text()
      return [
        res.headers.has('etag') ? 'ETag' : 'no ETag',
        res.headers.has('cache-control') ? 'Cache-Control' : 'no Cache-Control',
      ].join(', ')
    }
    const asJson = (method: string, path: string, body: unknown) =>
      carries(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const svg = (name: string) => new File([EXAMPLES.assetContent], name, { type: 'image/svg+xml' })
    const formOf = (part: 'file' | 'files', ...names: string[]) => {
      const form = new FormData()
      for (const name of names) form.append(part, svg(name))
      return form
    }
    const both = 'ETag, Cache-Control'
    const neither = 'no ETag, no Cache-Control'

    // A document: every answer that is a document, or a list made of it alone, carries both.
    expect(await carries(d)).toBe(both)
    expect(await carries(`${d}/content`)).toBe(both)
    expect(await carries(`${d}/links`)).toBe(both)
    expect(await carries(`${d}/versions`)).toBe(both)
    expect(await carries(`${d}/versions/1`)).toBe(both)
    expect(await carries(`${d}/versions/1/content`)).toBe(both)
    expect(await carries(`/v1/resolve?reference=${encodeURIComponent(EXAMPLES.reference)}`)).toBe(
      both,
    )
    expect(await asJson('PATCH', d, { header: { milestone: 'v2.2' } })).toBe(both)
    expect(
      await asJson('PUT', `${d}/content`, { content: EXAMPLES.replaceContent.request.content }),
    ).toBe(both)
    expect(await asJson('POST', `${d}/revert`, { revision: 1 })).toBe(both)
    expect(await carries(d, { method: 'DELETE' })).toBe(neither)
    expect(await carries(`${d}/restore`, { method: 'POST' })).toBe(both)
    expect(
      await asJson('POST', '/v1/documents', {
        path: 'applications/checkout/prd/another.md',
        content: EXAMPLES.createDocument.request.content,
      }),
    ).toBe('ETag, no Cache-Control')
    expect(await carries('/v1/documents')).toBe('no ETag, Cache-Control')

    // An asset: every answer that is an asset carries both.
    expect(await carries(a)).toBe(both)
    expect(await carries(`${a}/versions`)).toBe(both)
    expect(await carries(`${a}/versions/1`)).toBe(both)
    expect(await carries(a, { method: 'PATCH', body: formOf('file', EXAMPLES.asset.name) })).toBe(
      both,
    )
    expect(await asJson('PATCH', a, { name: 'renamed.svg' })).toBe(both)
    expect(await carries(`${d}/assets`, { method: 'POST', body: formOf('files', 'one.svg') })).toBe(
      'ETag, no Cache-Control',
    )
    expect(
      await carries(`${d}/assets`, {
        method: 'POST',
        body: formOf('files', 'two.svg', 'three.svg'),
      }),
    ).toBe(neither)
    expect(await carries(`${d}/assets`)).toBe('no ETag, Cache-Control')
    expect(await carries(`${a}/renamed.svg`, { method: 'DELETE' })).toBe(neither)
    expect(await carries(`/v1/assets/${EXAMPLES.asset.id}/restore`, { method: 'POST' })).toBe(both)

    // The introduction says so.
    const intro = ((await document()) as { info: { description: string } }).info.description
    for (const words of [
      'Every answer that is a document',
      'A creation carries the ETag alone',
      'a list of documents carries `Cache-Control` alone',
      'a deletion, whose body is empty, carries neither',
      'Every answer that is an asset',
      'An upload carries the ETag alone, and only for one file',
      'a list of assets carries `Cache-Control` alone',
    ]) {
      expect(intro).toContain(words)
    }
    // It no longer says that every write carries both, which a creation, an upload and a deletion do not.
    expect(intro).not.toContain('Document reads and writes return')
  })

  test('live error responses match the problem examples documented in the reference', async () => {
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<string, Record<string, Operation>>
    const documentedExample = (
      path: string,
      method: string,
      status: string,
      mediaType = 'application/problem+json',
      // A status with one example per reason: the name of the one asked for; otherwise the first.
      named?: string,
    ): Json => {
      const media = paths[path]?.[method]?.responses?.[status]?.content?.[mediaType]
      const namedExample = (
        named === undefined
          ? undefined
          : (media?.examples as Record<string, { value: Json }> | undefined)?.[named]
      )?.value
      const found = namedExample ?? (media === undefined ? undefined : exampleOf(media, whole))
      if (found === undefined) {
        throw new Error(`No ${status} ${mediaType} example for ${method.toUpperCase()} ${path}`)
      }
      return found
    }

    const { app, auth, documents } = createTestApp()
    const human = basicCredentials('alice', HUMANS.alice)
    const reader = auth.add('reader', ['docs:read']).token
    const writer = auth.add('writer', ['docs:write']).token
    const held = aDocument(
      { ...EXAMPLES.document } as unknown as Partial<DocumentView>,
      new TextEncoder().encode(EXAMPLES.documentContent),
    )
    documents.add(held)

    const cases: {
      name: string
      path: string
      method: string
      status: number
      request: () => Response | Promise<Response>
      mediaType?: string
      named?: string
    }[] = [
      {
        name: '401 missing credentials',
        path: '/v1/whoami',
        method: 'get',
        status: 401,
        request: () => app.request('/v1/whoami'),
      },
      {
        name: '403 missing scope',
        path: '/v1/clients',
        method: 'get',
        status: 403,
        request: () =>
          app.request('/v1/clients', { headers: { Authorization: `Bearer ${reader}` } }),
      },
      {
        name: '403 service approval refused',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 403,
        // The second reason of the 403 of a write on a document, which has its own example.
        named: 'approvalByAServiceClient',
        request: () =>
          app.request(`/v1/documents/${held.view.id}`, {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${writer}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ header: { status: 'approved' } }),
          }),
      },
      {
        name: '400 invalid query',
        path: '/v1/documents',
        method: 'get',
        status: 400,
        request: () =>
          app.request('/v1/documents?limit=notanumber', {
            headers: { Authorization: human },
          }),
      },
      {
        name: '404 missing document',
        path: '/v1/documents/{id}',
        method: 'get',
        status: 404,
        request: () =>
          app.request('/v1/documents/01a228c3-b808-7e41-9a6b-000000000000', {
            headers: { Authorization: human },
          }),
      },
      {
        name: '409 duplicate client',
        path: '/v1/clients',
        method: 'post',
        status: 409,
        request: () =>
          app.request('/v1/clients', {
            method: 'POST',
            headers: { Authorization: human, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'reader', scopes: ['docs:read'] }),
          }),
      },
      {
        name: '412 stale If-Match',
        path: '/v1/documents/{id}',
        method: 'patch',
        status: 412,
        request: () =>
          app.request(`/v1/documents/${held.view.id}`, {
            method: 'PATCH',
            headers: {
              Authorization: human,
              'Content-Type': 'application/json',
              'If-Match': `"${held.view.id}-r99"`,
            },
            body: JSON.stringify({ header: { milestone: 'v2.2' } }),
          }),
      },
      {
        name: '413 body too large',
        path: '/v1/clients',
        method: 'post',
        status: 413,
        request: () => {
          const tiny = createTestApp({ documentBytes: 64 }).app
          return tiny.request('/v1/clients', {
            method: 'POST',
            headers: { Authorization: human, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'x', pad: 'a'.repeat(200_000) }),
          })
        },
      },
      {
        name: '415 unsupported media type',
        path: '/v1/clients',
        method: 'post',
        status: 415,
        request: () =>
          app.request('/v1/clients', {
            method: 'POST',
            headers: { Authorization: human, 'Content-Type': 'text/plain' },
            body: 'hello',
          }),
      },
      {
        name: '422 header validation failed',
        path: '/v1/documents',
        method: 'post',
        status: 422,
        request: () =>
          app.request('/v1/documents', {
            method: 'POST',
            headers: { Authorization: human, 'Content-Type': 'application/json' },
            // The file of the documented example: its status is not one of the document statuses.
            body: JSON.stringify({
              path: 'applications/checkout/prd/bad-header.md',
              content: [
                '---',
                'schema_version: 1',
                'title: Checkout',
                'type: prd',
                'collection: applications/checkout',
                'owners: [payments-platform]',
                'status: blessed',
                'prd:',
                '  priority: P1',
                '---',
                '',
                '# Checkout',
                '',
              ].join('\n'),
            }),
          }),
      },
      {
        name: '500 unexpected server error',
        path: '/readyz',
        method: 'get',
        status: 500,
        request: () => {
          const broken = createTestApp({
            readiness: {
              check: async () => {
                throw new Error('boom')
              },
            },
          }).app
          return broken.request('/readyz')
        },
      },
      {
        name: '503 request timeout',
        path: '/readyz',
        method: 'get',
        status: 503,
        request: () => {
          const slow = createTestApp({
            requestTimeoutMs: 25,
            readiness: {
              check: () =>
                new Promise((resolve) =>
                  setTimeout(() => resolve({ status: 'ok', checks: [] }), 200),
                ),
            },
          }).app
          return slow.request('/readyz')
        },
      },
      {
        name: '503 readiness unavailable',
        path: '/readyz',
        method: 'get',
        status: 503,
        mediaType: 'application/json',
        request: () => {
          const down = createTestApp({
            readiness: {
              check: async () => ({
                status: 'unavailable',
                checks: [
                  {
                    name: 'database',
                    ok: false,
                    duration_ms: 1,
                    detail: 'down',
                    versioning: undefined,
                  },
                ],
              }),
            },
          }).app
          return down.request('/readyz')
        },
      },
    ]

    for (const item of cases) {
      const mediaType = item.mediaType ?? 'application/problem+json'
      const res = await item.request()
      expect(res.status, item.name).toBe(item.status)
      expect(res.headers.get('content-type') ?? '', item.name).toContain(mediaType)
      const body = (await res.json()) as Json
      const example = documentedExample(
        item.path,
        item.method,
        String(item.status),
        mediaType,
        item.named,
      )
      expect(fits(example, body), item.name).toEqual([])
      if (mediaType === 'application/problem+json') {
        expect((body as { type: string }).type, item.name).toBe((example as { type: string }).type)
        expect((body as { title: string }).title, item.name).toBe(
          (example as { title: string }).title,
        )
        // The issues of a refused header are the service's own words: the header module runs under the stand-ins too.
        if (item.status === 422) {
          expect((body as { errors: unknown }).errors, item.name).toEqual(
            (example as { errors: unknown }).errors,
          )
        }
        expect((body as { status: number }).status, item.name).toBe(item.status)
        expect(res.headers.get('x-request-id'), item.name).toBe(
          (body as { request_id: string }).request_id,
        )
      }
      if (item.status === 401) {
        expect(res.headers.get('www-authenticate'), item.name).toBe('Bearer realm="blueprint"')
      }
    }
  })

  test('builds the address of an example: what the test holds for a parameter, and otherwise its example', () => {
    const document: Json = {
      components: { parameters: { Limit: { name: 'limit', in: 'query', example: 50 } } },
    }
    const list: Operation = {
      parameters: [
        { name: 'kind', in: 'path', example: 'prd' },
        { $ref: '#/components/parameters/Limit' },
        { name: 'q', in: 'query', schema: { examples: ['two words'] } },
        // A parameter that may repeat has a list for its example, and is sent once per value.
        { name: 'status', in: 'query', schema: { examples: [['draft', 'in-review']] } },
        // Without an example, a parameter adds nothing: the check of the reference names it first.
        { name: 'sort', in: 'query' },
      ],
    }
    expect(addressOf(list, '/v1/documents/{kind}', document)).toBe(
      '/v1/documents/prd?limit=50&q=two+words&status=draft&status=in-review',
    )
    expect(addressOf(list, '/v1/documents/{kind}', document, { kind: 'adr' })).toBe(
      '/v1/documents/adr?limit=50&q=two+words&status=draft&status=in-review',
    )
  })

  test('answers with the shape of each example when the example is what is sent', async () => {
    const { app, auth, collections, documents, assets } = createTestApp()
    // A client for the list; the example of the create creates "my-pipeline", so this one has another name.
    auth.add('docs-bot', ['docs:read'])
    const revoked = auth.add('ci', ['docs:read'])
    // A collection for the list, of the kind the example asks for. The example of the create takes the slug "checkout".
    collections.add(aCollection({ slug: 'ledger', address: 'applications/ledger', name: 'Ledger' }))
    // A document for the reads and the writes, under the identifier the test holds. The example of the create takes the path of the examples.
    const heldLinks = [...EXAMPLES.documentLinks.links]
    const held = {
      ...aDocument(
        // A copy of the document of the examples, under another path so that the create of the examples can take its own.
        {
          ...EXAMPLES.document,
          id: revoked.view.id,
          path: 'applications/checkout/prd/another.md',
          // The header carries the id too, as the service stamped it: a write that sends the header back compares the two.
          header: { ...EXAMPLES.document.header, id: revoked.view.id },
        } as unknown as Partial<DocumentView>,
        new TextEncoder().encode(EXAMPLES.documentContent),
      ),
      links: heldLinks,
    }
    const seedAsset = () => {
      assets.clear()
      assets.add(
        anAsset(
          held.view.id,
          { ...EXAMPLES.asset, document_id: held.view.id },
          new TextEncoder().encode(EXAMPLES.assetContent),
        ),
      )
    }
    documents.add(held)
    seedAsset()
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<string, Record<string, Operation>>
    let checked = 0
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        // The document and its asset are put back before each operation, since some rename or delete them.
        documents.add({
          ...aDocument(
            held.view as unknown as Partial<DocumentView>,
            new TextEncoder().encode(EXAMPLES.documentContent),
          ),
          links: heldLinks,
        })
        seedAsset()
        const success = Object.entries(operation.responses ?? {}).find(([status]) =>
          status.startsWith('2'),
        )
        if (success === undefined) throw new Error(`No success described for ${method} ${path}`)
        const [status, response] = success
        const name = `${method.toUpperCase()} ${path}`
        const firstRequestMedia = Object.entries(operation.requestBody?.content ?? {})[0]
        const body =
          firstRequestMedia === undefined ? undefined : exampleOf(firstRequestMedia[1], whole)
        // Every parameter takes its example, but an invented identifier would find no row to act on: the clients take a client the test holds, and the jobs/assets take the ids the stand-ins hold.
        const known =
          path === '/v1/jobs/{id}'
            ? { id: EXAMPLES.job.id }
            : path === '/v1/jobs/{id}/retry'
              ? { id: EXAMPLES.deadJob.id }
              : path === '/v1/assets/{id}/restore'
                ? { id: EXAMPLES.asset.id }
                : { id: revoked.view.id }
        const address = addressOf(operation, path, whole, known)
        let requestBody: string | FormData | undefined
        const headers: Record<string, string> = {
          Authorization: basicCredentials('alice', HUMANS.alice),
        }
        if (firstRequestMedia?.[0] === 'multipart/form-data' && body !== undefined) {
          const form = new FormData()
          const multipart = body as { files?: { name: string; content: string }[] }
          for (const file of multipart.files ?? []) {
            form.append('files', new File([file.content], file.name))
          }
          requestBody = form
        } else if (body !== undefined) {
          headers['Content-Type'] = 'application/json'
          requestBody = JSON.stringify(body)
        }
        const answer = await app.request(address, {
          method: method.toUpperCase(),
          headers,
          body: requestBody,
        })
        expect(answer.status, name).toBe(Number(status))
        const example = Object.values(response.content ?? {})
          .map((media) => exampleOf(media, whole))
          .find((found) => found !== undefined)
        const text = await answer.text()
        if (example === undefined) {
          expect(text, name).toBe('')
          continue
        }
        expect(text, name).not.toBe('')
        // An answer that is text, such as the content of a document or an SVG asset, must be its example exactly: the stored bytes come back unchanged.
        if (typeof example === 'string') {
          if ((answer.headers.get('content-type') ?? '').startsWith('text/html')) {
            // The page of the reference is drawn by Scalar: the example is how the page starts.
            expect(text.startsWith(example), name).toBe(true)
          } else {
            expect(text, name).toBe(example)
          }
          checked += 1
          continue
        }
        expect(fits(example, JSON.parse(text) as Json), name).toEqual([])
        checked += 1
      }
    }
    // Every operation with an example of its answer: a 204 is its own example and adds none.
    expect(checked).toBe(38)
  })

  test('answers the multipart example of replacing an asset with the shape of the answer', async () => {
    const { app, auth, assets } = createTestApp()
    const docId = auth.add('asset-doc', ['docs:read']).view.id
    assets.add(
      anAsset(
        docId,
        { ...EXAMPLES.asset, document_id: docId },
        new TextEncoder().encode(EXAMPLES.assetContent),
      ),
    )
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<
      string,
      Record<string, { requestBody: { content: Record<string, { example?: unknown }> } }>
    >
    const shown =
      paths['/v1/documents/{id}/assets/{name}']?.patch?.requestBody?.content['multipart/form-data']
        ?.example
    expect(shown).toEqual(EXAMPLES.replaceAsset.multipart)
    const { file } = shown as { file: { name: string; content: string } }
    const form = new FormData()
    form.set('file', new File([file.content], file.name, { type: 'image/svg+xml' }))
    const response = await app.request(`/v1/documents/${docId}/assets/${EXAMPLES.asset.name}`, {
      method: 'PATCH',
      headers: { Authorization: basicCredentials('alice', HUMANS.alice) },
      body: form,
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { asset: Json & Record<string, Json> }
    expect(fits(EXAMPLES.replaceAsset.after as unknown as Json, body.asset)).toEqual([])
    expect(body.asset.current_version).toBe(2)
    expect(body.asset.content_type).toBe('image/svg+xml')
  })

  test('answers the multipart example with the shape of the answer when it is sent as multipart', async () => {
    const { app } = createTestApp()
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<
      string,
      Record<string, { requestBody: { content: Record<string, { example?: unknown }> } }>
    >
    const shown = paths['/v1/documents']?.post?.requestBody?.content['multipart/form-data']?.example
    expect(shown).toEqual(EXAMPLES.createDocument.multipart)
    const parts = shown as { path: string; header: string; file: string }
    const form = new FormData()
    form.set('path', parts.path)
    form.set('header', parts.header)
    form.set('file', new File([parts.file], 'reconciliation-report.csv', { type: 'text/csv' }))
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: { Authorization: basicCredentials('alice', HUMANS.alice) },
      body: form,
    })
    expect(response.status).toBe(201)
    const { document: created, warnings } = (await response.json()) as {
      document: Json & Record<string, Json>
      warnings: Json[]
    }
    // The same shape of answer as the JSON form gives, for everything but the header, which is the one the part named.
    const { header: _exampleHeader, ...documentExample } = EXAMPLES.document
    expect(fits(documentExample as unknown as Json, created)).toEqual([])
    expect(warnings).toEqual([])
    expect(created.header).toMatchObject({
      title: 'Reconciliation report of 2026-11-28',
      type: 'runbook',
      collection: 'applications/checkout',
      owners: ['payments-platform'],
      revision: 1,
      runbook: { applications: ['applications/checkout'] },
    })
    expect(created.media_type).toBe('text/csv')
    expect(created.size_bytes).toBe(new TextEncoder().encode(parts.file).byteLength)
  })

  test('answers the multipart example of a replacement with the shape of the answer when it is sent as multipart', async () => {
    const { app } = createTestApp()
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<
      string,
      Record<string, { requestBody: { content: Record<string, { example?: unknown }> } }>
    >
    const shown =
      paths['/v1/documents/{id}/content']?.put?.requestBody?.content['multipart/form-data']?.example
    expect(shown).toEqual(EXAMPLES.replaceContent.multipart)
    // The document the example replaces the file of: the one the multipart example of the creation makes.
    const create = new FormData()
    create.set('path', EXAMPLES.createDocument.multipart.path)
    create.set('header', EXAMPLES.createDocument.multipart.header)
    create.set(
      'file',
      new File([EXAMPLES.createDocument.multipart.file], 'reconciliation-report.csv', {
        type: 'text/csv',
      }),
    )
    const created = await app.request('/v1/documents', {
      method: 'POST',
      headers: { Authorization: basicCredentials('alice', HUMANS.alice) },
      body: create,
    })
    expect(created.status).toBe(201)
    const { document: report } = (await created.json()) as { document: { id: string } }
    const parts = shown as { header: string; file: string; change_note: string }
    const form = new FormData()
    form.set('header', parts.header)
    form.set('change_note', parts.change_note)
    form.set('file', new File([parts.file], 'reconciliation-report.csv', { type: 'text/csv' }))
    const response = await app.request(`/v1/documents/${report.id}/content`, {
      method: 'PUT',
      headers: { Authorization: basicCredentials('alice', HUMANS.alice) },
      body: form,
    })
    expect(response.status).toBe(200)
    const { document: replaced, warnings } = (await response.json()) as {
      document: Json & Record<string, Json>
      warnings: Json[]
    }
    // The same shape of answer as the JSON form gives, for everything but the header and the path, which are the ones the examples name.
    const {
      header: _exampleHeader,
      path: _examplePath,
      ...documentExample
    } = EXAMPLES.replaceContent.after
    expect(fits(documentExample as unknown as Json, replaced)).toEqual([])
    expect(warnings).toEqual([])
    expect(replaced).toMatchObject({
      path: EXAMPLES.createDocument.multipart.path,
      media_type: 'text/csv',
      revision: 2,
      header: { title: 'Reconciliation report of 2026-11-29', revision: 2 },
    })
    expect(replaced.size_bytes).toBe(new TextEncoder().encode(parts.file).byteLength)
  })

  test('gives the example of whoami itself to a request made as the client it describes', async () => {
    const { app, auth } = createTestApp()
    const mine = auth.add(EXAMPLES.client.name, [...EXAMPLES.client.scopes])
    const whole = await document()
    const paths = (whole as { paths: unknown }).paths as Record<string, Record<string, Operation>>
    const shown = paths['/v1/whoami']?.get?.responses?.['200']?.content?.['application/json']
    expect(shown).toBeDefined()
    const response = await app.request('/v1/whoami', {
      headers: { Authorization: `Bearer ${mine.token}` },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(exampleOf(shown ?? {}, whole))
  })

  test('the example of the cursor of the search is one the service makes for the query of the example', async () => {
    // The example is written out, since the digest of the query is computed asynchronously and the reference is built as the module loads. It must be a cursor for `q=ledger` in the keyword mode, or the page it asks for is refused.
    const { EXAMPLES } = await import('../../src/routes/openapi')
    const { searchBindingOf, searchCursorAfter } = await import('../../src/domain/search')
    const made = searchCursorAfter(
      await searchBindingOf('keyword', String(EXAMPLES.search.request.q)),
      {
        score: 10,
        updatedAt: '2026-11-29T20:00:00.000Z',
        id: 'ffffffff-7e41-9a6b-8f2d-ffffffffffff',
      },
    )
    expect(String(EXAMPLES.search.request.cursor)).toBe(made)
  })

  test('stops the service on an example that does not match its schema', () => {
    expect(() => jsonContent(z.object({ name: z.string() }), { name: 5 })).toThrow(
      'An example in the reference does not match its schema',
    )
    expect(() => requestExample(z.object({ name: z.string() }), {})).toThrow(
      'An example in the reference does not match its schema',
    )
    expect(() => jsonContent(z.object({ name: z.string() }), { name: 'a' })).not.toThrow()
    expect(() =>
      problemContent({
        example: { type: 't', title: 'T', status: 500, request_id: 'r' },
        examples: {
          one: { summary: 'One', value: { type: 't', title: 'T', status: 500, request_id: 'r' } },
        },
      }),
    ).toThrow('OpenAPI problemContent cannot set both example and examples')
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
    // An example that is null itself compares with nothing, so it is named at the root.
    expect(fits(null, { a: 1 })).toEqual(['$: the example is null, which compares with any answer'])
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
    // The same for a parameter, whose example stands on it or on its schema, and a named set of examples.
    expect(exampleOf({ examples: { first: { value: 7 } } }, null)).toBe(7)
    expect(exampleOf({ example: null, examples: [] }, null)).toBeUndefined()
    expect(
      exampleOf({ schema: { $ref: '#/components/schemas/Request' }, example: null }, document),
    ).toEqual({ name: 'a' })
  })
})
