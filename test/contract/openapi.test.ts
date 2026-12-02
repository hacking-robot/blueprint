import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import type { DocumentView } from '../../src/domain/documents'
import { EXAMPLES, jsonContent, requestExample } from '../../src/routes/openapi'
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

  test('names an example that is empty or null, which is none', () => {
    const described = {
      summary: 'A summary',
      description: 'A description.',
      responses: { '204': { description: 'No body.' } },
    }
    const answer = (media: Json): Json => ({
      ...described,
      responses: { '200': { description: 'A body.', content: media } },
    })
    const request = (media: Json): Json => ({ ...described, requestBody: { content: media } })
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
      responses: { '204': { description: 'No body.' } },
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
          expect(text, name).toBe(example)
          checked += 1
          continue
        }
        expect(fits(example, JSON.parse(text) as Json), name).toEqual([])
        checked += 1
      }
    }
    // Every operation with an example of its answer: a 204 is its own example and adds none.
    expect(checked).toBe(37)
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
