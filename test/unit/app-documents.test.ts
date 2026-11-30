import { describe, expect, test } from 'bun:test'
import { problemTypes } from '../../src/domain/problems'
import { processMarkdownHeader } from '../../src/markdown/header'
import { createTestApp, HUMANS } from '../helpers/app'
import { basicCredentials, fakeToken } from '../helpers/auth'
import { aDocument, EXAMPLE_CONTENT } from '../helpers/document'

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
  const routes: [method: string, path: string, body?: unknown][] = [
    ['POST', '/v1/documents', { path: PATH, content: FILE }],
    ['GET', '/v1/documents/00000000-0000-7000-8000-0000000000d1'],
    ['GET', '/v1/documents/00000000-0000-7000-8000-0000000000d1/content'],
    ['GET', '/v1/resolve?reference=/applications/checkout/prd/checkout-v2.md'],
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
    ]) {
      expect((await app.request(path, { headers: reader })).status, path).toBe(200)
      const refused = await app.request(path, { headers: writer })
      expect(refused.status, path).toBe(403)
      expect((await problemOf(refused)).detail, path).toContain('"docs:read"')
    }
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
    for (const path of [
      '/v1/documents/folders',
      '/v1/documents/not-a-uuid',
      '/v1/documents/folders/content',
    ]) {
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
