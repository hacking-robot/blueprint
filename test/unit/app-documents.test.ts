import { describe, expect, test } from 'bun:test'
import type { DocumentView } from '../../src/domain/documents'
import { problemTypes } from '../../src/domain/problems'
import { processMarkdownHeader } from '../../src/markdown/header'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials, fakeToken } from '../helpers/auth'
import { aDocument, EXAMPLE_CONTENT, EXAMPLE_DOCUMENT } from '../helpers/document'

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
    errors?: { path: string; message: string; line?: number; column?: number }[]
  }
}

const problemType = (name: string) => `https://blueprint.example/problems/${name}`
const errorsOf = async (response: Response) =>
  ((await problemOf(response)).errors ?? []).map((issue) => [issue.path, issue.message] as const)

const encode = (text: string) => new TextEncoder().encode(text)

/** A Markdown file with the shortest header that passes. */
const FILE = [
  '---',
  'title: "Deploy checkout"',
  'type: runbook',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'runbook: {}',
  '---',
  '',
  '# Deploy checkout',
  '',
  'Run the pipeline, then read the report.',
].join('\n')
const PATH = 'applications/checkout/runbooks/deploy.md'

/** The header of a document whose file holds none. */
const HEADER = {
  title: 'Reconciliation report',
  type: 'runbook',
  collection: 'applications/checkout',
  owners: ['payments-platform'],
  runbook: {},
}

type Part = [name: string, value: string | File]

/** A multipart request, as a browser or `curl -F` sends it. */
function multipart(app: TestApp, parts: Part[], headers: Record<string, string>) {
  const form = new FormData()
  for (const [name, value] of parts) {
    form.append(name, value)
  }
  return app.request('/v1/documents', { method: 'POST', headers, body: form })
}

/** A multipart body written by hand, to send what a well-formed client would not. Its lines end with CRLF, as the format requires. */
function rawMultipart(
  app: TestApp,
  body: string,
  lineEnding: '\r\n' | '\n',
  headers: Record<string, string>,
) {
  return app.request('/v1/documents', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=BOUNDARY', ...headers },
    body: body.replaceAll('\n', lineEnding),
  })
}

const csv = (name = 'report.csv') =>
  new File([encode('day,amount\n2026-11-28,12\n')], name, { type: 'text/csv' })

describe('the routes of documents: who may call them', () => {
  const ID = '00000000-0000-7000-8000-0000000000d1'
  const routes: [method: string, path: string, body?: unknown][] = [
    ['POST', '/v1/documents', { path: PATH, content: FILE }],
    ['GET', `/v1/documents/${ID}`],
    ['GET', `/v1/documents/${ID}/content`],
    ['GET', '/v1/resolve?reference=/applications/checkout/prd/checkout-v2.md'],
    ['PUT', `/v1/documents/${ID}/content`, { content: FILE }],
    ['PATCH', `/v1/documents/${ID}`, { header: { status: 'in-review' } }],
    ['PATCH', `/v1/documents/${ID}`, { path: 'applications/checkout/prd/other.md' }],
    ['DELETE', `/v1/documents/${ID}`],
    ['POST', `/v1/documents/${ID}/restore`],
    ['POST', `/v1/documents/${ID}/revert`, { revision: 1 }],
    ['GET', `/v1/documents/${ID}/versions`],
    ['GET', `/v1/documents/${ID}/versions/1`],
    ['GET', `/v1/documents/${ID}/versions/1/content`],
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

  test('a person may create and read documents, because a person needs no scope', async () => {
    const { app } = createTestApp()
    const created = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: JSON.stringify({ path: PATH, content: FILE }),
    })
    expect(created.status).toBe(201)
    const id = ((await created.json()) as { document: { id: string } }).document.id
    expect((await app.request(`/v1/documents/${id}`, { headers: asAlice() })).status).toBe(200)
    expect((await app.request(`/v1/documents/${id}/content`, { headers: asAlice() })).status).toBe(
      200,
    )
    expect(
      (await app.request(`/v1/resolve?reference=${PATH}`, { headers: asAlice() })).status,
    ).toBe(200)
  })

  test('reading needs the docs:read scope, and creating needs docs:write', async () => {
    const { app, auth, documents } = createTestApp()
    auth.add('writer', ['docs:write'])
    auth.add('reader', ['docs:read'])
    auth.add('archivist', ['collections:admin'])
    documents.add(aDocument())
    const writer = bearer(fakeToken('writer'))
    const reader = bearer(fakeToken('reader'))
    const archivist = bearer(fakeToken('archivist'))
    const id = '00000000-0000-7000-8000-0000000000d1'

    const create = (headers: Record<string, string>) =>
      app.request('/v1/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ path: PATH, content: FILE }),
      })
    expect((await create(writer)).status).toBe(201)
    for (const headers of [reader, archivist]) {
      const refused = await create(headers)
      expect(refused.status).toBe(403)
      expect((await problemOf(refused)).detail).toContain('"docs:write"')
    }
    // The route is refused before anything is read: a body that is not JSON gets no 415, and the service is not asked.
    expect(documents.calls.create).toHaveLength(1)

    for (const path of [
      `/v1/documents/${id}`,
      `/v1/documents/${id}/content`,
      '/v1/resolve?reference=applications/checkout/prd/checkout-v2.md',
      `/v1/documents/${id}/versions`,
      `/v1/documents/${id}/versions/1`,
      `/v1/documents/${id}/versions/1/content`,
    ]) {
      expect((await app.request(path, { headers: reader })).status, path).toBe(200)
      const refused = await app.request(path, { headers: writer })
      expect(refused.status, path).toBe(403)
      expect((await problemOf(refused)).detail, path).toContain('"docs:read"')
    }

    // The writes on a document that exists need docs:write, and are refused before anything is read.
    const writes: [method: string, path: string, body: unknown][] = [
      ['PUT', `/v1/documents/${id}/content`, { content: FILE }],
      ['PATCH', `/v1/documents/${id}`, { header: { status: 'in-review' } }],
      ['POST', `/v1/documents/${id}/revert`, { revision: 1 }],
    ]
    for (const [method, path, body] of writes) {
      const sent = (headers: Record<string, string>) =>
        app.request(path, {
          method,
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
        })
      // The reader wrote one document above, so its document has one version: the revert names it.
      expect((await sent(asAlice())).status, path).toBe(200)
      const refused = await sent(reader)
      expect(refused.status, path).toBe(403)
      expect((await problemOf(refused)).detail, path).toContain('"docs:write"')
    }
    // A move is a write on a document, and refuses a client that may only read.
    const moved = await sendJson(app, 'PATCH', `/v1/documents/${id}`, {
      path: 'applications/checkout/prd/another.md',
    })
    expect(moved.status).toBe(200)
    expect(documents.calls.patch.at(-1)?.changes).toEqual({
      path: 'applications/checkout/prd/another.md',
    })

    // Deleting a document and bringing it back need docs:delete, alone: a client that may write documents and not read them cannot delete one.
    auth.add('eraser', ['docs:delete'])
    const eraser = bearer(fakeToken('eraser'))
    const gone = await app.request(`/v1/documents/${id}`, { method: 'DELETE', headers: eraser })
    expect(gone.status).toBe(204)
    for (const headers of [writer, reader]) {
      const refused = await app.request(`/v1/documents/${id}`, {
        method: 'DELETE',
        headers,
      })
      expect(refused.status).toBe(403)
      expect((await problemOf(refused)).detail).toContain('"docs:delete"')
      const refusedRestore = await app.request(`/v1/documents/${id}/restore`, {
        method: 'POST',
        headers,
      })
      expect(refusedRestore.status).toBe(403)
      expect((await problemOf(refusedRestore)).detail).toContain('"docs:delete"')
    }
    expect(documents.calls.delete).toHaveLength(1)
    expect(documents.calls.restore).toHaveLength(0)
    const back = await app.request(`/v1/documents/${id}/restore`, {
      method: 'POST',
      headers: eraser,
    })
    expect(back.status).toBe(200)
    expect(documents.calls.restore).toHaveLength(1)
  })

  test('refuses a body nobody may send before reading it', async () => {
    const { app } = createTestApp()
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(20 * 1024 * 1024),
    })
    expect(response.status).toBe(401)
  })
})

describe('creating a document as JSON', () => {
  const post = (app: TestApp, body: unknown, headers: Record<string, string> = asAlice()) =>
    app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  test('answers 201 with the document, where it is, and the revision the answer describes', async () => {
    const { app, documents } = createTestApp()
    const response = await post(app, { path: PATH, content: FILE })
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      document: { id: string; path: string; revision: number; header: Record<string, unknown> }
      warnings: unknown[]
    }
    expect(body.document).toMatchObject({
      path: PATH,
      collection: 'applications/checkout',
      media_type: 'text/markdown',
      revision: 1,
      index_status: 'pending',
      indexed_revision: null,
      aliases: [],
      sha256: expect.stringMatching(/^[\da-f]{64}$/),
      header: {
        title: 'Deploy checkout',
        type: 'runbook',
        // The default of the status, the acting account as the author, and the service fields.
        status: 'draft',
        authors: ['alice'],
        id: body.document.id,
        revision: 1,
      },
    })
    expect(body.warnings).toEqual([])
    expect(response.headers.get('Location')).toBe(`/v1/documents/${body.document.id}`)
    expect(response.headers.get('ETag')).toBe(`"${body.document.id}-r1"`)
    // The service is given the file as bytes, the path, and who wrote.
    expect(documents.calls.create[0]).toMatchObject({
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
    expect(new TextDecoder().decode(documents.calls.create[0]?.input.content)).toBe(FILE)
    expect(documents.calls.create[0]?.input.header).toBeUndefined()
  })

  test('warns, without stopping, about a document the header refers to that does not exist', async () => {
    // A document that does not exist is a warning, where a collection that does not exist stops the write.
    const { app, documents } = createTestApp()
    documents.index.missingDocuments.add('applications/checkout/prd/ghost.md')
    const response = await post(app, {
      path: PATH,
      content: FILE.replace(
        'owners: [payments-platform]',
        'owners: [payments-platform]\nrelated: [/applications/checkout/prd/ghost.md]',
      ),
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      warnings: { path: string; message: string; line?: number; column?: number }[]
    }
    expect(body.warnings).toEqual([
      {
        path: 'related.0',
        message: 'names a document that does not exist: /applications/checkout/prd/ghost.md',
        line: 6,
        column: 11,
      },
    ])
  })

  test('an empty Markdown file has no header, and is refused as one', async () => {
    const { app, documents } = createTestApp()
    const response = await post(app, { path: PATH, content: '' })
    expect(response.status).toBe(422)
    expect((await problemOf(response)).errors).toEqual([
      {
        path: 'header',
        message:
          'is missing. A Markdown document starts with a line --- and closes its header with a line ---',
        line: 1,
        column: 1,
      },
    ])
    expect(documents.calls.create).toHaveLength(1)
  })

  test('is attributed to a service client, which becomes the author when the header names none', async () => {
    const { app, auth, documents } = createTestApp()
    auth.add('pipeline', ['docs:write'])
    const response = await post(app, { path: PATH, content: FILE }, bearer(fakeToken('pipeline')))
    expect(response.status).toBe(201)
    expect(
      ((await response.json()) as { document: { header: { authors: string[] } } }).document.header
        .authors,
    ).toEqual(['pipeline'])
    expect(documents.calls.create[0]?.by).toMatchObject({ kind: 'service', name: 'pipeline' })
  })

  test('refuses a path that breaks the rules, naming the path', async () => {
    const { app, documents } = createTestApp()
    for (const path of [
      'applications/checkout/deploy',
      'checkout/runbooks/deploy.md',
      'applications/checkout/x.html',
      '/applications/checkout/x.md',
    ]) {
      const response = await post(app, { path, content: FILE })
      expect(response.status, path).toBe(400)
      expect((await errorsOf(response))[0]?.[0], path).toBe('body.path')
    }
    expect(documents.calls.create).toHaveLength(0)
  })

  test('refuses a file sent with half of a surrogate pair in it, before anything could store it changed', async () => {
    // Found in the review of R1.4. JSON carries half of a pair, and the bytes made of it held another character in its place: the document was stored, changed, and answered with a 201.
    const { app, documents } = createTestApp()
    // In the body of the file.
    const body = await post(app, {
      path: PATH,
      content: FILE.replace('Run the pipeline', 'Run \ud800the pipeline'),
    })
    expect(body.status).toBe(400)
    expect(await errorsOf(body)).toEqual([
      [
        'body.content',
        'is not text the service can keep as it was sent: a character is half of a pair',
      ],
    ])
    // A whole pair is text like any other, and a null character is a byte like any other in a file.
    const fine = await post(app, {
      path: PATH,
      content: FILE.replace('Run the pipeline', 'Run \u0000💶 the pipeline'),
    })
    expect(fine.status).toBe(201)
    expect(new TextDecoder().decode(documents.calls.create[0]?.input.content)).toContain('\u0000💶')
    expect(documents.calls.create).toHaveLength(1)
  })

  test('refuses a body that does not match the schema, field by field', async () => {
    const { app, documents } = createTestApp()
    const cases: [unknown, string][] = [
      [{ content: FILE }, 'body.path'],
      [{ path: PATH }, 'body.content'],
      [{ path: PATH, content: 42 }, 'body.content'],
      [{ path: PATH, content: FILE, discription: 'A typo' }, 'body'],
    ]
    for (const [body, where] of cases) {
      const response = await post(app, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      if (where !== undefined) {
        expect(
          (await errorsOf(response)).some(([path]) => path === where),
          where,
        ).toBe(true)
      }
    }
    const unknownKey = await post(app, { path: PATH, content: FILE, discription: 'A typo' })
    expect((await errorsOf(unknownKey))[0]?.[1]).toContain('"discription"')
    expect(documents.calls.create).toHaveLength(0)
  })

  test('a Markdown document sends no header, another type needs one, and a file that is not text goes only as multipart', async () => {
    const { app, documents } = createTestApp()
    const withHeader = await post(app, { path: PATH, content: FILE, header: HEADER })
    expect(withHeader.status).toBe(400)
    const [withHeaderPath, withHeaderMessage] = (await errorsOf(withHeader))[0] ?? []
    expect([withHeaderPath, withHeaderMessage]).toEqual([
      'body.header',
      'was sent, but a Markdown document carries its header in its file, as frontmatter. Send none',
    ])
    const noHeader = await post(app, {
      path: 'applications/checkout/runbooks/report.csv',
      content: 'day,amount\n',
    })
    expect(noHeader.status).toBe(400)
    const [noHeaderPath, noHeaderMessage] = (await errorsOf(noHeader))[0] ?? []
    expect(noHeaderPath).toBe('body.header')
    expect(noHeaderMessage).toContain('a file of type .csv holds no header')
    const binary = await post(app, {
      path: 'applications/checkout/slides.pdf',
      content: 'not a PDF',
      header: HEADER,
    })
    expect(binary.status).toBe(400)
    const binaryErrors = await errorsOf(binary)
    expect(binaryErrors.map(([path]) => path)).toEqual(['body.path'])
    expect(binaryErrors[0]?.[1]).toContain('multipart/form-data')
    expect(documents.calls.create).toHaveLength(0)
  })

  test('creates a document whose file is text and holds no header, from its header sent as JSON', async () => {
    const { app, documents } = createTestApp()
    const response = await post(app, {
      path: 'applications/checkout/runbooks/report.csv',
      content: 'day,amount\n2026-11-28,12\n',
      header: HEADER,
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      document: { media_type: string; header: { title: string } }
    }
    expect(body.document.media_type).toBe('text/csv')
    expect(body.document.header.title).toBe('Reconciliation report')
    expect(documents.calls.create[0]?.input.header).toEqual(HEADER)
  })

  test('a header that the module refuses is a 422 with one issue per field, each with its place in the file', async () => {
    const { app, documents } = createTestApp()
    const response = await post(
      app,
      `{"path": ${JSON.stringify(PATH)}, "content": "---\\ntitle: \\"Deploy checkout\\"\\ntype: runbook\\ncollection: applications/checkout\\nowners: []\\nstatus: aproved\\nrunbook: {}\\n---\\n\\n# Deploy\\n"}`,
    )
    expect(response.status).toBe(422)
    const problem = await problemOf(response)
    expect(problem.type).toBe(problemType(problemTypes.validation))
    expect(problem.title).toBe('Header validation failed')
    // In the order of the file.
    expect(problem.errors).toEqual([
      { path: 'owners', message: 'needs at least one owner', line: 5, column: 1 },
      {
        path: 'status',
        message:
          'must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated',
        line: 6,
        column: 1,
      },
    ])
    // A header sent as JSON has no place in a file.
    const asJson = await post(app, {
      path: 'applications/checkout/runbooks/report.csv',
      content: 'a\n',
      header: { ...HEADER, status: 'nope' },
    })
    expect(asJson.status).toBe(422)
    expect((await problemOf(asJson)).errors).toEqual([
      {
        path: 'status',
        message:
          'must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated',
      },
    ])
    // A refused header reaches the service: it is the service that reads it.
    expect(documents.calls.create).toHaveLength(2)
  })

  test('a header naming a collection that does not exist is refused at the field, over HTTP', async () => {
    // The stand-in says the collection is missing.
    const { app, documents } = createTestApp()
    documents.index.missing.add('applications/checkout')
    const response = await post(app, { path: PATH, content: FILE })
    expect(response.status).toBe(422)
    expect((await problemOf(response)).errors).toEqual([
      {
        path: 'collection',
        message: 'names a collection that does not exist: applications/checkout',
        line: 4,
        column: 1,
      },
    ])
    expect(documents.calls.create).toHaveLength(1)
  })

  test('a document cannot be created in an archived collection: the answer is the one the header module gives', async () => {
    // What R1.3 left for this slice (architecture.md, section 9.1), here over HTTP with the stand-in; the integration test repeats it with the real stores.
    const { app, documents } = createTestApp()
    documents.index.archived.add('applications/checkout')
    const response = await post(app, { path: PATH, content: FILE })
    expect(response.status).toBe(422)
    expect((await problemOf(response)).errors).toEqual([
      {
        path: 'collection',
        message:
          'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
        line: 4,
        column: 1,
      },
    ])
  })

  test('only a person can make a document approved: a service client is refused at the status', async () => {
    const { app, auth } = createTestApp()
    auth.add('pipeline', ['docs:write'])
    const approved = FILE.replace('runbook: {}', 'runbook: {}\nstatus: approved')
    const refused = await post(
      app,
      { path: PATH, content: approved },
      bearer(fakeToken('pipeline')),
    )
    expect(refused.status).toBe(422)
    const problem = await problemOf(refused)
    expect(problem.errors?.[0]).toMatchObject({ path: 'status', line: 7, column: 1 })
    expect(problem.errors?.[0]?.message).toContain('Only a person can approve')

    // The same file by a person is created approved, with the approval recorded.
    const created = await post(app, {
      path: 'applications/checkout/runbooks/deploy-approved.md',
      content: approved,
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { document: { header: Record<string, unknown> } }
    expect(body.document.header).toMatchObject({ status: 'approved', approved_by: 'alice' })
    expect(typeof body.document.header.approved_at).toBe('string')
  })

  test('a path that a document has gets a 409', async () => {
    const { app } = createTestApp()
    expect((await post(app, { path: PATH, content: FILE })).status).toBe(201)
    const again = await post(app, {
      path: PATH,
      content: FILE.replace('Deploy checkout', 'Deploy checkout again'),
    })
    expect(again.status).toBe(409)
    const problem = await problemOf(again)
    expect(problem.type).toBe(problemType(problemTypes.conflict))
    expect(problem.detail).toContain(PATH)
    // The same file under another path is another document.
    expect(
      (await post(app, { path: 'applications/checkout/runbooks/deploy-2.md', content: FILE }))
        .status,
    ).toBe(201)
  })

  test('a body that is not JSON gets a 400, and a body in another media type a 415 that says what to send', async () => {
    const { app } = createTestApp()
    const broken = await post(app, '{"path": "a", ')
    expect(broken.status).toBe(400)
    expect((await errorsOf(broken))[0]?.[0]).toBe('body')
    const text = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: FILE,
    })
    expect(text.status).toBe(415)
    const problem = await problemOf(text)
    expect(problem.type).toBe(problemType(problemTypes.unsupportedMediaType))
    expect(problem.detail).toContain('multipart/form-data')
    const none = await app.request('/v1/documents', {
      method: 'POST',
      headers: asAlice(),
      body: JSON.stringify({ path: PATH, content: FILE }),
    })
    expect(none.status).toBe(415)
  })
})

describe('creating a document as multipart', () => {
  test('takes a file that holds no header, with its header as JSON text beside it', async () => {
    const { app, documents } = createTestApp()
    const response = await multipart(
      app,
      [
        ['path', 'applications/checkout/runbooks/report.csv'],
        ['header', JSON.stringify(HEADER)],
        ['file', csv()],
      ],
      asAlice(),
    )
    expect(response.status).toBe(201)
    const body = (await response.json()) as { document: { media_type: string; size_bytes: number } }
    expect(body.document).toMatchObject({
      media_type: 'text/csv',
      size_bytes: encode('day,amount\n2026-11-28,12\n').byteLength,
    })
    // The file reaches the service as the bytes the part holds.
    expect(new TextDecoder().decode(documents.calls.create[0]?.input.content)).toBe(
      'day,amount\n2026-11-28,12\n',
    )
    expect(documents.calls.create[0]?.input.header).toEqual(HEADER)
  })

  test('takes a Markdown file, which carries its own header', async () => {
    const { app } = createTestApp()
    const response = await multipart(
      app,
      [
        ['path', PATH],
        ['file', new File([encode(FILE)], 'deploy.md', { type: 'text/markdown' })],
      ],
      asAlice(),
    )
    expect(response.status).toBe(201)
    expect(
      ((await response.json()) as { document: { media_type: string } }).document.media_type,
    ).toBe('text/markdown')
  })

  test('takes a part without a filename, which arrives as text', async () => {
    const { app } = createTestApp()
    const response = await rawMultipart(
      app,
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="path"',
        '',
        'applications/checkout/runbooks/report.csv',
        '--BOUNDARY',
        'Content-Disposition: form-data; name="header"',
        '',
        JSON.stringify(HEADER),
        '--BOUNDARY',
        'Content-Disposition: form-data; name="file"',
        'Content-Type: text/csv',
        '',
        'day,amount',
        '2026-11-28,12',
        '--BOUNDARY--',
        '',
      ].join('\n'),
      '\r\n',
      asAlice(),
    )
    expect(response.status).toBe(201)
  })

  test('refuses what is missing, what is repeated, and a part it does not read, naming each', async () => {
    const { app, documents } = createTestApp()
    const cases: [Part[], string][] = [
      [
        [
          ['header', '{}'],
          ['file', csv()],
        ],
        'body.path',
      ],
      [
        [
          ['path', 'applications/checkout/r.csv'],
          ['header', '{}'],
        ],
        'body.file',
      ],
      [
        [
          ['path', 'applications/checkout/r.csv'],
          ['header', '{}'],
          ['file', csv()],
          ['file', csv('other.csv')],
        ],
        'body.file',
      ],
      [
        [
          ['path', 'applications/checkout/r.csv'],
          ['path', 'applications/checkout/r.csv'],
          ['header', '{}'],
          ['file', csv()],
        ],
        'body.path',
      ],
      [
        [
          ['path', 'applications/checkout/r.csv'],
          ['header', '{}'],
          ['file', csv()],
          ['comment', 'please'],
        ],
        'body.comment',
      ],
      [
        [
          ['path', csv('path.csv')],
          ['header', '{}'],
          ['file', csv()],
        ],
        'body.path',
      ],
      [
        [
          ['path', 'applications/checkout/r.csv'],
          ['header', csv('header.json')],
          ['file', csv()],
        ],
        'body.header',
      ],
    ]
    for (const [parts, where] of cases) {
      const response = await multipart(app, parts, asAlice())
      expect(response.status, JSON.stringify(parts.map(([name]) => name))).toBe(400)
      expect(
        (await errorsOf(response)).some(([path]) => path === where),
        where,
      ).toBe(true)
    }
    const notJson = await multipart(
      app,
      [
        ['path', 'applications/checkout/r.csv'],
        ['header', '{title: x}'],
        ['file', csv()],
      ],
      asAlice(),
    )
    expect(notJson.status).toBe(400)
    const [path, message] = (await errorsOf(notJson))[0] ?? []
    expect(path).toBe('body.header')
    expect(message).toContain('is not JSON')
    expect(documents.calls.create).toHaveLength(0)
  })

  test('applies the rules of the path and of where the header comes from, as the JSON form does', async () => {
    const { app } = createTestApp()
    // A Markdown file with a header beside it.
    const both = await multipart(
      app,
      [
        ['path', PATH],
        ['header', JSON.stringify(HEADER)],
        ['file', new File([encode(FILE)], 'deploy.md')],
      ],
      asAlice(),
    )
    expect(both.status).toBe(400)
    expect((await errorsOf(both))[0]?.[0]).toBe('body.header')
    // A file that is not Markdown without one.
    const none = await multipart(
      app,
      [
        ['path', 'applications/checkout/r.csv'],
        ['file', csv()],
      ],
      asAlice(),
    )
    expect(none.status).toBe(400)
    expect((await errorsOf(none))[0]?.[0]).toBe('body.header')
    // A path that breaks the rules.
    const path = await multipart(
      app,
      [
        ['path', 'applications/checkout/x.html'],
        ['header', '{}'],
        ['file', csv('x.html')],
      ],
      asAlice(),
    )
    expect(path.status).toBe(400)
    expect((await errorsOf(path))[0]?.[0]).toBe('body.path')
  })

  test('a body whose lines end with a line feed alone is read as no parts at all, and says so', async () => {
    // The parser of multipart wants a carriage return before each line feed. A client that sends LF alone is refused as one that sends nothing.
    const { app } = createTestApp()
    const response = await rawMultipart(
      app,
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="path"',
        '',
        PATH,
        '--BOUNDARY--',
        '',
      ].join('\n'),
      '\n',
      asAlice(),
    )
    expect(response.status).toBe(400)
    expect((await errorsOf(response))[0]?.[0]).toBe('body.path')
  })

  test('a body that is not multipart is a 400 about the body', async () => {
    const { app } = createTestApp()
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=Q', ...asAlice() },
      body: 'abc',
    })
    expect(response.status).toBe(400)
    const errors = await errorsOf(response)
    expect(errors[0]?.[0]).toBe('body')
    expect(errors[0]?.[1]).toContain('multipart/form-data')
    const noBoundary = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data', ...asAlice() },
      body: 'abc',
    })
    expect(noBoundary.status).toBe(400)
  })

  test('reads the media type whatever its case is, as the names of media types are case-insensitive', async () => {
    // Found in the review of R1.4. RFC 9110, section 8.3.1: `Multipart/Form-Data` is `multipart/form-data`. Both were answered with a 415.
    const { app, documents } = createTestApp()
    const response = await rawMultipart(
      app,
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="path"',
        '',
        'applications/checkout/runbooks/report.csv',
        '--BOUNDARY',
        'Content-Disposition: form-data; name="header"',
        '',
        JSON.stringify(HEADER),
        '--BOUNDARY',
        'Content-Disposition: form-data; name="file"',
        'Content-Type: text/csv',
        '',
        'day,amount',
        '--BOUNDARY--',
        '',
      ].join('\n'),
      '\r\n',
      { 'Content-Type': 'Multipart/Form-Data; boundary=BOUNDARY', ...asAlice() },
    )
    expect(response.status).toBe(201)
    const json = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'Application/JSON', ...asAlice() },
      body: JSON.stringify({ path: PATH, content: FILE }),
    })
    expect(json.status).toBe(201)
    // The routes of the clients and of the collections read one media type, without regard to its case too.
    const collection = await app.request('/v1/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'Application/JSON', ...asAlice() },
      body: '{}',
    })
    expect(collection.status).toBe(400)
    expect((await errorsOf(collection)).map(([path]) => path)).toContain('body.kind')
    // A media type that is not read is still refused, whatever its case.
    const text = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'Text/Plain', ...asAlice() },
      body: FILE,
    })
    expect(text.status).toBe(415)
    expect(documents.calls.create).toHaveLength(2)
  })
})

describe('the limit of a request body', () => {
  const streamOf = (bytes: number) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(bytes)))
        controller.close()
      },
    })

  test('refuses a body that declares more than the limit without reading it', async () => {
    // The limit follows from the limit of a document: six times it, and room for the envelope.
    const { app } = createTestApp({ documentBytes: 1000 })
    const limit = 6 * 1000 + 128 * 1024
    const response = await app.request('/v1/collections', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(limit + 1),
        ...asAlice(),
      },
      body: '{}',
    })
    expect(response.status).toBe(413)
    const problem = await problemOf(response)
    expect(problem.type).toBe(problemType(problemTypes.payloadTooLarge))
    expect(problem.detail).toContain(String(limit))
    const within = await app.request('/v1/collections', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(limit),
        ...asAlice(),
      },
      body: '{}',
    })
    expect(within.status).toBe(400)
  })

  test('refuses a body that does not declare its length once it passes the limit, with problem details', async () => {
    const { app } = createTestApp({ documentBytes: 1000 })
    const limit = 6 * 1000 + 128 * 1024
    const over = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: streamOf(limit + 1),
    })
    expect(over.status).toBe(413)
    expect((await problemOf(over)).type).toBe(problemType(problemTypes.payloadTooLarge))
    const under = await app.request('/v1/whoami', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: streamOf(limit),
    })
    expect(under.status).toBe(404)
  })

  test('is asked for after the credentials', async () => {
    const { app } = createTestApp({ documentBytes: 1000 })
    const response = await app.request('/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(50 * 1024 * 1024) },
      body: '{}',
    })
    expect(response.status).toBe(401)
  })
})

describe('reading a document', () => {
  const ID = '00000000-0000-7000-8000-0000000000d1'

  test('answers the document with its effective header, an ETag for its revision, and a header that says to revalidate', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument({ aliases: ['applications/checkout/prd/old.md'] }))
    const response = await app.request(`/v1/documents/${ID}`, { headers: asAlice() })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      document: { id: string; aliases: string[]; header: unknown }
    }
    expect(body.document.id).toBe(ID)
    expect(body.document.aliases).toEqual(['applications/checkout/prd/old.md'])
    expect(body.document.header).toMatchObject({
      title: 'Checkout v2: asynchronous payment reconciliation',
      revision: 1,
    })
    expect(response.headers.get('ETag')).toBe(`"${ID}-r1"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(documents.calls.get).toEqual([ID])
  })

  test('answers 404 for a document that does not exist, and 400 for an identifier that is not a UUID', async () => {
    const { app } = createTestApp()
    const missing = await app.request('/v1/documents/00000000-0000-7000-8000-00000000dead', {
      headers: asAlice(),
    })
    expect(missing.status).toBe(404)
    expect((await problemOf(missing)).type).toBe(problemType(problemTypes.notFound))
    // Not "/v1/documents/folders": since the listing, that is a route of its own and no identifier.
    for (const path of ['/v1/documents/not-a-uuid', '/v1/documents/folders/content']) {
      const response = await app.request(path, { headers: asAlice() })
      expect(response.status, path).toBe(400)
      expect((await errorsOf(response))[0]?.[0], path).toBe('param.id')
    }
  })
})

describe('reading the content of a document', () => {
  const ID = '00000000-0000-7000-8000-0000000000d1'

  test('returns the stored bytes exactly, with the headers of user content', async () => {
    // Bytes that are not UTF-8, a byte order mark and Windows line endings all survive the store.
    const bytes = Uint8Array.from([
      ...encode('\uFEFF---\r\ntitle: "x"\r\n---\r\n\r\n# Café \u00e9\r\n'),
      0xff,
      0xfe,
      0x80,
      ...encode(' end'),
    ])
    const { app, documents } = createTestApp()
    documents.add(aDocument({ size_bytes: bytes.byteLength }, bytes))
    const response = await app.request(`/v1/documents/${ID}/content`, { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
    expect(response.headers.get('Content-Length')).toBe(String(bytes.byteLength))
    expect(response.headers.get('ETag')).toBe(`"${ID}-r1"`)
    expect(response.headers.get('Content-Disposition')).toBeNull()
    // User content is served with a sandboxing policy and never sniffed (architecture.md, section 10).
    expect(response.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(documents.calls.content).toEqual([ID])
  })

  test('serves a text type with its charset, and everything else as a download', async () => {
    const { app, documents } = createTestApp()
    const stored: [path: string, media: string, contentType: string, disposition: string | null][] =
      [
        ['applications/checkout/runbooks/report.csv', 'text/csv', 'text/csv; charset=utf-8', null],
        [
          'applications/checkout/runbooks/report.txt',
          'text/plain',
          'text/plain; charset=utf-8',
          null,
        ],
        ['applications/checkout/data/ledger.json', 'application/json', 'application/json', null],
        ['applications/checkout/data/ledger.yaml', 'application/yaml', 'application/yaml', null],
        [
          'applications/checkout/slides.pdf',
          'application/pdf',
          'application/pdf',
          'attachment; filename="slides.pdf"',
        ],
        [
          'applications/checkout/spec.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'attachment; filename="spec.docx"',
        ],
        [
          'applications/checkout/decks/overview.pptx',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'attachment; filename="overview.pptx"',
        ],
      ]
    for (const [position, [path, media]] of stored.entries()) {
      documents.add(
        aDocument({
          id: `00000000-0000-7000-8000-${String(position + 2).padStart(12, '0')}`,
          path,
          media_type: media,
        }),
      )
    }
    for (const [position, [, , contentType, disposition]] of stored.entries()) {
      const response = await app.request(
        `/v1/documents/00000000-0000-7000-8000-${String(position + 2).padStart(12, '0')}/content`,
        { headers: asAlice() },
      )
      expect(response.status, contentType).toBe(200)
      expect(response.headers.get('Content-Type'), contentType).toBe(contentType)
      expect(response.headers.get('Content-Disposition'), contentType).toBe(disposition)
      // Whatever the type, the file is a sandbox and is never sniffed.
      expect(response.headers.get('Content-Security-Policy'), contentType).toBe(
        "sandbox; default-src 'none'",
      )
      expect(response.headers.get('X-Content-Type-Options'), contentType).toBe('nosniff')
    }
  })

  test('answers 404 for a document that does not exist, and 400 for an identifier that is not a UUID', async () => {
    const { app } = createTestApp()
    expect(
      (
        await app.request('/v1/documents/00000000-0000-7000-8000-00000000dead/content', {
          headers: asAlice(),
        })
      ).status,
    ).toBe(404)
    const bad = await app.request('/v1/documents/abc/content', { headers: asAlice() })
    expect(bad.status).toBe(400)
    expect((await errorsOf(bad))[0]?.[0]).toBe('param.id')
  })
})

describe('resolving a reference', () => {
  const ID = '00000000-0000-7000-8000-0000000000d1'

  test('finds a document by its id, by its path, with or without the leading slash, and by a former path', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument({ aliases: ['applications/checkout/prd/v1.md'] }))
    const read = async (reference: string) => {
      const response = await app.request(`/v1/resolve?reference=${encodeURIComponent(reference)}`, {
        headers: asAlice(),
      })
      return {
        status: response.status,
        body: (await response.json()) as { resolved_by?: string; document?: { id: string } },
        location: response.headers.get('Location'),
        etag: response.headers.get('ETag'),
      }
    }
    for (const [reference, by] of [
      [ID, 'id'],
      ['applications/checkout/prd/checkout-v2.md', 'path'],
      ['/applications/checkout/prd/checkout-v2.md', 'path'],
      ['applications/checkout/prd/v1.md', 'alias'],
    ] as const) {
      const found = await read(reference)
      expect(found.status, reference).toBe(200)
      expect(found.body, reference).toMatchObject({ resolved_by: by, document: { id: ID } })
      expect(found.location).toBe(`/v1/documents/${ID}`)
      expect(found.etag).toBe(`"${ID}-r1"`)
    }
    expect(documents.calls.resolve.at(-1)).toBe('applications/checkout/prd/v1.md')
  })

  test('leaves a fragment out of the reference, since it names a part of the document', async () => {
    // Found in the review of R1.4. A header may refer to a document as `<path>#goals`, and the module found it; the route answered 404 for the same reference.
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    for (const [reference, by] of [
      [`${ID}#goals`, 'id'],
      ['/applications/checkout/prd/checkout-v2.md#goals', 'path'],
    ] as const) {
      const response = await app.request(`/v1/resolve?reference=${encodeURIComponent(reference)}`, {
        headers: asAlice(),
      })
      expect(response.status, reference).toBe(200)
      expect(((await response.json()) as { resolved_by: string }).resolved_by, reference).toBe(by)
    }
    // A reference that is only a fragment names a part of no document in particular.
    const only = await app.request('/v1/resolve?reference=%23goals', { headers: asAlice() })
    expect(only.status).toBe(404)
  })

  test('refuses a reference with a null character, before the service is asked', async () => {
    // Found in the review of R1.4. PostgreSQL refuses a null character in a comparison, and the answer was a 500.
    // Half of a surrogate pair cannot travel in a URL, so it is refused by the schema alone (test/unit/documents.test.ts).
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await app.request(
      '/v1/resolve?reference=applications%2Fcheckout%2Fprd%2F%00.md',
      { headers: asAlice() },
    )
    expect(response.status).toBe(400)
    expect(await errorsOf(response)).toEqual([
      ['query.reference', 'contains a null character, which cannot be stored'],
    ])
    expect(documents.calls.resolve).toEqual([])
  })

  test('a path names the document that has it before the one that had it', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument({ aliases: ['applications/checkout/prd/old.md'] }))
    documents.add(
      aDocument({
        id: '00000000-0000-7000-8000-0000000000d2',
        path: 'applications/checkout/prd/old.md',
      }),
    )
    const response = await app.request('/v1/resolve?reference=applications/checkout/prd/old.md', {
      headers: asAlice(),
    })
    expect(((await response.json()) as { resolved_by: string }).resolved_by).toBe('path')
  })

  test('answers 404 for a reference that names no document', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    for (const reference of [
      '00000000-0000-7000-8000-00000000dead',
      'applications/checkout/prd/ghost.md',
      '/',
      'nonsense',
    ]) {
      const response = await app.request(`/v1/resolve?reference=${encodeURIComponent(reference)}`, {
        headers: asAlice(),
      })
      expect(response.status, reference).toBe(404)
      expect((await problemOf(response)).type, reference).toBe(problemType(problemTypes.notFound))
    }
  })

  test('needs exactly one reference, in a parameter it reads', async () => {
    const { app } = createTestApp()
    const missing = await app.request('/v1/resolve', { headers: asAlice() })
    expect(missing.status).toBe(400)
    expect((await errorsOf(missing))[0]?.[0]).toBe('query.reference')
    const empty = await app.request('/v1/resolve?reference=', { headers: asAlice() })
    expect(empty.status).toBe(400)
    const other = await app.request('/v1/resolve?path=applications/checkout/prd/checkout-v2.md', {
      headers: asAlice(),
    })
    expect(other.status).toBe(400)
    // The parameter it does not read, and the one it misses, are both named.
    expect((await errorsOf(other)).map(([path]) => path).sort()).toEqual([
      'query',
      'query.reference',
    ])
  })
})

const ID = '00000000-0000-7000-8000-0000000000d1'
/** The id of a second document the tests add, beside the one of `ID`. */
const OTHER_ID = '00000000-0000-7000-8000-0000000000d2'
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
const jsonHeaders = (headers: Record<string, string> = {}) => ({
  'Content-Type': 'application/json',
  ...asAlice(),
  ...headers,
})
/** A file part of a PDF, by its name and its type. */
const deck: Part = ['file', new File([encode(FILE)], 'deck.pdf', { type: 'application/pdf' })]
const sendJson = (
  app: TestApp,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  app.request(path, {
    method,
    headers: jsonHeaders(headers),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

/** A multipart request to any path, as a browser or `curl -F` sends it. */
function sendParts(
  app: TestApp,
  method: string,
  path: string,
  parts: Part[],
  headers: Record<string, string> = {},
) {
  const form = new FormData()
  for (const [name, value] of parts) form.append(name, value)
  return app.request(path, { method, headers: { ...asAlice(), ...headers }, body: form })
}

describe('replacing the content of a document', () => {
  const REPLACED = FILE.replace(
    'Run the pipeline, then read the report.',
    'Run the pipeline, then check the report.',
  )

  test('answers 200 with the document as the write left it, and the revision the answer describes', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await sendJson(
      app,
      'PUT',
      `/v1/documents/${ID}/content`,
      { content: REPLACED, change_note: '  Say more  ' },
      { 'If-Match': `"${ID}-r1"` },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { document: { revision: number } }
    expect(body.document.revision).toBe(2)
    expect(response.headers.get('ETag')).toBe(`"${ID}-r2"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    // The service is given the file as bytes, the note without the spaces at its ends, who wrote, and the `If-Match`.
    expect(documents.calls.replace[0]).toMatchObject({
      id: ID,
      ifMatch: `"${ID}-r1"`,
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
      replacement: { changeNote: 'Say more' },
    })
    const replacement = documents.calls.replace[0]?.replacement
    if (replacement === undefined) throw new Error('The service was not asked to replace the file')
    expect(decode(replacement.content)).toBe(REPLACED)
    // The document is read once before its body, and not again after it.
    expect(documents.calls.get).toEqual([ID])
  })

  test('answers 404 before the body is read, for a document that is not there', async () => {
    const { app, documents } = createTestApp()
    const response = await sendJson(app, 'PUT', `/v1/documents/${ID}/content`, { nothing: true })
    expect(response.status).toBe(404)
    expect(documents.calls.replace).toHaveLength(0)
  })

  test('gives the answer of the service when the write is refused: a stale If-Match, and an approval by a service client', async () => {
    const { app, auth, documents } = createTestApp()
    documents.add(aDocument())
    const stale = await sendJson(
      app,
      'PUT',
      `/v1/documents/${ID}/content`,
      { content: REPLACED },
      { 'If-Match': `"${ID}-r9"` },
    )
    expect(stale.status).toBe(412)
    const staleProblem = await problemOf(stale)
    expect(staleProblem.type).toBe(problemType('precondition-failed'))
    expect(staleProblem.detail).toContain('whose ETag is "00000000-0000-7000-8000-0000000000d1-r1"')
    auth.add('approver', ['docs:write'])
    const approval = await sendJson(
      app,
      'PUT',
      `/v1/documents/${ID}/content`,
      {
        content: FILE.replace(
          'owners: [payments-platform]',
          'owners: [payments-platform]\nstatus: approved',
        ),
      },
      { Authorization: `Bearer ${fakeToken('approver')}` },
    )
    expect(approval.status).toBe(403)
    const problem = await problemOf(approval)
    expect(problem.type).toBe(problemType('forbidden'))
    expect(problem.errors?.[0]).toMatchObject({ path: 'status', line: 6, column: 1 })
  })

  test('is a 400 when the file is not sent the way the document needs, naming what is wrong as the body', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const cases: [body: unknown, path: string][] = [
      [{}, 'body.content'],
      // A key the body does not read is named at the body itself.
      [{ path: PATH, content: REPLACED }, 'body'],
      // A Markdown document carries its header in its file.
      [{ content: REPLACED, header: HEADER }, 'body.header'],
      [{ content: REPLACED, change_note: '' }, 'body.change_note'],
      [{ content: REPLACED, change_note: 'x'.repeat(501) }, 'body.change_note'],
      [{ content: '\ud800' }, 'body.content'],
    ]
    for (const [body, path] of cases) {
      const response = await sendJson(app, 'PUT', `/v1/documents/${ID}/content`, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(
        (await errorsOf(response)).some(([at]) => at === path),
        JSON.stringify(body),
      ).toBe(true)
    }
    expect(documents.calls.replace).toHaveLength(0)
  })

  test('refuses a body in a media type the route does not read', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await app.request(`/v1/documents/${ID}/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: REPLACED,
    })
    expect(response.status).toBe(415)
    expect(documents.calls.replace).toHaveLength(0)
  })

  test('reads the file from a multipart body, with the header of a document whose file holds none and the change note', async () => {
    const { app, documents } = createTestApp()
    documents.add(
      aDocument({
        path: 'applications/checkout/runbooks/report.csv',
        collection: 'applications/checkout',
        media_type: 'text/csv',
        header: {
          ...EXAMPLE_DOCUMENT.header,
          type: 'runbook',
          title: 'A report',
          prd: undefined,
          runbook: {},
        } as unknown as DocumentView['header'],
      }),
    )
    const response = await sendParts(app, 'PUT', `/v1/documents/${ID}/content`, [
      // A file is a part with a file name: a part that is text has its line endings made CRLF by the platform that reads the body.
      [
        'file',
        new File([encode('day,amount\n2026-11-28,12\n')], 'report.csv', { type: 'text/csv' }),
      ],
      ['header', JSON.stringify(HEADER)],
      ['change_note', '  Another day  '],
    ])
    expect(response.status).toBe(200)
    expect((await response.json()) as { document: { revision: number } }).toMatchObject({
      document: { revision: 2 },
    })
    const replacement = documents.calls.replace[0]?.replacement
    expect(replacement?.changeNote).toBe('Another day')
    expect(replacement?.header).toEqual(HEADER)
    expect(new TextDecoder().decode(replacement?.content)).toBe('day,amount\n2026-11-28,12\n')
  })

  test('refuses a multipart body with a part it does not read, a part that is not what it must be, or one sent twice', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const file: Part = ['file', new File([encode(FILE)], 'deploy.md', { type: 'text/markdown' })]
    const cases: [parts: Part[], path: string][] = [
      [[file, ['path', PATH]], 'body.path'],
      [[file, ['header', '{not json']], 'body.header'],
      [[file, ['header', csv()]], 'body.header'],
      [[file, ['change_note', '']], 'body.change_note'],
      [[file, file], 'body.file'],
    ]
    for (const [parts, path] of cases) {
      const response = await sendParts(app, 'PUT', `/v1/documents/${ID}/content`, parts)
      expect(response.status, path).toBe(400)
      expect(
        (await errorsOf(response)).some(([at]) => at === path),
        path,
      ).toBe(true)
    }
    expect(documents.calls.replace).toHaveLength(0)
    // A file is missing.
    const missing = await sendParts(app, 'PUT', `/v1/documents/${ID}/content`, [
      ['change_note', 'why'],
    ])
    expect(missing.status).toBe(400)
    expect((await errorsOf(missing))[0]?.[0]).toBe('body.file')
  })

  test('refuses the file of a document that is not text when it is sent as JSON, and reads it as multipart', async () => {
    const { app, documents } = createTestApp()
    documents.add(
      aDocument({
        path: 'applications/checkout/slides/deck.pdf',
        collection: 'applications/checkout',
        media_type: 'application/pdf',
        header: {
          ...EXAMPLE_DOCUMENT.header,
          type: 'guide',
          title: 'A deck',
          prd: undefined,
          guide: { applies_to: [] },
        } as unknown as DocumentView['header'],
      }),
    )
    const inJson = await sendJson(app, 'PUT', `/v1/documents/${ID}/content`, {
      content: '%PDF-1.4',
      header: { title: 'A deck' },
    })
    expect(inJson.status).toBe(400)
    expect((await errorsOf(inJson)).map(([path]) => path)).toEqual(['body.path'])
    // As multipart the file travels, with the header beside it since the file holds none.
    const asMultipart = await sendParts(app, 'PUT', `/v1/documents/${ID}/content`, [
      deck,
      ['header', JSON.stringify(HEADER)],
    ])
    expect(asMultipart.status).toBe(200)
    expect(documents.calls.replace).toHaveLength(1)
  })

  test('refuses a header sent beside the file of a Markdown document', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await sendParts(app, 'PUT', `/v1/documents/${ID}/content`, [
      ['file', new File([encode(FILE)], 'deploy.md', { type: 'text/markdown' })],
      ['header', JSON.stringify(HEADER)],
    ])
    expect(response.status).toBe(400)
    expect((await errorsOf(response)).map(([path]) => path)).toEqual(['body.header'])
    expect(documents.calls.replace).toHaveLength(0)
  })
})

describe('changing the header of a document', () => {
  test('answers 200 with the document after the change, giving the service the patch, the note and If-Match', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await sendJson(
      app,
      'PATCH',
      `/v1/documents/${ID}`,
      { header: { status: 'in-review', tags: ['payments'] }, change_note: ' For review ' },
      { 'If-Match': `"${ID}-r1"` },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      document: { revision: number; header: { status: string; tags: string[] } }
    }
    expect(body.document).toMatchObject({
      revision: 2,
      header: { status: 'in-review', tags: ['payments'] },
    })
    expect(response.headers.get('ETag')).toBe(`"${ID}-r2"`)
    expect(documents.calls.patch[0]).toMatchObject({
      id: ID,
      ifMatch: `"${ID}-r1"`,
      changes: { header: { status: 'in-review', tags: ['payments'] }, changeNote: 'For review' },
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
    // A note alone is a change with nothing to change, and the service says so; no If-Match is unconditional.
    const note = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, { change_note: 'why' })
    expect(note.status).toBe(200)
    expect(documents.calls.patch[1]).toMatchObject({
      ifMatch: undefined,
      changes: { changeNote: 'why' },
    })
    expect(documents.calls.patch[1]?.changes.header).toBeUndefined()
  })

  test('is a 400 when the body is not a merge patch of the document', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const cases: [body: unknown, path: string][] = [
      [{}, 'body'],
      [{ header: null }, 'body.header'],
      [{ header: 'title' }, 'body.header'],
      [{ where: 'applications/checkout/other.md' }, 'body'],
      // A path is read since R1.6, and follows the rule of a path.
      [{ path: 'checkout/other.md' }, 'body.path'],
      [{ header: { labels: {} }, change_note: 'x'.repeat(501) }, 'body.change_note'],
    ]
    for (const [body, path] of cases) {
      const response = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(
        (await errorsOf(response)).some(([at]) => at === path),
        JSON.stringify(body),
      ).toBe(true)
    }
    expect(documents.calls.patch).toHaveLength(0)
  })

  test('refuses a body that is not JSON, and answers 404 and 412 as the service does', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const plain = await app.request(`/v1/documents/${ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: '{"header":{}}',
    })
    expect(plain.status).toBe(415)
    const missing = await sendJson(
      app,
      'PATCH',
      '/v1/documents/00000000-0000-7000-8000-0000000000ff',
      { header: { status: 'draft' } },
    )
    expect(missing.status).toBe(404)
    const stale = await sendJson(
      app,
      'PATCH',
      `/v1/documents/${ID}`,
      { header: { status: 'in-review' } },
      { 'If-Match': `"${ID}-r7"` },
    )
    expect(stale.status).toBe(412)
  })

  test('gives 422 with the issues of the header module when the change is refused', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, {
      header: { status: 'apprved', statu: 'draft' },
    })
    expect(response.status).toBe(422)
    const refused = await problemOf(response)
    expect(refused.title).toBe('Header validation failed')
    expect((refused.errors ?? []).map((issue) => issue.path).sort()).toEqual(['statu', 'status'])
  })
})

describe('the versions of a document', () => {
  const CHANGED = FILE.replace(
    'Run the pipeline, then read the report.',
    'Run the pipeline, then check the report.',
  )

  /** A document with three versions, through the stand-in. */
  async function withThreeVersions() {
    const created = createTestApp()
    created.documents.add(aDocument())
    const changed = await sendJson(created.app, 'PUT', `/v1/documents/${ID}/content`, {
      content: CHANGED,
      change_note: 'Checked',
    })
    expect(changed.status).toBe(200)
    const header = await sendJson(created.app, 'PATCH', `/v1/documents/${ID}`, {
      header: { status: 'in-review' },
    })
    expect(header.status).toBe(200)
    return created
  }

  test('are listed newest first with the current revision, a page at a time', async () => {
    const { app, documents } = await withThreeVersions()
    const response = await app.request(`/v1/documents/${ID}/versions?limit=2`, {
      headers: asAlice(),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('ETag')).toBe(`"${ID}-r3"`)
    const list = (await response.json()) as {
      current_revision: number
      versions: { revision: number; change_note: string | null; author_client_id: null }[]
      next_cursor: string | null
    }
    expect(list.current_revision).toBe(3)
    expect(
      list.versions.map((version) => [
        version.revision,
        version.change_note,
        version.author_client_id,
      ]),
    ).toEqual([
      [3, null, null],
      [2, 'Checked', null],
    ])
    expect(documents.calls.versions[0]?.page).toEqual({ limit: 2 })
    // The page after the first starts after its last version, and ends the list.
    const cursor = list.next_cursor
    if (cursor === null)
      throw new Error('The first page of three versions with two on it has a next page')
    const next = await app.request(
      `/v1/documents/${ID}/versions?limit=2&cursor=${encodeURIComponent(cursor)}`,
      { headers: asAlice() },
    )
    const rest = (await next.json()) as typeof list
    expect(rest.versions.map((version) => version.revision)).toEqual([1])
    expect(rest.next_cursor).toBeNull()
    expect(documents.calls.versions[1]?.page).toEqual({ limit: 2, cursor })
  })

  test('are asked for with a limit between 1 and 200 and a cursor, and nothing else', async () => {
    const { app, documents } = await withThreeVersions()
    for (const query of ['limit=0', 'limit=201', 'limit=abc', 'cursor=', 'page=1']) {
      const response = await app.request(`/v1/documents/${ID}/versions?${query}`, {
        headers: asAlice(),
      })
      expect(response.status, query).toBe(400)
      expect((await errorsOf(response))[0]?.[0], query).toMatch(/^query/)
    }
    const every = await app.request(`/v1/documents/${ID}/versions`, { headers: asAlice() })
    expect(((await every.json()) as { versions: unknown[] }).versions).toHaveLength(3)
    expect(documents.calls.versions.at(-1)?.page).toEqual({})
    const unknown = await app.request(
      '/v1/documents/00000000-0000-7000-8000-0000000000ff/versions',
      { headers: asAlice() },
    )
    expect(unknown.status).toBe(404)
    const badCursor = await app.request(`/v1/documents/${ID}/versions?cursor=not-a-cursor`, {
      headers: asAlice(),
    })
    expect(badCursor.status).toBe(400)
    expect((await errorsOf(badCursor))[0]?.[0]).toBe('query.cursor')
  })

  test('one is read with its header, and its content is the file of that version', async () => {
    const { app, documents } = await withThreeVersions()
    const response = await app.request(`/v1/documents/${ID}/versions/2`, { headers: asAlice() })
    expect(response.status).toBe(200)
    expect(response.headers.get('ETag')).toBe(`"${ID}-r2"`)
    const { version } = (await response.json()) as {
      version: { revision: number; change_note: string | null; header: { revision: number } }
    }
    expect(version).toMatchObject({ revision: 2, change_note: 'Checked', header: { revision: 2 } })
    expect(documents.calls.version).toEqual([[ID, 2, false]])

    const content = await app.request(`/v1/documents/${ID}/versions/1/content`, {
      headers: asAlice(),
    })
    expect(content.status).toBe(200)
    // The first version is the file the tests stored, as it is.
    expect(await content.text()).toBe(EXAMPLE_CONTENT)
    expect(content.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
    expect(content.headers.get('ETag')).toBe(`"${ID}-r1"`)
    expect(content.headers.get('Content-Length')).toBe(String(encode(EXAMPLE_CONTENT).byteLength))
    expect(content.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
    expect(documents.calls.version.at(-1)).toEqual([ID, 1, true])
  })

  test('a version is named by a whole number of 1 or more, and one that is not there is a 404', async () => {
    const { app, documents } = await withThreeVersions()
    // And by no number above the largest a version can have (MAX_REVISION).
    for (const written of ['0', '-1', '1.5', 'x', '2147483648', '3000000000']) {
      for (const suffix of ['', '/content']) {
        const response = await app.request(`/v1/documents/${ID}/versions/${written}${suffix}`, {
          headers: asAlice(),
        })
        expect(response.status, `${written}${suffix}`).toBe(400)
        expect((await errorsOf(response))[0]?.[0]).toBe('param.n')
      }
    }
    for (const suffix of ['', '/content']) {
      const missing = await app.request(`/v1/documents/${ID}/versions/9${suffix}`, {
        headers: asAlice(),
      })
      expect(missing.status).toBe(404)
      expect((await problemOf(missing)).detail).toBe(
        'No version exists at this path or identifier.',
      )
      const notUuid = await app.request(`/v1/documents/not-a-uuid/versions/1${suffix}`, {
        headers: asAlice(),
      })
      expect(notUuid.status).toBe(400)
      expect((await errorsOf(notUuid))[0]?.[0]).toBe('param.id')
    }
    expect(documents.calls.version.filter(([, revision]) => revision === 9)).toHaveLength(2)
  })
})

describe('reverting a document', () => {
  test('answers 200 with the document after the revert, giving the service the version, the note and If-Match', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const changed = await sendJson(app, 'PUT', `/v1/documents/${ID}/content`, {
      content: FILE.replace('Run the pipeline, then read the report.', 'Changed.'),
    })
    expect(changed.status).toBe(200)
    const response = await sendJson(
      app,
      'POST',
      `/v1/documents/${ID}/revert`,
      { revision: 1, change_note: ' Back ' },
      { 'If-Match': `"${ID}-r2"` },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { document: { revision: number; size_bytes: number } }
    expect(body.document.revision).toBe(3)
    expect(body.document.size_bytes).toBe(encode(EXAMPLE_CONTENT).byteLength)
    expect(response.headers.get('ETag')).toBe(`"${ID}-r3"`)
    expect(documents.calls.revert[0]).toMatchObject({
      id: ID,
      ifMatch: `"${ID}-r2"`,
      reversion: { revision: 1, changeNote: 'Back' },
      by: { kind: 'human', name: 'alice' },
      requestId: response.headers.get('X-Request-Id'),
    })
  })

  test('is a 400 when the body is not a version to write again', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const cases: [body: unknown, path: string][] = [
      [{}, 'body.revision'],
      [{ revision: 0 }, 'body.revision'],
      [{ revision: 3_000_000_000 }, 'body.revision'],
      [{ revision: '1' }, 'body.revision'],
      [{ revision: 1, path: PATH }, 'body'],
      [{ revision: 1, change_note: '' }, 'body.change_note'],
    ]
    for (const [body, path] of cases) {
      const response = await sendJson(app, 'POST', `/v1/documents/${ID}/revert`, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(
        (await errorsOf(response)).some(([at]) => at === path),
        JSON.stringify(body),
      ).toBe(true)
    }
    expect(documents.calls.revert).toHaveLength(0)
    // A version the document has not, and a document that is not there.
    const missing = await sendJson(app, 'POST', `/v1/documents/${ID}/revert`, { revision: 9 })
    expect(missing.status).toBe(404)
    expect((await problemOf(missing)).detail).toBe('No version exists at this path or identifier.')
    const none = await sendJson(
      app,
      'POST',
      '/v1/documents/00000000-0000-7000-8000-0000000000ff/revert',
      { revision: 1 },
    )
    expect(none.status).toBe(404)
    const plain = await app.request(`/v1/documents/${ID}/revert`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: '{"revision":1}',
    })
    expect(plain.status).toBe(415)
  })
})

describe('the file the tests store as a document', () => {
  test('passes the header module as it is', async () => {
    const result = await processMarkdownHeader(encode(EXAMPLE_CONTENT), {
      actor: 'my-pipeline',
      path: 'applications/checkout/prd/checkout-v2.md',
      now: new Date('2026-11-29T12:00:00.000Z'),
      newId: () => '00000000-0000-7000-8000-0000000000d1',
      references: { collection: () => 'active', document: () => true },
    })
    expect(result.ok).toBe(true)
  })
})

describe('moving a document', () => {
  const FORMER = 'applications/checkout/prd/checkout-v2.md'
  const OTHER = 'applications/checkout/prd/checkout-v3.md'

  test('a change that sends a path moves the document: it keeps its id, and its path becomes a former path of it', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, { path: OTHER })
    expect(response.status).toBe(200)
    const { document, warnings } = (await response.json()) as {
      document: DocumentView
      warnings: unknown[]
    }
    expect(document.id).toBe(ID)
    expect(document.path).toBe(OTHER)
    expect(document.collection).toBe('applications/checkout')
    expect(document.aliases).toEqual([FORMER])
    expect(warnings).toEqual([])
    expect(documents.calls.patch).toEqual([
      {
        id: ID,
        ifMatch: undefined,
        changes: { path: OTHER },
        by: { kind: 'human', name: 'alice' },
        requestId: expect.any(String),
      },
    ])
    expect(documents.calls.patch[0]?.requestId ?? null).toBe(response.headers.get('X-Request-Id'))
    // The former path resolves to the same document, as a former path.
    const resolved = await app.request(`/v1/resolve?reference=/${FORMER}`, {
      headers: asAlice(),
    })
    expect(resolved.status).toBe(200)
    const found = (await resolved.json()) as { document: { id: string }; resolved_by: string }
    expect(found.document.id).toBe(ID)
    expect(found.resolved_by).toBe('alias')
    expect(response.headers.get('ETag')).toBe(`"${ID}-r1"`)
  })

  test('a path travels with a change of the header and an If-Match, as one write', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await app.request(`/v1/documents/${ID}`, {
      method: 'PATCH',
      headers: jsonHeaders({ 'If-Match': `"${ID}-r1"` }),
      body: JSON.stringify({ path: OTHER, header: { tags: ['moved'] }, change_note: 'Away' }),
    })
    expect(response.status).toBe(200)
    expect(documents.calls.patch[0]).toMatchObject({
      ifMatch: `"${ID}-r1"`,
      changes: { path: OTHER, header: { tags: ['moved'] }, changeNote: 'Away' },
    })
  })

  test('a path that breaks the rule of a path, or names no file of the document, is a 400 about body.path', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    for (const [path, message] of [
      ['checkout/other.md', 'names no file inside a collection'],
      ['checkout/other/prd.md', 'does not start with the address of a collection'],
      ['applications/checkout/prd/other.html', 'is not a file type a document may have'],
      ['applications/checkout/prd/other.txt', 'A move keeps the file as it is'],
    ] as const) {
      const response = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, { path })
      expect(response.status, path).toBe(400)
      const errors = await errorsOf(response)
      expect(
        errors.map(([at]) => at),
        path,
      ).toEqual(['body.path'])
      expect(errors[0]?.[1], path).toContain(message)
    }
    expect(documents.calls.patch).toHaveLength(1)
  })

  test('a path that a document that is not deleted has is a 409', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    documents.add(aDocument({ id: OTHER_ID, path: PATH }))
    const response = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, { path: PATH })
    expect(response.status).toBe(409)
    expect(documents.calls.patch).toHaveLength(1)
  })
})

describe('deleting a document', () => {
  test('answers 204 with no body, and the document is not found from then on', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await app.request(`/v1/documents/${ID}`, {
      method: 'DELETE',
      headers: asAlice(),
    })
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(documents.calls.delete).toEqual([
      {
        id: ID,
        by: { kind: 'human', name: 'alice' },
        requestId: expect.any(String),
        ifMatch: undefined,
      },
    ])
    expect(documents.calls.delete[0]?.requestId ?? null).toBe(response.headers.get('X-Request-Id'))
    // Not by its id, not by its path, and not for a write.
    for (const path of [
      `/v1/documents/${ID}`,
      `/v1/documents/${ID}/content`,
      `/v1/documents/${ID}/versions`,
      `/v1/documents/${ID}/versions/1`,
      `/v1/resolve?reference=/${EXAMPLE_DOCUMENT.path}`,
    ]) {
      const gone = await app.request(path, { headers: asAlice() })
      expect(gone.status, path).toBe(404)
      expect((await problemOf(gone)).detail, path).toBe(
        'No document exists at this path or identifier.',
      )
    }
    // The write reaches the service, which finds no document that is not deleted.
    const write = await sendJson(app, 'PATCH', `/v1/documents/${ID}`, { header: { title: 'x' } })
    expect(write.status).toBe(404)
    expect(documents.calls.patch.map((call) => call.id)).toEqual([ID])
  })

  test('answers 204 again for a document deleted already, without asking for the revision', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const first = await app.request(`/v1/documents/${ID}`, { method: 'DELETE', headers: asAlice() })
    expect(first.status).toBe(204)
    const again = await app.request(`/v1/documents/${ID}`, {
      method: 'DELETE',
      headers: { ...asAlice(), 'If-Match': `"${ID}-r9"` },
    })
    expect(again.status).toBe(204)
    expect(documents.calls.delete.map((call) => call.ifMatch)).toEqual([undefined, `"${ID}-r9"`])
  })

  test('a document that never existed is a 404, and a stale If-Match a 412 that deletes nothing', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const none = await app.request('/v1/documents/00000000-0000-7000-8000-0000000000ff', {
      method: 'DELETE',
      headers: asAlice(),
    })
    expect(none.status).toBe(404)
    const stale = await app.request(`/v1/documents/${ID}`, {
      method: 'DELETE',
      headers: { ...asAlice(), 'If-Match': `"${ID}-r2"` },
    })
    expect(stale.status).toBe(412)
    expect((await app.request(`/v1/documents/${ID}`, { headers: asAlice() })).status).toBe(200)
    expect(documents.calls.delete).toHaveLength(2)
  })

  test('a body that is not asked for is not read', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await app.request(`/v1/documents/${ID}`, {
      method: 'DELETE',
      headers: { ...asAlice(), 'Content-Type': 'text/plain' },
      body: 'anything',
    })
    expect(response.status).toBe(204)
  })
})

describe('restoring a deleted document', () => {
  test('brings it back where it was, with no body at all', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    expect(
      (await app.request(`/v1/documents/${ID}`, { method: 'DELETE', headers: asAlice() })).status,
    ).toBe(204)
    const response = await app.request(`/v1/documents/${ID}/restore`, {
      method: 'POST',
      headers: asAlice(),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('Location')).toBe(`/v1/documents/${ID}`)
    expect(response.headers.get('ETag')).toBe(`"${ID}-r1"`)
    const { document } = (await response.json()) as { document: DocumentView }
    expect(document.id).toBe(ID)
    expect(document.path).toBe(EXAMPLE_DOCUMENT.path)
    expect(documents.calls.restore).toEqual([
      {
        id: ID,
        by: { kind: 'human', name: 'alice' },
        requestId: expect.any(String),
        ifMatch: undefined,
        restoration: {},
      },
    ])
    expect(documents.calls.restore[0]?.requestId ?? null).toBe(response.headers.get('X-Request-Id'))
    // Found again.
    expect((await app.request(`/v1/documents/${ID}`, { headers: asAlice() })).status).toBe(200)
  })

  test('brings it back at another path when the body names one, and passes If-Match', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    await app.request(`/v1/documents/${ID}`, { method: 'DELETE', headers: asAlice() })
    const response = await sendJson(
      app,
      'POST',
      `/v1/documents/${ID}/restore`,
      { path: 'applications/checkout/prd/checkout-v3.md' },
      { 'If-Match': `"${ID}-r1"` },
    )
    expect(response.status).toBe(200)
    expect(((await response.json()) as { document: DocumentView }).document.path).toBe(
      'applications/checkout/prd/checkout-v3.md',
    )
    expect(documents.calls.restore[0]).toMatchObject({
      ifMatch: `"${ID}-r1"`,
      restoration: { path: 'applications/checkout/prd/checkout-v3.md' },
    })
  })

  test('answers a document that is not deleted as it is, and writes nothing', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    const response = await sendJson(app, 'POST', `/v1/documents/${ID}/restore`, {})
    expect(response.status).toBe(200)
    expect(((await response.json()) as { document: DocumentView }).document).toEqual(
      aDocument().view,
    )
    expect(documents.calls.restore).toHaveLength(1)
  })

  test('a path that a document has is a 409, and the document stays deleted', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    documents.add(aDocument({ id: OTHER_ID, path: PATH }))
    await app.request(`/v1/documents/${ID}`, { method: 'DELETE', headers: asAlice() })
    const response = await sendJson(app, 'POST', `/v1/documents/${ID}/restore`, {
      path: PATH,
    })
    expect(response.status).toBe(409)
    expect((await app.request(`/v1/documents/${ID}`, { headers: asAlice() })).status).toBe(404)
  })

  test('a body that is not JSON is a 415, and one that is not a restoring a 400, naming the field', async () => {
    const { app, documents } = createTestApp()
    documents.add(aDocument())
    await app.request(`/v1/documents/${ID}`, { method: 'DELETE', headers: asAlice() })
    const plain = await app.request(`/v1/documents/${ID}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...asAlice() },
      body: '{}',
    })
    expect(plain.status).toBe(415)
    for (const [body, at] of [
      [{ path: 'checkout/other.md' }, 'body.path'],
      [{ path: null }, 'body.path'],
      [{ header: {} }, 'body'],
    ] as const) {
      const response = await sendJson(app, 'POST', `/v1/documents/${ID}/restore`, body)
      expect(response.status).toBe(400)
      expect(
        (await errorsOf(response)).some(([path]) => path === at),
        JSON.stringify(body),
      ).toBe(true)
    }
    expect(documents.calls.restore).toHaveLength(0)
    // A body that is not JSON at all.
    const broken = await app.request(`/v1/documents/${ID}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
      body: '{',
    })
    expect(broken.status).toBe(400)
    // An empty body with the header of JSON is no body to read, and brings the document back.
    const empty = await app.request(`/v1/documents/${ID}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asAlice() },
    })
    expect(empty.status).toBe(200)
  })
})
