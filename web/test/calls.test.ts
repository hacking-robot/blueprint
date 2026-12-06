import { describe, expect, test } from 'bun:test'
import { createApiClient } from '../src/api/client'
import {
  ApiProblemError,
  ApiProtocolError,
  ApiRedirectedError,
  ApiUnreachableError,
} from '../src/api/problems'
import { type Answer, fakeFetch, opaqueredirect, problem } from './helpers/fake-fetch'
import {
  aCollection,
  aDocument,
  aJob,
  aList,
  aListedDocument,
  aVersion,
  folders,
  IDs,
  theLinks,
} from './helpers/fixtures'

const ORIGIN = 'https://api.example'
const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='

/** A client over a `fetch` that answers as given. */
function over(answer: Answer) {
  const wire = fakeFetch(answer)
  return {
    wire,
    client: createApiClient({ apiOrigin: ORIGIN, authorization: () => ALICE, fetch: wire.fetch }),
  }
}

/** The addresses asked, each without the origin. */
const paths = (wire: { asked: { url: string }[] }) =>
  wire.asked.map((asked) => asked.url.slice(ORIGIN.length))

describe('the calls of the screens', () => {
  test('asks the listing with a filter sent once for each of its values, and gives the page', async () => {
    const page = aList([aListedDocument()], { count: 24, next: 'cursor-1' })
    const { wire, client } = over(() => Response.json(page))
    expect(
      await client.listDocuments({
        collection: 'applications/checkout',
        status: ['draft', 'in-review', 'approved'],
        sort: 'updated:desc',
        limit: 50,
        count: 'true',
      }),
    ).toEqual(page)
    expect(wire.asked).toHaveLength(1)
    expect(wire.asked[0]?.url).toBe(
      `${ORIGIN}/v1/documents?collection=applications%2Fcheckout&status=draft&status=in-review&status=approved&sort=updated%3Adesc&limit=50&count=true`,
    )
    expect(wire.asked[0]?.headers.authorization).toBe(ALICE)
    expect(wire.asked[0]?.redirect).toBe('manual')
  })

  test('leaves out a filter that is empty, and the page after the last', async () => {
    const { wire, client } = over(() => Response.json(aList([])))
    await client.listDocuments({
      collection: 'applications/checkout',
      status: [],
      cursor: undefined,
    })
    expect(wire.asked[0]?.url).toBe(`${ORIGIN}/v1/documents?collection=applications%2Fcheckout`)
  })

  test('asks for the folders of a collection, with the filters of the listing', async () => {
    const list = folders('applications/checkout', [
      ['applications/checkout/adr', 1],
      ['applications/checkout/runbooks', 3],
    ])
    const { wire, client } = over(() => Response.json(list))
    expect(
      await client.listFolders({
        collection: 'applications/checkout',
        status: ['draft', 'approved'],
      }),
    ).toEqual(list)
    expect(wire.asked[0]?.url).toBe(
      `${ORIGIN}/v1/documents/folders?collection=applications%2Fcheckout&status=draft&status=approved`,
    )
  })

  test('asks for the collections, by the segment of their kind, and gives the list alone', async () => {
    const collections = [aCollection(), aCollection({ slug: 'ledger', name: 'Ledger' })]
    const { wire, client } = over(() => Response.json({ collections }))
    expect(await client.collections({ kind: 'applications' })).toEqual(collections)
    expect(wire.asked[0]?.url).toBe(`${ORIGIN}/v1/collections?kind=applications`)
    await client.collections()
    expect(wire.asked[1]?.url).toBe(`${ORIGIN}/v1/collections`)
  })

  test('asks for one collection, one document, one version and its content, by their addresses', async () => {
    const collection = aCollection()
    const document = aDocument()
    const version = aVersion(2)
    const answers = [
      Response.json({ collection }),
      Response.json({ document }),
      new Response('# two', { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } }),
      Response.json({ version }),
      new Response('# of two', { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } }),
    ]
    let next = 0
    const { wire, client } = over(() => answers[next++] as Response)
    expect(await client.collection('applications', 'checkout')).toEqual(collection)
    expect(await client.document(IDs.prd)).toEqual(document)
    expect(await client.content(IDs.prd, { links: 'resolved' })).toBe('# two')
    expect(await client.version(IDs.prd, 2)).toEqual(version)
    expect(await client.versionContent(IDs.prd, 2)).toBe('# of two')
    expect(paths(wire)).toEqual([
      '/v1/collections/applications/checkout',
      `/v1/documents/${IDs.prd}`,
      `/v1/documents/${IDs.prd}/content?links=resolved`,
      `/v1/documents/${IDs.prd}/versions/2`,
      `/v1/documents/${IDs.prd}/versions/2/content`,
    ])
  })

  test('asks for the content as it is stored when the links are not asked for', async () => {
    const { wire, client } = over(() => new Response('# two'))
    expect(await client.content(IDs.prd)).toBe('# two')
    expect(paths(wire)).toEqual([`/v1/documents/${IDs.prd}/content`])
  })

  test('asks for the links, the assets, a document by a reference and the dead jobs of one', async () => {
    const links = theLinks()
    const job = aJob()
    const answers = [
      Response.json(links),
      Response.json({ document_id: IDs.prd, assets: [{ id: IDs.flow, name: 'flow.svg' }] }),
      Response.json({ document: aDocument(), resolved_by: 'path' }),
      Response.json({ jobs: [job], next_cursor: null }),
    ]
    let next = 0
    const { wire, client } = over(() => answers[next++] as Response)
    expect(await client.links(IDs.prd)).toEqual(links)
    expect((await client.assets(IDs.prd)).assets).toHaveLength(1)
    expect(await client.resolve('/applications/checkout/prd/checkout-v2.md')).toMatchObject({
      resolved_by: 'path',
    })
    expect(await client.jobs({ document_id: IDs.prd, status: 'dead', limit: 1 })).toEqual({
      jobs: [job],
      next_cursor: null,
    })
    expect(paths(wire)).toEqual([
      `/v1/documents/${IDs.prd}/links`,
      `/v1/documents/${IDs.prd}/assets`,
      `/v1/resolve?reference=%2Fapplications%2Fcheckout%2Fprd%2Fcheckout-v2.md`,
      `/v1/jobs?status=dead&document_id=${IDs.prd}&limit=1`,
    ])
  })

  test('throws what the API said of a refusal, with its request id, for any call', async () => {
    const { client } = over(() =>
      problem(404, { detail: 'There is no document with this id.', requestId: 'req-9' }),
    )
    const error = (await client
      .document(IDs.prd)
      .catch((caught: unknown) => caught)) as ApiProblemError
    expect(error).toBeInstanceOf(ApiProblemError)
    expect(error.status).toBe(404)
    expect(error.message).toBe('There is no document with this id.')
    expect(error.requestId).toBe('req-9')
  })

  test('says what an answer lacks that its document says it holds', async () => {
    const answers = [
      Response.json({ documents: {}, next_cursor: null, count: null }),
      Response.json({ path: 'applications/checkout' }),
      Response.json({ collections: {} }),
      Response.json({}),
      Response.json({ document: { id: IDs.prd } }),
      Response.json({ version: { revision: 'two' } }),
      Response.json({ document_id: IDs.prd, current_revision: 4, index_status: 'done', links: [] }),
      Response.json({ document_id: IDs.prd, assets: 'none' }),
      Response.json({ document: aDocument(), resolved_by: 7 }),
      Response.json({ jobs: {} }),
    ]
    let next = 0
    const { client } = over(() => answers[next++] as Response)
    const said: string[] = []
    for (const call of [
      () => client.listDocuments({}),
      () => client.listFolders({}),
      () => client.collections(),
      () => client.collection('applications', 'checkout'),
      () => client.document(IDs.prd),
      () => client.version(IDs.prd, 2),
      () => client.links(IDs.prd),
      () => client.assets(IDs.prd),
      () => client.resolve('x'),
      () => client.jobs(),
    ]) {
      const error = (await call().catch((caught: unknown) => caught)) as ApiProtocolError
      expect(error).toBeInstanceOf(ApiProtocolError)
      said.push(error.message)
    }
    const saidOf = (what: string) =>
      `The API answered 200, and not what its document says: the answer ${what}`
    expect(said).toEqual([
      saidOf('has `documents`, which is not a list'),
      saidOf('has `folders`, which is not a list'),
      saidOf('has `collections`, which is not a list'),
      saidOf('has `collection`, which is not an object'),
      saidOf('has `document`, which has `path`, which is not text'),
      saidOf('has `version`, which has `revision`, which is not a number'),
      saidOf('has `index_status`, which is not one of pending, indexing, indexed, failed'),
      saidOf('has `assets`, which is not a list'),
      saidOf('has `resolved_by`, which is not text'),
      saidOf('has `jobs`, which is not a list'),
    ])
  })

  test('gives the file of a document as it came: text, empty, or what looks like JSON', async () => {
    // A Markdown file is not a document in JSON: read as one, every document was a fault of the protocol.
    const answers = [
      new Response('# two\n', { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } }),
      new Response('', { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } }),
      new Response('{"looks": "like JSON"}', { headers: { 'Content-Type': 'text/markdown' } }),
    ]
    let next = 0
    const { client } = over(() => answers[next++] as Response)
    expect(await client.content(IDs.prd)).toBe('# two\n')
    expect(await client.content(IDs.prd)).toBe('')
    expect(await client.versionContent(IDs.prd, 2)).toBe('{"looks": "like JSON"}')
  })

  test('names the API when a call does not answer', async () => {
    const { client } = over(() => {
      throw new TypeError('connection refused')
    })
    const error = (await client
      .listDocuments({})
      .catch((caught: unknown) => caught)) as ApiUnreachableError
    expect(error).toBeInstanceOf(ApiUnreachableError)
    expect(error.apiOrigin).toBe(ORIGIN)
  })
})

describe('a file of the API', () => {
  const FLOW = `/v1/documents/${IDs.prd}/assets/checkout-flow.svg`

  test('asks for it at the origin of the API, with the credentials, following no redirection', async () => {
    const { wire, client } = over(
      () => new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } }),
    )
    const answer = await client.file(FLOW)
    expect(await answer.text()).toBe('<svg/>')
    expect(wire.asked).toHaveLength(1)
    expect(wire.asked[0]?.url).toBe(`${ORIGIN}${FLOW}`)
    expect(wire.asked[0]?.headers.authorization).toBe(ALICE)
    expect(wire.asked[0]?.redirect).toBe('manual')
  })

  test('takes a path of the API alone, wherever the link that named it pointed', async () => {
    // The service rewrites links to its public address, which need not be the one the portal calls.
    const { wire, client } = over(() => new Response('x'))
    await client.file(`https://blueprint.example${FLOW}?download=1`)
    await client.file('https://another.example/v1/documents/x/assets/y')
    expect(wire.asked.map((asked) => asked.url)).toEqual([
      `${ORIGIN}${FLOW}?download=1`,
      `${ORIGIN}/v1/documents/x/assets/y`,
    ])
    wire.asked.length = 0
    // A path of the portal is not a path of the API, and is refused before anything is asked.
    for (const path of ['/signin', '/docs', '/config.json']) {
      await expect(client.file(path)).rejects.toThrow(RangeError)
    }
    expect(wire.asked).toHaveLength(0)
  })

  test('throws what the API said of a refusal, be its body a problem document or not', async () => {
    const refused = over(() => problem(404, { requestId: 'req-file' }))
    const error = (await refused.client
      .file(FLOW)
      .catch((caught: unknown) => caught)) as ApiProblemError
    expect(error).toBeInstanceOf(ApiProblemError)
    expect(error.status).toBe(404)
    expect(error.requestId).toBe('req-file')
    const plain = over(
      () => new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }),
    )
    const other = (await plain.client
      .file(FLOW)
      .catch((caught: unknown) => caught)) as ApiProblemError
    expect(other).toBeInstanceOf(ApiProblemError)
    expect(other.status).toBe(502)
    expect(other.message).toBe('Bad Gateway')
  })

  test('names an API that sent the call elsewhere, and one that does not answer', async () => {
    const redirected = over(() => opaqueredirect())
    expect(redirected.client.file(FLOW)).rejects.toBeInstanceOf(ApiRedirectedError)
    const down = over(() => {
      throw new TypeError('connection refused')
    })
    expect(down.client.file(FLOW)).rejects.toBeInstanceOf(ApiUnreachableError)
  })

  test('does not take a caller that went away for an API that did not answer', async () => {
    const { client } = over((_request, init) => {
      init?.signal?.throwIfAborted()
      return new Response('x')
    })
    const controller = new AbortController()
    controller.abort()
    const error = (await client
      .file(FLOW, { signal: controller.signal })
      .catch((caught: unknown) => caught)) as Error
    expect(error).not.toBeInstanceOf(ApiUnreachableError)
    expect(error.name).toBe('AbortError')
  })
})
