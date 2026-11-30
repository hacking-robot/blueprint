import { describe, expect, test } from 'bun:test'
import {
  type EffectiveHeader,
  processMarkdownHeader,
  processObjectHeader,
  readFile,
  type StoredHeader,
  sameAuthoredHeader,
  withHeaderFields,
  withoutServiceFields,
} from '../../src/markdown/header'
import { readHeaderSource } from '../../src/markdown/header/yaml'
import {
  decode,
  encode,
  fakeHeaderContext,
  MINIMAL_DOCUMENT,
  NEW_ID,
  NOW_STAMPED,
  writtenHeaderOf,
} from '../helpers/header'

/**
 * A file as the service stored it: every form a field can take, with the four
 * service fields where the service writes them, before the closing fence.
 */
const FILE = [
  '---',
  'title: "Deploy checkout"   # the title',
  'type: runbook',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  'status: draft',
  'tags:',
  '  - checkout   # the first',
  '  - deploy',
  '# what the runbook is for',
  'summary: >-',
  '  Deploy the checkout service',
  '  with its pipeline.',
  'labels:',
  '  team: payments',
  '  tier: critical',
  '',
  'runbook: {}',
  `id: ${NEW_ID}`,
  'created: 2026-11-29',
  `updated: ${NOW_STAMPED}`,
  'revision: 1',
  '---',
  '',
  '# Deploy checkout',
  '',
  'Run the pipeline, then read the report.',
].join('\n')
/** The file up to the closing fence of its header, and what follows it. */
const [HEADER_TEXT, BODY_TEXT] = FILE.split('\n---\n') as [string, string]
/** Where the body of the file starts, in bytes. */
const BODY_START = encode(`${HEADER_TEXT}\n---\n`).length

/** The file with some of its lines replaced by others, or taken out. A line set to `null` goes. */
function fileWith(...changes: [line: number, text: string | null][]): string {
  const lines: string[] = []
  FILE.split('\n').forEach((line, index) => {
    const change = changes.find(([at]) => at === index + 1)
    if (change === undefined) lines.push(line)
    else if (change[1] !== null) lines.push(change[1])
  })
  return lines.join('\n')
}

const STORED: StoredHeader = {
  id: NEW_ID,
  created: '2026-11-29',
  updated: NOW_STAMPED,
  revision: 1,
  status: 'draft',
  // The file names no author, so the service filled them in when the document was created.
  authors: ['alice'],
  aliases: [],
}

/** Writes the changed fields into the file, and fails when they cannot be. */
function written(changes: Record<string, unknown | undefined>): Uint8Array {
  const result = withHeaderFields(encode(FILE), new Map(Object.entries(changes)))
  if ('problem' in result) throw new Error(`not written: ${result.problem}`)
  return result.bytes
}

/** What the module makes of the file after a change, stamped as the service stamps it. */
async function storedAfter(changes: Record<string, unknown | undefined>) {
  const result = await processMarkdownHeader(
    written(changes),
    fakeHeaderContext({ stored: STORED }).context,
  )
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.issues)}`)
  return result
}

describe('reading a file before any rule is applied', () => {
  test('says where the status is', () => {
    const file = readFile(encode(FILE))
    expect(file?.status).toBe('draft')
    expect(file?.statusAt).toEqual({ line: 6, column: 1 })
  })

  test('gives the file without the lines of the fields the service stamps, wherever they stand', () => {
    const file = readFile(encode(FILE))
    // The four lines before the closing fence go, with a comment each may carry; nothing else changes.
    expect(decode(file?.authored ?? new Uint8Array())).toBe(
      fileWith([19, null], [20, null], [21, null], [22, null]),
    )
  })

  test('gives the file as it is when it carries none of them', () => {
    const bytes = encode(MINIMAL_DOCUMENT)
    const file = readFile(bytes)
    expect(file?.status).toBeUndefined()
    expect(file?.statusAt).toBeUndefined()
    expect(file?.authored).toBe(bytes)
  })

  test('gives no file without their lines for a header in braces, where they stand on the lines of other fields', () => {
    const body = '\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n'
    const service = `id: ${NEW_ID}, created: 2026-11-29, updated: ${NOW_STAMPED}, revision: 1`
    // On one line; and on two, where the line of the service fields holds tags as well.
    const braces = [
      `---\n{ title: "Deploy checkout", type: runbook, collection: applications/checkout, owners: [payments-platform], runbook: {}, ${service} }${body}`,
      `---\n{ title: "Deploy checkout", type: runbook, collection: applications/checkout, owners: [payments-platform], runbook: {},\n  tags: [checkout], ${service} }${body}`,
    ]
    for (const file of braces) {
      const read = readFile(encode(file))
      expect(read?.status).toBeUndefined()
      expect(read?.authored).toBeUndefined()
    }
    // A header with an explicit key writes the field on lines of its own: they are left out, as for any other.
    const explicit = `---\n? id\n: ${NEW_ID}\ntitle: "Deploy checkout"\n---\n\nBody.\n`
    expect(decode(readFile(encode(explicit))?.authored ?? new Uint8Array())).toBe(
      '---\ntitle: "Deploy checkout"\n---\n\nBody.\n',
    )
  })

  test('keeps a byte order mark and Windows line endings', () => {
    const bytes = encode(`\uFEFF${FILE.replace(/\n/g, '\r\n')}`)
    const file = readFile(bytes)
    expect(file?.statusAt).toEqual({ line: 6, column: 1 })
    const authored = decode(file?.authored ?? new Uint8Array())
    expect(authored.startsWith('\uFEFF---\r\n')).toBe(true)
    expect(authored).not.toContain('revision: 1')
    expect(authored).toContain('runbook: {}\r\n---\r\n')
  })

  test('gives what follows the header, as it is', () => {
    const bytes = encode(FILE)
    expect(readFile(bytes)?.body).toEqual(bytes.subarray(BODY_START))
    expect(decode(readFile(bytes)?.body ?? new Uint8Array())).toBe(BODY_TEXT)
  })

  test('reads a status written as an alias', () => {
    const file = [
      '---',
      'status: &state approved',
      'other: *state',
      'title: "Deploy checkout"',
      '---',
      '',
    ].join('\n')
    expect(readFile(encode(file))?.status).toBe('approved')
  })

  test('says nothing of a file whose header cannot be read', () => {
    expect(readFile(encode('# No header\n\nBody.'))).toBeUndefined()
    expect(readFile(encode('---\ntitle: "x\n---\n'))).toBeUndefined()
    // A byte that is not UTF-8 in the header.
    expect(
      readFile(new Uint8Array([...encode('---\ntitle: x\n'), 0xff, 0xfe, ...encode('---\n')])),
    ).toBeUndefined()
    expect(readFile(new Uint8Array())).toBeUndefined()
  })

  test('gives the header as its author wrote it: plain data, without the fields the service owns and before any rule', () => {
    const file = readFile(encode(FILE))
    // What the reader makes of the text: a comment is gone, a list over several lines is a list, and a folded block is one line.
    expect(file?.authoredHeader).toEqual({
      title: 'Deploy checkout',
      type: 'runbook',
      collection: 'applications/checkout',
      owners: ['payments-platform'],
      status: 'draft',
      tags: ['checkout', 'deploy'],
      summary: 'Deploy the checkout service with its pipeline.',
      labels: { team: 'payments', tier: 'critical' },
      runbook: {},
    })
    for (const field of ['id', 'created', 'updated', 'revision']) {
      expect(Object.hasOwn(file?.authoredHeader ?? {}, field), field).toBe(false)
    }
    // A file that writes a field the service owns for itself, as an author may: it is left out all the same.
    const own = readFile(
      encode(
        FILE.replace(
          'status: draft',
          'status: draft\naliases: [applications/checkout/runbooks/deploy-old.md]',
        ),
      ),
    )
    expect(Object.hasOwn(own?.authoredHeader ?? {}, 'aliases')).toBe(false)
    expect(own?.authoredHeader?.status).toBe('draft')
    // What comes from an anchor is resolved, as the module reads it.
    const anchored = readFile(
      encode(
        '---\nowners: &team [payments-platform]\nreviewers: *team\ntitle: "x"\n---\n\nBody.\n',
      ),
    )
    expect(anchored?.authoredHeader).toEqual({
      owners: ['payments-platform'],
      reviewers: ['payments-platform'],
      title: 'x',
    })
  })

  test('gives no header as its author wrote it for one that is not a block of fields, which the module refuses', () => {
    // Text, a list, and nothing at all: the module says what is wrong and where; nothing here throws.
    for (const header of ['just text', '- one\n- two', '']) {
      const read = readFile(encode(`---\n${header}\n---\n\nBody.\n`))
      expect(read, header).toBeDefined()
      expect(read?.authoredHeader, header).toBeUndefined()
    }
    expect(() => withoutServiceFields('just text')).toThrow('not a block of fields')
    expect(withoutServiceFields({ title: 'x', aliases: [], id: 'a' })).toEqual({ title: 'x' })
  })
})

describe('changing the fields of a header in its file', () => {
  test('replaces a single value on its line, and nothing else', () => {
    expect(decode(written({ title: 'Deploy checkout in Europe' }))).toBe(
      fileWith([2, 'title: Deploy checkout in Europe']),
    )
  })

  test('replaces a list written over several lines, and leaves the comment that follows it', () => {
    expect(decode(written({ tags: ['rollback', 'deploy'] }))).toBe(
      fileWith([7, 'tags:'], [8, '  - rollback'], [9, '  - deploy']),
    )
  })

  test('replaces a block, and a value written over several lines', () => {
    expect(decode(written({ labels: { team: 'payments' } }))).toBe(
      fileWith([14, 'labels:'], [15, '  team: payments'], [16, null]),
    )
    expect(decode(written({ summary: 'Short.' }))).toBe(
      fileWith([11, 'summary: Short.'], [12, null], [13, null]),
    )
  })

  test('writes a field the file does not have before the closing fence', () => {
    expect(decode(written({ milestone: 'v2.1' }))).toBe(
      fileWith([22, 'revision: 1\nmilestone: v2.1']),
    )
    expect(decode(written({ x_reviewed_by: ['alice', 'bob'] }))).toBe(
      fileWith([22, 'revision: 1\nx_reviewed_by:\n  - alice\n  - bob']),
    )
  })

  test('takes a field out of the file', () => {
    expect(decode(written({ tags: undefined }))).toBe(fileWith([7, null], [8, null], [9, null]))
    expect(decode(written({ summary: undefined }))).toBe(
      fileWith([11, null], [12, null], [13, null]),
    )
  })

  test('takes a list or a block out when it is empty, and writes an empty value under x_', () => {
    expect(decode(written({ tags: [] }))).toBe(fileWith([7, null], [8, null], [9, null]))
    expect(decode(written({ labels: {} }))).toBe(fileWith([14, null], [15, null], [16, null]))
    expect(decode(written({ x_notes: {} }))).toBe(fileWith([22, 'revision: 1\nx_notes: {}']))
  })

  test('does not write the defaults of a block: a list or a block that is empty stays out of the file', () => {
    expect(
      decode(written({ runbook: { applications: ['applications/checkout'], infrastructure: [] } })),
    ).toBe(fileWith([18, 'runbook:\n  applications:\n    - applications/checkout']))
    // The block of the document's type is required, so empty it is an empty block.
    expect(decode(written({ runbook: { applications: [], infrastructure: [] } }))).toBe(
      fileWith([18, 'runbook: {}']),
    )
    expect(decode(written({ labels: { team: 'payments' } }))).toBe(
      fileWith([14, 'labels:'], [15, '  team: payments'], [16, null]),
    )
    // Under x_ an empty value is a value.
    expect(decode(written({ x_meta: { lists: [], block: {} } }))).toBe(
      fileWith([22, 'revision: 1\nx_meta:\n  lists: []\n  block: {}']),
    )
  })

  test('changes nothing when there is nothing to change', () => {
    const bytes = encode(FILE)
    expect(withHeaderFields(bytes, new Map())).toEqual({ bytes })
    // A field the file does not have, set to an empty value, has no line to lose.
    expect(
      withHeaderFields(
        bytes,
        new Map([
          ['tags', []],
          ['milestone', undefined],
        ]),
      ),
    ).toEqual({
      bytes: encode(fileWith([7, null], [8, null], [9, null])),
    })
    expect(withHeaderFields(bytes, new Map([['milestone', []]]))).toEqual({ bytes })
  })

  test('indents a line it adds as the other fields are, and ends it as they end', () => {
    // The lines of the header, each moved two spaces in.
    const lines = FILE.split('\n')
    const indented = [
      lines[0] ?? '',
      ...lines.slice(1, 22).map((line) => (line === '' ? '' : `  ${line}`)),
      ...lines.slice(22),
    ].join('\n')
    const crlf = encode(`\uFEFF${FILE.replace(/\n/g, '\r\n')}`)
    const withIndents = withHeaderFields(encode(indented), new Map([['milestone', 'v2.1']]))
    const withCrlf = withHeaderFields(
      crlf,
      new Map<string, unknown | undefined>([
        ['title', 'Elsewhere'],
        ['tags', ['a']],
      ]),
    )
    if ('problem' in withIndents || 'problem' in withCrlf) throw new Error('not written')
    expect(decode(withIndents.bytes)).toContain(`  revision: 1\n  milestone: v2.1\n---\n`)
    expect(decode(withCrlf.bytes)).toContain('\uFEFF---\r\ntitle: Elsewhere\r\ntype: runbook\r\n')
    expect(decode(withCrlf.bytes)).toContain(
      'status: draft\r\ntags:\r\n  - a\r\n# what the runbook is for\r\n',
    )
  })

  test('leaves the body as it is, byte for byte, with bytes that are not UTF-8', () => {
    const body = new Uint8Array([...encode(BODY_TEXT), 0xff, 0xfe, 0x00, 0x0a])
    const bytes = new Uint8Array([...encode(`${HEADER_TEXT}\n---\n`), ...body])
    const result = withHeaderFields(
      bytes,
      new Map<string, unknown | undefined>([
        ['title', 'Elsewhere'],
        ['tags', ['a', 'b']],
      ]),
    )
    if ('problem' in result) throw new Error('not written')
    expect(result.bytes.subarray(result.bytes.length - body.length)).toEqual(body)
    expect(decode(result.bytes).endsWith(`\n---\n${BODY_TEXT}\uFFFD\uFFFD\u0000\n`)).toBe(true)
  })

  test('does not break an anchor that another field uses', () => {
    const anchored = [
      '---',
      'owners: &team [payments-platform]',
      'authors: *team',
      'title: "Deploy checkout"',
      'type: runbook',
      'collection: applications/checkout',
      'runbook: {}',
      '---',
      '',
    ].join('\n')
    // Taking the anchor away would leave `authors` with nothing to stand for.
    expect(withHeaderFields(encode(anchored), new Map([['owners', ['ledger']]]))).toEqual({
      problem: 'anchor',
    })
    // A field that does not define the anchor may change.
    const fine = withHeaderFields(encode(anchored), new Map([['title', 'Elsewhere']]))
    if ('problem' in fine) throw new Error('not written')
    expect(decode(fine.bytes)).toContain('title: Elsewhere\n')
    // When every field that uses the anchor changes too, nothing is left without it.
    const together = withHeaderFields(
      encode(anchored),
      new Map([
        ['owners', ['ledger']],
        ['authors', ['david']],
      ]),
    )
    expect('bytes' in together).toBe(true)
  })

  test('changes a single value of a header written as one flow collection, and nothing more', () => {
    const flow = [
      '---',
      '{ title: "Deploy checkout", type: runbook,',
      '  owners: [payments-platform], collection: applications/checkout, runbook: {},',
      `  id: ${NEW_ID}, created: 2026-11-29, updated: ${NOW_STAMPED}, revision: 1 }`,
      '---',
      '',
    ].join('\n')
    const result = withHeaderFields(encode(flow), new Map([['title', 'Elsewhere']]))
    if ('problem' in result) throw new Error('not written')
    expect(decode(result.bytes)).toContain('{ title: Elsewhere, type: runbook,\n  owners:')
    expect(withHeaderFields(encode(flow), new Map([['tags', ['a']]]))).toEqual({ problem: 'flow' })
    expect(withHeaderFields(encode(flow), new Map([['owners', ['ledger']]]))).toEqual({
      problem: 'flow',
    })
    expect(withHeaderFields(encode(flow), new Map([['owners', undefined]]))).toEqual({
      problem: 'flow',
    })
  })

  test('says nothing can be written in a file whose header cannot be read', () => {
    expect(withHeaderFields(encode('---\ntitle: "x\n---\n'), new Map([['title', 'y']]))).toEqual({
      problem: 'unreadable',
    })
  })
})

describe('a file whose header was changed, read by the module again', () => {
  test('is accepted, says the change, and keeps its body', async () => {
    const result = await storedAfter({ title: 'Deploy checkout in Europe', tags: ['rollback'] })
    expect(result.header.title).toBe('Deploy checkout in Europe')
    expect(result.header.tags).toEqual(['rollback'])
    expect(result.header.summary).toBe('Deploy the checkout service with its pipeline.')
    expect(result.header.revision).toBe(2)
    // The lines the service stamps follow the change.
    expect(decode(result.content)).toContain('title: Deploy checkout in Europe\ntype: runbook\n')
    expect(decode(result.content)).toContain(`updated: ${NOW_STAMPED}\nrevision: 2\n---\n`)
    // What follows the header is the same.
    expect(decode(result.content).endsWith(`\n---\n${BODY_TEXT}`)).toBe(true)
  })

  test('a field taken out reads as its default', async () => {
    const result = await storedAfter({ status: undefined, tags: [], labels: {} })
    expect(result.header.status).toBe('draft')
    expect(result.header.tags).toEqual([])
    expect(result.header.labels).toEqual({})
  })

  test('a field added reads as it was written', async () => {
    const result = await storedAfter({
      milestone: 'v2.1',
      links: [{ url: 'https://example.atlassian.net/browse/PAY-142', type: 'issue' }],
      x_reviewed_by: ['alice', 'bob'],
    })
    expect(result.header.milestone).toBe('v2.1')
    expect(result.header.links).toEqual([
      { url: 'https://example.atlassian.net/browse/PAY-142', type: 'issue' },
    ])
    expect((result.header as unknown as Record<string, unknown>).x_reviewed_by).toEqual([
      'alice',
      'bob',
    ])
  })
})

/** Values a patch can send, of every kind JSON has and in the forms YAML could read otherwise. */
const VALUES: unknown[] = [
  '',
  ' ',
  ' leading',
  'trailing ',
  'yes',
  'no',
  'on',
  'off',
  'null',
  '~',
  'true',
  'False',
  '2026-11-29',
  '2026-11-29T10:15:30Z',
  '1.10',
  '1e3',
  '0x1F',
  '123',
  '-5',
  '1:30',
  'a: b',
  'a #b',
  '#x',
  '- x',
  '*x',
  '&x',
  '!x',
  '%x',
  '@x',
  '`x',
  '[x]',
  '{x}',
  'x,y',
  'x\ty',
  '…',
  '-',
  '?',
  ':',
  '=',
  '<<',
  '0o7',
  '.inf',
  '.nan',
  'e\u0301',
  '欧元 💶',
  'x\ny',
  'line1\n\nline3\n',
  0,
  -0,
  1,
  1.5,
  1e21,
  1e-7,
  Number.MAX_SAFE_INTEGER,
  true,
  false,
  null,
  [],
  [[]],
  [0, 'a', null, true, { b: [1] }],
  {},
  { '': 1, 'a b': 2, '1': 3, null: 4, '~': 5, 'x/y': { z: [[[]]] } },
]

/** The header of FILE as a header sent as JSON names it. */
const HEADER = {
  title: 'Deploy checkout',
  type: 'runbook',
  collection: 'applications/checkout',
  owners: ['payments-platform'],
  status: 'draft',
  tags: ['checkout', 'deploy'],
  summary: 'Deploy the checkout service with its pipeline.',
  labels: { team: 'payments', tier: 'critical' },
  runbook: {},
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

describe('a value written into a file', () => {
  test('reads back as it was sent, of every kind and in every form YAML could take otherwise', () => {
    for (const value of VALUES) {
      const read = readHeaderSource(writtenHeaderOf(decode(written({ x_probe: value }))), 2)
      expect(read.issues, JSON.stringify(value)).toEqual([])
      // Compared as JSON: a file has no -0, and no difference between 1 and 1.0.
      expect(JSON.stringify(record(read.value)?.x_probe), JSON.stringify(value)).toBe(
        JSON.stringify(value),
      )
    }
  })

  test('is accepted by the module from a file exactly when it is from JSON', async () => {
    const fake = fakeHeaderContext({ stored: STORED })
    for (const value of VALUES) {
      const fromFile = await processMarkdownHeader(written({ x_probe: value }), fake.context)
      const fromObject = await processObjectHeader({ ...HEADER, x_probe: value }, fake.context, {
        body: encode(BODY_TEXT),
      })
      expect(fromFile.ok, JSON.stringify(value)).toBe(fromObject.ok)
      if (fromFile.ok && fromObject.ok) {
        expect(sameAuthoredHeader(fromFile.header, fromObject.header), JSON.stringify(value)).toBe(
          true,
        )
      }
    }
  })
})

describe('the authors of a document whose header names none', () => {
  const header = {
    title: 'Deploy checkout',
    type: 'runbook',
    collection: 'applications/checkout',
    owners: ['payments-platform'],
    runbook: {},
  }

  test('are the acting account when the document is created', async () => {
    const result = await processObjectHeader(header, fakeHeaderContext().context)
    expect(result.ok && result.header.authors).toEqual(['david'])
  })

  test('are kept from the document, with the writer added', async () => {
    const result = await processObjectHeader(
      header,
      fakeHeaderContext({ actor: 'bob', stored: STORED }).context,
    )
    expect(result.ok && result.header.authors).toEqual(['alice', 'bob'])
  })

  test('are not repeated when the writer is among them', async () => {
    const result = await processObjectHeader(
      header,
      fakeHeaderContext({ actor: 'alice', stored: STORED }).context,
    )
    expect(result.ok && result.header.authors).toEqual(['alice'])
  })

  test('an empty list names none', async () => {
    const result = await processObjectHeader(
      { ...header, authors: [] },
      fakeHeaderContext({ stored: STORED }).context,
    )
    expect(result.ok && result.header.authors).toEqual(['alice', 'david'])
  })

  test('the authors the header names are kept as written', async () => {
    const result = await processObjectHeader(
      { ...header, authors: ['carol'] },
      fakeHeaderContext({ actor: 'bob', stored: STORED }).context,
    )
    expect(result.ok && result.header.authors).toEqual(['carol'])
  })

  test('a document the service knows no authors of gets the writer alone', async () => {
    const { authors: _authors, ...unknown } = STORED
    const result = await processObjectHeader(
      header,
      fakeHeaderContext({ actor: 'bob', stored: unknown }).context,
    )
    expect(result.ok && result.header.authors).toEqual(['bob'])
  })
})

describe('a header sent as JSON, with the body it describes', () => {
  const header = {
    title: 'Deploy checkout',
    type: 'runbook',
    collection: 'applications/checkout',
    owners: ['payments-platform'],
    runbook: {},
  }

  test('takes its summary from the first paragraph of the body, as the header of a file does', async () => {
    const body = encode('\n# Deploy checkout\n\nRun the pipeline, then read the report.\n')
    const result = await processObjectHeader(header, fakeHeaderContext().context, { body })
    expect(result.ok && result.header.summary).toBe('Run the pipeline, then read the report.')
  })

  test('has no summary when no body is given', async () => {
    const result = await processObjectHeader(header, fakeHeaderContext().context)
    expect(result.ok && result.header.summary).toBeUndefined()
  })
})

describe('two headers and what their author wrote', () => {
  const base: EffectiveHeader = {
    schema_version: 1,
    title: 'Deploy checkout',
    type: 'runbook',
    collection: 'applications/checkout',
    owners: ['payments-platform'],
    status: 'draft',
    authors: ['alice'],
    reviewers: [],
    tags: [],
    labels: {},
    classification: 'internal',
    language: 'en',
    links: [],
    related: [],
    supersedes: [],
    id: NEW_ID,
    created: '2026-11-29',
    updated: NOW_STAMPED,
    revision: 1,
    aliases: [],
    runbook: { applications: [], infrastructure: [] },
  }

  test('are the same when only the fields the service owns differ', () => {
    expect(
      sameAuthoredHeader({ ...base }, { ...base, updated: '2026-12-01T00:00:00Z', revision: 2 }),
    ).toBe(true)
    expect(sameAuthoredHeader({ ...base }, { ...base, tags: ['a'] })).toBe(false)
    // The record of an approval is the service's once a document is approved.
    expect(
      sameAuthoredHeader(
        { ...base, status: 'approved', approved_by: 'alice', approved_at: NOW_STAMPED },
        { ...base, status: 'approved', approved_by: 'bob', approved_at: '2026-12-01T00:00:00Z' },
      ),
    ).toBe(true)
  })
})
