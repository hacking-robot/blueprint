import { describe, expect, test } from 'bun:test'
import {
  collectionOf,
  createDocumentRequest,
  type DocumentView,
  documentPath,
  documentReference,
  etagOf,
  faultsOfNewDocument,
  fileExtensions,
  fileOf,
  referenceIn,
  requestBodyLimit,
  serverBodyLimit,
  servingOf,
} from '../../src/domain/documents'
import {
  type CollectionState,
  type EffectiveHeader,
  type HeaderContext,
  processMarkdownHeader,
  processObjectHeader,
} from '../../src/markdown/header'
import { EXAMPLES } from '../../src/routes/openapi'

/** The file a path names, which this test expects to be one a document may have. */
function fileAt(path: string) {
  const file = fileOf(path)
  if (file === undefined) throw new Error(`"${path}" names no file type a document may have`)
  return file
}

const accepted = [
  'applications/checkout/architecture.md',
  'initiatives/psd2/prd/checkout-v2.md',
  'infrastructure/aws-eu-west-1/runbooks/deploy.md',
  'applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
  'applications/checkout/a/b/c/d/e/f/g/report.pdf',
  'applications/checkout/README.markdown',
  'applications/checkout/Deep/Nested_folder.file-name_1.xlsx',
]

describe('the path of a document', () => {
  test('is the address of a collection, then folders and a file with an extension a document may have', () => {
    for (const path of accepted) expect(documentPath.safeParse(path).success, path).toBe(true)
    expect(collectionOf('applications/checkout/prd/checkout-v2.md')).toBe('applications/checkout')
  })

  test('is refused, and the message says what is wrong', () => {
    const cases: [string, string][] = [
      ['', 'names no file inside a collection'],
      ['applications/checkout', 'names no file inside a collection'],
      ['applications/checkout/architecture', 'has no extension'],
      ['applications/checkout/.gitignore', 'is not a name the service can keep: ".gitignore"'],
      ['applications/checkout/architecture.', 'has no extension'],
      ['/applications/checkout/architecture.md', 'is not a name the service can keep: ""'],
      ['applications//architecture.md', 'is not a name the service can keep: ""'],
      ['applications/checkout//architecture.md', 'is not a name the service can keep: ""'],
      ['applications/checkout/prd/', 'is not a name the service can keep: ""'],
      ['applications/checkout/prd/../architecture.md', 'is not a name the service can keep: ".."'],
      ['applications/checkout/prd/./architecture.md', 'is not a name the service can keep: "."'],
      ['applications/checkout/prd/.env', 'is not a name the service can keep: ".env"'],
      ['applications/checkout/prd/my architecture.md', 'is not a name the service can keep'],
      ['applications/checkout/prd/architecture.md ', 'is not a name the service can keep'],
      ['applications/checkout/prd/archi%20tecture.md', 'is not a name the service can keep'],
      ['applications/checkout/prd/archi#tecture.md', 'is not a name the service can keep'],
      ['applications/checkout/prd/archi?tecture.md', 'is not a name the service can keep'],
      ['applications/checkout/prd/archi\\tecture.md', 'is not a name the service can keep'],
      ['applications/checkout/prd/archi:tecture.md', 'is not a name the service can keep'],
      ['applications/checkout/prd/architéture.md', 'is not a name the service can keep'],
      ['checkout/prd/architecture.md', 'does not start with the address of a collection'],
      [
        'application/checkout/prd/architecture.md',
        'does not start with the address of a collection',
      ],
      [
        'applications/Checkout/prd/architecture.md',
        'does not start with the address of a collection',
      ],
      ['applications/checkout/prd/architecture.html', 'is not a file type a document may have'],
      ['applications/checkout/prd/architecture.svg', 'is not a file type a document may have'],
      ['applications/checkout/prd/architecture.exe', 'is not a file type a document may have'],
      ['applications/checkout/prd/architecture.MD', 'is not a file type a document may have'],
      ['applications/checkout/prd/script.js', 'is not a file type a document may have'],
      ['applications/checkout/prd/image.png', 'is not a file type a document may have'],
      ['applications/checkout/prd/old.doc', 'is not a file type a document may have'],
      [`applications/checkout/${'a'.repeat(201)}.md`, 'has a segment longer than 200 characters'],
      [`applications/checkout/${'a/'.repeat(600)}x.md`, 'is longer than 1024 characters'],
    ]
    for (const [path, message] of cases) {
      const parsed = documentPath.safeParse(path)
      expect(parsed.success, JSON.stringify(path)).toBe(false)
      expect(parsed.error?.issues[0]?.message, JSON.stringify(path)).toContain(message)
    }
    // The message lists what a document may be.
    const html = documentPath.safeParse('applications/checkout/prd/x.html')
    expect(html.error?.issues[0]?.message).toBe(
      `ends in ".html", which is not a file type a document may have. A document is one of: ${fileExtensions.join(', ')}`,
    )
  })
})

describe('the file of a document', () => {
  test('is Markdown, text or a download, by its extension', () => {
    expect(fileOf('applications/checkout/prd/x.md')).toEqual({
      extension: 'md',
      kind: 'markdown',
      mediaType: 'text/markdown',
    })
    expect(fileOf('applications/checkout/prd/x.markdown')?.kind).toBe('markdown')
    expect(fileOf('applications/checkout/runbooks/report.csv')).toEqual({
      extension: 'csv',
      kind: 'text',
      mediaType: 'text/csv',
    })
    for (const extension of ['txt', 'json', 'yaml', 'yml']) {
      expect(fileOf(`applications/checkout/x.${extension}`)?.kind, extension).toBe('text')
    }
    expect(fileOf('applications/checkout/slides.pdf')).toEqual({
      extension: 'pdf',
      kind: 'binary',
      mediaType: 'application/pdf',
    })
    expect(fileOf('applications/checkout/slides.pptx')?.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    )
    expect(fileOf('applications/checkout/x.docx')?.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
    expect(fileOf('applications/checkout/x.xlsx')?.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(fileOf('applications/checkout/x.html')).toBeUndefined()
    expect(fileOf('applications/checkout/x')).toBeUndefined()
    // The last dot is the one that counts: a folder or a name may hold one.
    expect(fileOf('applications/v1.2/report.2026.md')?.extension).toBe('md')
  })

  test('is served as text to be read, or as a download', () => {
    expect(servingOf(fileAt('a/b/c.md'), 'a/b/c.md')).toEqual({
      contentType: 'text/markdown; charset=utf-8',
      disposition: undefined,
    })
    expect(servingOf(fileAt('a/b/c.txt'), 'a/b/c.txt')?.contentType).toBe(
      'text/plain; charset=utf-8',
    )
    expect(servingOf(fileAt('a/b/c.csv'), 'a/b/c.csv')?.contentType).toBe('text/csv; charset=utf-8')
    expect(servingOf(fileAt('a/b/c.json'), 'a/b/c.json')?.contentType).toBe('application/json')
    expect(servingOf(fileAt('a/b/c.yaml'), 'a/b/c.yaml')?.contentType).toBe('application/yaml')
    for (const extension of ['pdf', 'docx', 'pptx', 'xlsx']) {
      const file = fileAt(`a/b/report.${extension}`)
      expect(servingOf(file, `a/b/report.${extension}`), extension).toEqual({
        contentType: file.mediaType,
        disposition: `attachment; filename="report.${extension}"`,
      })
    }
  })
})

describe('what is wrong with a new document', () => {
  test('nothing, for a Markdown document with no header beside it, and for another type with one', () => {
    expect(
      faultsOfNewDocument('applications/checkout/prd/x.md', { header: false, binary: false }),
    ).toEqual([])
    expect(
      faultsOfNewDocument('applications/checkout/prd/x.md', { header: false, binary: true }),
    ).toEqual([])
    expect(
      faultsOfNewDocument('applications/checkout/r.csv', { header: true, binary: false }),
    ).toEqual([])
    expect(
      faultsOfNewDocument('applications/checkout/r.pdf', { header: true, binary: true }),
    ).toEqual([])
  })

  test('a Markdown document sends no header, another type needs one, and a file that is not text goes only as multipart', () => {
    expect(
      faultsOfNewDocument('applications/checkout/prd/x.md', { header: true, binary: false }),
    ).toEqual([
      {
        path: 'body.header',
        message:
          'was sent, but a Markdown document carries its header in its file, as frontmatter. Send none',
      },
    ])
    expect(
      faultsOfNewDocument('applications/checkout/r.csv', { header: false, binary: false }),
    ).toEqual([
      {
        path: 'body.header',
        message:
          'is required: a file of type .csv holds no header, so the document is given its header as JSON',
      },
    ])
    expect(
      faultsOfNewDocument('applications/checkout/r.pdf', { header: false, binary: false }),
    ).toEqual([
      {
        path: 'body.header',
        message:
          'is required: a file of type .pdf holds no header, so the document is given its header as JSON',
      },
      {
        path: 'body.path',
        message:
          'ends in .pdf, a file that is not text, so it cannot travel in a JSON body. Send the document as multipart/form-data',
      },
    ])
    // A path that breaks the rules is reported first, and alone.
    expect(
      faultsOfNewDocument('applications/checkout/r.exe', { header: false, binary: false }),
    ).toEqual([
      {
        path: 'body.path',
        message: expect.stringContaining('is not a file type a document may have'),
      },
    ])
  })
})

describe('the limits of a request', () => {
  test('follow from the limit of a document, and leave room for its largest JSON encoding', () => {
    expect(requestBodyLimit(2 * 1024 * 1024)).toBe(12 * 1024 * 1024 + 128 * 1024)
    expect(serverBodyLimit(2 * 1024 * 1024)).toBe(64 * 1024 * 1024)
    // A limit of a document so large that the backstop follows it.
    expect(serverBodyLimit(64 * 1024 * 1024)).toBe(requestBodyLimit(64 * 1024 * 1024) + 1024 * 1024)
  })
})

describe('the file sent as text', () => {
  test('may hold any character, a whole pair included, and a null character, which is a byte like any other', () => {
    for (const content of ['Run 💶 the job.\n', 'a\u0000b\n', '']) {
      expect(
        createDocumentRequest.safeParse({ path: 'applications/checkout/x.md', content }).success,
        JSON.stringify(content),
      ).toBe(true)
    }
  })

  test('is refused with half of a surrogate pair in it, since the bytes made of it would hold another character', () => {
    // Found in the review of R1.4: TextEncoder writes U+FFFD for half of a pair, so the document was stored changed.
    const parsed = createDocumentRequest.safeParse({
      path: 'applications/checkout/x.md',
      content: '---\ntitle: "a\ud800b"\n',
    })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['content', 'is not text the service can keep as it was sent: a character is half of a pair'],
    ])
  })
})

describe('a reference to a document', () => {
  test('is an id when it is written as one, and otherwise a path without its leading slash', () => {
    expect(referenceIn('0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222')).toEqual({
      id: '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222',
    })
    expect(referenceIn('0193F3A0-6C1E-7C52-9B2E-3F6A9D0B2222')).toEqual({
      id: '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222',
    })
    expect(referenceIn('/applications/checkout/architecture.md')).toEqual({
      path: 'applications/checkout/architecture.md',
    })
    expect(referenceIn('applications/checkout/architecture.md')).toEqual({
      path: 'applications/checkout/architecture.md',
    })
    expect(referenceIn('//x')).toEqual({ path: '/x' })
  })

  test('leaves a fragment out, since it names a part of the document and not another document', () => {
    expect(referenceIn('/applications/checkout/architecture.md#goals')).toEqual({
      path: 'applications/checkout/architecture.md',
    })
    expect(referenceIn('0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222#goals')).toEqual({
      id: '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222',
    })
    // A reference that is only a fragment names nothing.
    expect(referenceIn('#goals')).toEqual({ path: '' })
  })

  test('is refused when it holds text the store cannot compare it with, which no path or id holds', () => {
    for (const [reference, message] of [
      ['applications/checkout/\u0000.md', 'contains a null character, which cannot be stored'],
      [
        'applications/checkout/a\ud800b.md',
        'is not text the service can keep as it was sent: a character is half of a pair',
      ],
    ] as const) {
      const parsed = documentReference.safeParse(reference)
      expect(parsed.success, JSON.stringify(reference)).toBe(false)
      expect(parsed.error?.issues[0]?.message, JSON.stringify(reference)).toBe(message)
    }
    expect(documentReference.safeParse('applications/checkout/💶.md').success).toBe(true)
  })

  test('gives a revision its ETag', () => {
    expect(etagOf({ id: 'abc', revision: 3 })).toBe('"abc-r3"')
  })
})

describe('the document of the examples of the reference', () => {
  const asked: string[] = []
  const context: HeaderContext = {
    actor: 'my-pipeline',
    path: EXAMPLES.document.path,
    now: new Date(EXAMPLES.document.created_at),
    newId: () => EXAMPLES.document.id,
    // The default of the collection of the examples.
    collectionClassification: 'confidential',
    references: {
      collection: (address): CollectionState => {
        asked.push(address)
        return 'active'
      },
      document: (reference) => {
        asked.push(reference)
        // The decision the example refers to does not exist in the examples.
        return !reference.includes('use-outbox')
      },
    },
  }

  test('is what the header module writes for the file of the examples, with the id and the time it names', async () => {
    const result = await processMarkdownHeader(
      new TextEncoder().encode(EXAMPLES.createDocument.request.content),
      context,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // The content the reference shows is the stored file, byte for byte.
    expect(new TextDecoder().decode(result.content)).toBe(EXAMPLES.documentContent)
    expect(result.content.byteLength).toBe(EXAMPLES.document.size_bytes)
    expect(new Bun.CryptoHasher('sha256').update(result.content).digest('hex')).toBe(
      EXAMPLES.document.sha256,
    )
    // So is the header, and the one warning.
    expect(JSON.parse(JSON.stringify(result.header))).toEqual(
      JSON.parse(JSON.stringify(EXAMPLES.document.header)),
    )
    expect(JSON.parse(JSON.stringify(result.warnings))).toEqual([EXAMPLES.createDocument.warning])
    // Every collection the example names is asked about once, and the document it refers to once.
    expect(asked).toEqual([
      'applications/checkout',
      'applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
    ])
  })

  test('has an id that carries its time of creation', () => {
    const time = Number.parseInt(EXAMPLES.document.id.replaceAll('-', '').slice(0, 12), 16)
    expect(new Date(time).toISOString()).toBe(EXAMPLES.document.created_at)
  })

  test('has a multipart example whose header the module accepts', async () => {
    const shown = EXAMPLES.createDocument.multipart
    const result = await processObjectHeader(JSON.parse(shown.header), {
      ...context,
      path: shown.path,
      references: { collection: () => 'active', document: () => true },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const header = result.header as unknown as EffectiveHeader
    expect(header).toMatchObject({ title: 'Reconciliation report of 2026-11-28', type: 'runbook' })
    expect(shown.file.startsWith('day,amount\n')).toBe(true)
  })

  test('is a document as the API describes one', () => {
    const view = EXAMPLES.document as unknown as DocumentView
    expect(view).toMatchObject({ path: 'applications/checkout/prd/checkout-v2.md', revision: 1 })
    expect(view.header.id).toBe(view.id)
  })
})
