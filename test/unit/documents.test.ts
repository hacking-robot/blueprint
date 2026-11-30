import { describe, expect, test } from 'bun:test'
import { cursorOf, valueInCursor } from '../../src/domain/cursor'
import {
  changeNote,
  collectionOf,
  createDocumentRequest,
  type DocumentView,
  documentPath,
  documentReference,
  etagOf,
  faultsOfNewDocument,
  faultsOfOtherFile,
  fileExtensions,
  fileOf,
  headerPatch,
  ifMatchSatisfied,
  listVersionsQuery,
  MAX_REVISION,
  mergePatch,
  referenceIn,
  replaceContentRequest,
  requestBodyLimit,
  restoreDocumentRequest,
  revertDocumentRequest,
  revisionParameter,
  serverBodyLimit,
  servingOf,
  updateDocumentRequest,
} from '../../src/domain/documents'
import {
  type CollectionState,
  type EffectiveHeader,
  type HeaderContext,
  processMarkdownHeader,
  processObjectHeader,
  type StoredHeader,
  withHeaderFields,
} from '../../src/markdown/header'
import { EXAMPLES } from '../../src/routes/openapi'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
/** A value as JSON gives it back, so that an example and an answer compare without `undefined`. */
const json = (value: unknown) => JSON.parse(JSON.stringify(value))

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

  /** The context of a write on the document of the examples, at the time the examples give it. */
  const writing = (
    at: { updated_at: string },
    stored: {
      header: {
        created: string
        updated: string
        revision: number
        status: string
        authors: string[]
        aliases: string[]
      }
    },
  ): HeaderContext => ({
    ...context,
    now: new Date(at.updated_at),
    stored: {
      id: EXAMPLES.document.id,
      created: stored.header.created,
      updated: stored.header.updated,
      revision: stored.header.revision,
      status: stored.header.status as StoredHeader['status'],
      authors: stored.header.authors,
      aliases: stored.header.aliases,
    },
    // Nothing of the example is asked about the stores a second time.
    references: { collection: () => 'active', document: () => true },
  })

  test('is replaced as the examples show: the file of the second revision is what the module writes for it', async () => {
    const after = EXAMPLES.replaceContent.after
    const result = await processMarkdownHeader(
      encode(EXAMPLES.replaceContent.request.content),
      writing(EXAMPLES.replaceContent.after, EXAMPLES.document),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(decode(result.content)).toBe(EXAMPLES.replaceContent.content)
    expect(result.content.byteLength).toBe(after.size_bytes)
    expect(sha256(result.content)).toBe(after.sha256)
    expect(json(result.header)).toEqual(json(after.header))
  })

  test('has its header changed as the examples show: only the two fields, then the two the service stamps', async () => {
    const request = EXAMPLES.updateDocument.request
    const after = EXAMPLES.updateDocument.after
    // The change is made to the file of the second revision, which is the document's at that time.
    const written = withHeaderFields(
      encode(EXAMPLES.replaceContent.content),
      new Map<string, unknown | undefined>([
        ['tags', request.header.tags],
        ['milestone', request.header.milestone],
      ]),
    )
    expect('problem' in written).toBe(false)
    if ('problem' in written) return
    const result = await processMarkdownHeader(
      written.bytes,
      writing(after, EXAMPLES.replaceContent.after),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.content.byteLength).toBe(after.size_bytes)
    expect(sha256(result.content)).toBe(after.sha256)
    expect(json(result.header)).toEqual(json(after.header))
    // The text after the header is the one of the second revision.
    expect(decode(result.content).split('\n---\n')[1]).toBe(
      EXAMPLES.replaceContent.content.split('\n---\n')[1],
    )
  })

  test('is reverted as the examples show: the file of the first version with the stamps of the fourth', () => {
    const again = EXAMPLES.documentContent
      .replace(/^updated: .*$/m, `updated: ${EXAMPLES.revert.after.header.updated}`)
      .replace(/^revision: .*$/m, 'revision: 4')
    expect(sha256(encode(again))).toBe(EXAMPLES.revert.after.sha256)
    expect(encode(again).byteLength).toBe(EXAMPLES.revert.after.size_bytes)
    expect(EXAMPLES.revert.after.header.tags).toEqual(EXAMPLES.document.header.tags)
  })

  test('has versions whose checksums and sizes are those of the files of their revisions', () => {
    const [second, first] = EXAMPLES.versions.list.versions
    expect(second).toMatchObject({
      revision: 2,
      sha256: EXAMPLES.replaceContent.after.sha256,
      size_bytes: EXAMPLES.replaceContent.after.size_bytes,
    })
    expect(first).toMatchObject({
      revision: 1,
      sha256: EXAMPLES.document.sha256,
      size_bytes: EXAMPLES.document.size_bytes,
    })
    expect(EXAMPLES.version).toMatchObject({ ...first, revision: 1 })
    expect(json(EXAMPLES.version.header)).toEqual(json(EXAMPLES.document.header))
  })

  test('has a multipart example of a replacement whose header the module accepts', async () => {
    const shown = EXAMPLES.replaceContent.multipart
    const result = await processObjectHeader(JSON.parse(shown.header), {
      ...context,
      path: EXAMPLES.createDocument.multipart.path,
      references: { collection: () => 'active', document: () => true },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.header).toMatchObject({
      title: 'Reconciliation report of 2026-11-29',
      type: 'runbook',
    })
    expect(shown.file.endsWith('2026-11-29,1198.25\n')).toBe(true)
  })

  test('sends in each write the ETag of the revision the write before it made', () => {
    const id = EXAMPLES.document.id
    expect<string[]>([EXAMPLES.replaceContent.ifMatch]).toEqual([
      `"${id}-r${EXAMPLES.document.revision}"`,
    ])
    expect<string[]>([EXAMPLES.updateDocument.ifMatch]).toEqual([
      `"${id}-r${EXAMPLES.replaceContent.after.revision}"`,
    ])
    expect<string[]>([EXAMPLES.revert.ifMatch]).toEqual([
      `"${id}-r${EXAMPLES.updateDocument.after.revision}"`,
    ])
    // The list asks for the versions under the revision the document is at in its examples.
    expect(valueInCursor(EXAMPLES.versions.request.cursor)).toEqual({
      revision: EXAMPLES.updateDocument.after.revision,
    })
  })
})

describe('If-Match on a write', () => {
  const etag = '"abc-r3"'

  test('is satisfied without the header, with the ETag in quotes or without, with *, and with a list that holds it', () => {
    expect(ifMatchSatisfied(undefined, etag)).toBe(true)
    expect(ifMatchSatisfied(etag, etag)).toBe(true)
    expect(ifMatchSatisfied('abc-r3', etag)).toBe(true)
    expect(ifMatchSatisfied('*', etag)).toBe(true)
    expect(ifMatchSatisfied(`  "abc-r9", ${etag} , "abc-r1"`, etag)).toBe(true)
  })

  test('is not satisfied by another revision, another document, a weak validator, or anything else', () => {
    for (const held of ['"abc-r2"', '"xyz-r3"', 'W/"abc-r3"', 'abc', '3', '**', '', ',']) {
      expect(ifMatchSatisfied(held, etag), JSON.stringify(held)).toBe(false)
    }
  })
})

describe('a JSON merge patch of a header', () => {
  const header = {
    title: 'One',
    status: 'draft',
    tags: ['a', 'b'],
    labels: { team: 'payments', tier: 'critical' },
    runbook: { applications: ['applications/checkout'], infrastructure: [] },
    x_meta: { keep: true },
  }

  test('replaces a value, merges into a block, and takes a field out with null', () => {
    expect(
      mergePatch(header, {
        title: 'Two',
        labels: { team: 'billing' },
        runbook: { infrastructure: ['infrastructure/kafka'] },
        status: null,
        milestone: 'v2',
      }),
    ).toEqual({
      title: 'Two',
      tags: ['a', 'b'],
      labels: { team: 'billing', tier: 'critical' },
      runbook: {
        applications: ['applications/checkout'],
        infrastructure: ['infrastructure/kafka'],
      },
      x_meta: { keep: true },
      milestone: 'v2',
    })
    // Neither value is changed.
    expect(header.labels).toEqual({ team: 'payments', tier: 'critical' })
    expect(header.status).toBe('draft')
  })

  test('replaces a list whole, and replaces what was not a block', () => {
    expect(mergePatch(header, { tags: ['c'] })).toMatchObject({ tags: ['c'] })
    expect(mergePatch({ a: 'text' }, { a: { b: 1 } })).toEqual({ a: { b: 1 } })
    expect(mergePatch({ a: [1, 2] }, { a: { b: 1 } })).toEqual({ a: { b: 1 } })
  })

  test('that is not a block replaces everything', () => {
    expect(mergePatch(header, null)).toBeNull()
    expect(mergePatch(header, ['a'])).toEqual(['a'])
    expect(mergePatch(header, 'text')).toBe('text')
  })

  test('merges under x_ as anywhere else', () => {
    expect(mergePatch({ x_meta: { a: [1] } }, { x_meta: { b: { c: null, d: 2 } } })).toEqual({
      x_meta: { a: [1], b: { d: 2 } },
    })
  })
})

describe('what a write of a document that exists may be sent', () => {
  test('a change note is text of 1 to 500 characters, without the spaces at its ends', () => {
    expect(changeNote.parse('  why  ')).toBe('why')
    for (const note of ['', '   ', 'x'.repeat(501), 'a\u0000b', '\ud800']) {
      expect(changeNote.safeParse(note).success, JSON.stringify(note)).toBe(false)
    }
    expect(changeNote.safeParse('x'.repeat(500)).success).toBe(true)
  })

  test('a change of the header sends a merge patch, and at least one field', () => {
    expect(updateDocumentRequest.safeParse({ header: { status: 'in-review' } }).success).toBe(true)
    expect(updateDocumentRequest.safeParse({ change_note: 'why' }).success).toBe(true)
    const empty = updateDocumentRequest.safeParse({})
    expect(empty.success).toBe(false)
    if (!empty.success)
      expect(empty.error.issues.map((issue) => issue.message)).toContainEqual(
        'changes nothing. Send header, with the fields to change, or path, to move the document',
      )
    expect(updateDocumentRequest.safeParse({ header: null }).success).toBe(false)
    expect(updateDocumentRequest.safeParse({ header: [] }).success).toBe(false)
    expect(
      updateDocumentRequest.safeParse({ where: 'applications/checkout/other.md' }).success,
    ).toBe(false)
  })

  test('a move sends a path that follows the rule of a path, alone or with a change of the header', () => {
    expect(
      updateDocumentRequest.safeParse({ path: 'applications/checkout/prd/other.md' }).success,
    ).toBe(true)
    expect(
      updateDocumentRequest.safeParse({
        path: 'applications/checkout/prd/other.md',
        header: { title: 'Other' },
        change_note: 'Moved',
      }).success,
    ).toBe(true)
    // The rule of a path, named as the patch names it: under body.path.
    const refused = updateDocumentRequest.safeParse({ path: 'checkout/other.md' })
    expect(refused.success).toBe(false)
    if (!refused.success)
      expect(refused.error.issues.map((issue) => issue.path)).toEqual([['path']])
    for (const path of ['checkout/other.md', 'applications/checkout/other.html', '/a/b.md']) {
      expect(updateDocumentRequest.safeParse({ path }).success, path).toBe(false)
    }
  })

  test('a restoring sends another path or nothing, and no other field', () => {
    expect(restoreDocumentRequest.safeParse({}).success).toBe(true)
    expect(
      restoreDocumentRequest.safeParse({ path: 'applications/checkout/prd/other.md' }).success,
    ).toBe(true)
    expect(restoreDocumentRequest.safeParse({ path: 'checkout/other.md' }).success).toBe(false)
    expect(restoreDocumentRequest.safeParse({ path: null }).success).toBe(false)
    expect(restoreDocumentRequest.safeParse({ header: {} }).success).toBe(false)
  })

  test('a path names the file a document has, or it does not: a move or a restoring keeps the file as it is', () => {
    const markdown = fileOf('applications/checkout/prd/checkout.md')
    const report = fileOf('applications/checkout/runbooks/report.csv')
    if (markdown === undefined || report === undefined) throw new Error('Not a file of a document')
    for (const what of ['move', 'restoring'] as const) {
      expect(faultsOfOtherFile('applications/checkout/prd/other.markdown', markdown, what)).toEqual(
        [],
      )
      expect(faultsOfOtherFile('applications/checkout/prd/other.md', markdown, what)).toEqual([])
      expect(faultsOfOtherFile('applications/checkout/runbooks/report.csv', report, what)).toEqual(
        [],
      )
      // Another type is refused, and the message says what to end the path with, and which of the two keeps the file: the restoring said "a move" until the review of R1.6.
      expect(faultsOfOtherFile('applications/checkout/prd/other.txt', markdown, what)).toEqual([
        {
          path: 'body.path',
          message: `names a .txt file, and the document is a .md file. ${what === 'move' ? 'A move' : 'A restoring'} keeps the file as it is: end the path in .md or .markdown`,
        },
      ])
      expect(faultsOfOtherFile('applications/checkout/runbooks/report.md', report, what)).toEqual([
        {
          path: 'body.path',
          message: `names a .md file, and the document is a .csv file. ${what === 'move' ? 'A move' : 'A restoring'} keeps the file as it is: end the path in .csv`,
        },
      ])
      expect(
        faultsOfOtherFile('applications/checkout/prd/other.html', markdown, what)[0]?.path,
      ).toBe('body.path')
    }
  })

  test('the fields of the header in the patch refuse a key called __proto__ wherever it stands, and nesting beyond what a header may hold', () => {
    for (const [patch, path] of [
      [JSON.parse('{"__proto__": "x"}'), ['__proto__']],
      [JSON.parse('{"labels": {"__proto__": "x"}}'), ['labels', '__proto__']],
      [JSON.parse('{"links": [{"__proto__": "x"}]}'), ['links', '0', '__proto__']],
    ] as [unknown, string[]][]) {
      const parsed = headerPatch.safeParse(patch)
      expect(parsed.success).toBe(false)
      if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(path)
    }
    // A look-alike is a field like any other, and so is a value under x_ that goes deep, to the limit.
    expect(headerPatch.safeParse({ constructor: 'x', labels: { prototype: 'x' } }).success).toBe(
      true,
    )
    const atLimit = JSON.parse(`{"x_a":${'{ "a": '.repeat(63)}1${'}'.repeat(63)}}`)
    expect(headerPatch.safeParse(atLimit).success).toBe(true)
  })

  test('a replacement sends the file as text, and a revert a version of 1 or more', () => {
    expect(replaceContentRequest.safeParse({ content: 'a file' }).success).toBe(true)
    expect(replaceContentRequest.safeParse({ content: '\ud800' }).success).toBe(false)
    expect(
      replaceContentRequest.safeParse({ content: 'a file', path: 'applications/checkout/x.md' })
        .success,
    ).toBe(false)
    expect(revertDocumentRequest.safeParse({ revision: 1 }).success).toBe(true)
    for (const revision of [0, -1, 1.5, '1', null]) {
      expect(revertDocumentRequest.safeParse({ revision }).success, String(revision)).toBe(false)
    }
    // The largest number a version can have is taken, and nothing above it: the store keeps it in 32 bits.
    expect(revertDocumentRequest.safeParse({ revision: MAX_REVISION }).success).toBe(true)
    for (const revision of [MAX_REVISION + 1, 3_000_000_000, Number.MAX_SAFE_INTEGER]) {
      const parsed = revertDocumentRequest.safeParse({ revision })
      expect(parsed.success, String(revision)).toBe(false)
      if (!parsed.success)
        expect(parsed.error.issues[0]?.message).toBe(
          `no version can have a number above ${MAX_REVISION}`,
        )
    }
  })
})

describe('the versions asked for', () => {
  test('take a limit between 1 and 200, read from the text of a query, and a cursor', () => {
    expect(listVersionsQuery.parse({})).toEqual({})
    expect(listVersionsQuery.parse({ limit: '2' })).toEqual({ limit: 2 })
    expect(listVersionsQuery.parse({ limit: '200', cursor: 'abc' })).toEqual({
      limit: 200,
      cursor: 'abc',
    })
    for (const query of [
      { limit: '0' },
      { limit: '201' },
      { limit: '2.5' },
      { limit: 'x' },
      { cursor: '' },
      { page: '1' },
    ]) {
      expect(listVersionsQuery.safeParse(query).success, JSON.stringify(query)).toBe(false)
    }
  })

  test('name a version by a whole number of 1 or more, read from the text of a path', () => {
    expect(revisionParameter.parse('4')).toBe(4)
    for (const written of ['0', '-1', '1.5', 'four', '']) {
      expect(revisionParameter.safeParse(written).success, JSON.stringify(written)).toBe(false)
    }
    // As high as a version can be, and no further (MAX_REVISION).
    expect(revisionParameter.parse(String(MAX_REVISION))).toBe(MAX_REVISION)
    for (const written of [String(MAX_REVISION + 1), '3000000000', '9007199254740991']) {
      expect(revisionParameter.safeParse(written).success, written).toBe(false)
    }
  })

  test('give a cursor that reads nothing into it, and read one that is theirs', () => {
    const cursor = cursorOf({ revision: 40 })
    expect(cursor).not.toContain('40')
    expect(valueInCursor(cursor)).toEqual({ revision: 40 })
    for (const other of [
      '',
      'not-a-cursor',
      '====',
      cursor.slice(0, 8),
      Buffer.from('[1]').toString('base64url'),
      Buffer.from('{"revision":"4"}').toString('base64url'),
    ]) {
      expect(
        valueInCursor(other) === undefined || typeof valueInCursor(other)?.revision,
        other,
      ).not.toBe('number')
    }
  })
})
