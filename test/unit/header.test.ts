import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { findHeader, MAX_HEADER_BYTES } from '@blueprint/schemas'
import {
  type HeaderContext,
  type HeaderIssue,
  processMarkdownHeader,
  type StoredHeader,
} from '../../src/markdown/header'
import { PARAGRAPH_WINDOW_BYTES } from '../../src/markdown/parse'
import {
  afterHeader,
  decode,
  encode,
  fakeHeaderContext,
  MINIMAL_DOCUMENT,
  NEW_ID,
  NOW_STAMPED,
  type PrdExample,
  prdExamples,
  writtenHeaderOf,
} from '../helpers/header'

const BOM = '\uFEFF'
const SERVICE_LINE = /^(id|created|updated|revision|approved_by|approved_at):.*\n/gm
const STORED: StoredHeader = {
  id: NEW_ID,
  created: '2026-11-29',
  updated: '2026-11-29T10:15:30Z',
  revision: 1,
  status: 'draft',
  aliases: [],
}
const APPROVAL = { by: 'alice', at: new Date('2026-11-20T09:12:00Z') }
/** The refusal of a key called `__proto__`, which the schema would otherwise leave out in silence. */
const NOT_KEPT =
  'is a key the service cannot keep. "__proto__" is reserved, and it would be left out in silence. Choose another name'

/** A text with CRLF line endings. */
const crlf = (text: string): string => text.replace(/\n/g, '\r\n')

/** The bytes after the header of a file: from the end of the last line of the header's text. */
function afterHeaderBytes(bytes: Uint8Array, text: string): Uint8Array {
  return bytes.subarray(encode(text.slice(0, text.length - afterHeader(text).length)).length)
}

/** Where a piece of text stands in a file: its line and its first column, both counted from 1. */
function place(text: string, needle: string): { line: number; column: number } {
  const offset = text.indexOf(needle)
  if (offset === -1) throw new Error(`"${needle}" is not in the text`)
  const before = text.slice(0, offset)
  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') }
}

/** The line and the column of a piece of text, as an issue names them. */
function points(text: string, needle: string): [number, number] {
  const where = place(text, needle)
  return [where.line, where.column]
}

/** What the service holds about the document a file describes, read from the service fields the file shows. */
function storedOf(text: string): StoredHeader {
  const field = (key: string): string | undefined =>
    new RegExp(`^${key}: (\\S+)`, 'm').exec(text)?.[1]
  const approved = text.includes('status: approved')
  return {
    id: field('id') ?? NEW_ID,
    created: field('created') ?? '2026-11-29',
    updated: field('updated') ?? NOW_STAMPED,
    revision: Number(field('revision') ?? 1),
    // An example that says the document is approved describes a document a person approved, and that is still approved.
    status: approved ? 'approved' : 'draft',
    approvedBy: field('approved_by') ?? (approved ? 'alice' : undefined),
    approvedAt: field('approved_at') ?? (approved ? '2026-11-20T09:12:00Z' : undefined),
    aliases: [],
  }
}

/** The issues of a file that is refused. Fails when it is accepted. */
async function refusals(
  text: string,
  extra: Partial<HeaderContext> = {},
  missing: { collections?: string[]; documents?: string[] } = {},
): Promise<HeaderIssue[]> {
  const fake = fakeHeaderContext(extra)
  for (const address of missing.collections ?? []) fake.missing.collections.add(address)
  for (const reference of missing.documents ?? []) fake.missing.documents.add(reference)
  const result = await processMarkdownHeader(encode(text), fake.context)
  if (result.ok) throw new Error(`accepted: ${JSON.stringify(result.header)}`)
  return result.issues
}

/** A file that passes. Fails when it is refused. */
async function accepted(text: string, extra: Partial<HeaderContext> = {}) {
  const fake = fakeHeaderContext(extra)
  const result = await processMarkdownHeader(encode(text), fake.context)
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.issues)}`)
  return {
    header: result.header,
    warnings: result.warnings,
    bytes: result.content,
    content: decode(result.content),
  }
}

/** Where each issue is, as `[line, column]`. */
const at = (issues: readonly HeaderIssue[]): (number | undefined)[][] =>
  issues.map(({ line, column }) => [line, column])

/** Each issue as `[path, line, column]`. */
const fields = (issues: readonly HeaderIssue[]): (string | number | undefined)[][] =>
  issues.map(({ path, line, column }) => [path, line, column])

describe('the three examples of prd.md, section 7.7', () => {
  const examples = prdExamples()

  test('are three, read from the document', () => {
    expect(examples.map((example) => example.name)).toEqual([
      'PRD',
      'Architecture document',
      'ADR (body follows MADR)',
    ])
  })

  /** The example as a document is created from it: the service fields are left to the service, and an approval it records is made by the person who creates it. */
  function asNew(example: PrdExample): { text: string; extra: Partial<HeaderContext> } {
    return {
      text: example.text.replace(SERVICE_LINE, ''),
      extra: { approval: example.text.includes('status: approved') ? APPROVAL : undefined },
    }
  }

  for (const example of examples) {
    describe(example.name, () => {
      test('is accepted when a document is created from it, and its body comes back as it came', async () => {
        const { text, extra } = asNew(example)
        const result = await accepted(text, extra)
        expect(afterHeader(result.content)).toBe(afterHeader(text))
        expect(result.header.revision).toBe(1)
      })

      test('is accepted as the file of the document it describes, and its body comes back as it came', async () => {
        const result = await accepted(example.text, { stored: storedOf(example.text) })
        expect(afterHeader(result.content)).toBe(afterHeader(example.text))
        expect(result.header.revision).toBe(storedOf(example.text).revision + 1)
      })

      test('is accepted with CRLF line endings and a byte order mark, and everything after the text of the header is the same bytes', async () => {
        const text = `${BOM}${crlf(example.text)}`
        const result = await accepted(text, { stored: storedOf(example.text) })
        expect(result.bytes.subarray(0, 3)).toEqual(Uint8Array.from([0xef, 0xbb, 0xbf]))
        expect(afterHeaderBytes(result.bytes, result.content)).toEqual(
          afterHeaderBytes(encode(text), text),
        )
      })
    })
  }

  // Each change turns one field of an example into an invalid one: what is said of it, what is replaced, by what, the text at which the issue points, and what does not exist.
  type Change = [string, string, string, string, { collections?: string[] }?]
  const changes: Record<string, Change[]> = {
    PRD: [
      ['the status is misspelt', 'status: in-review', 'status: appproved', 'status: appproved'],
      ['the type is unknown', 'type: prd', 'type: pdr', 'type: pdr'],
      [
        'the title is a number',
        'title: "Checkout v2: asynchronous payment reconciliation"',
        'title: 2026',
        'title: 2026',
      ],
      [
        'the collection is not an address',
        'collection: applications/checkout',
        'collection: checkout',
        'collection: checkout',
      ],
      ['there is no owner', 'owners: [payments-platform]', 'owners: []', 'owners: []'],
      ['the milestone is a number', 'milestone: "2027-Q1"', 'milestone: 1.10', 'milestone: 1.10'],
      [
        'a link has a type that is not one of the six',
        'type: repo }',
        'type: repository }',
        'type: repository',
      ],
      ['the priority is lowercase', 'priority: P1', 'priority: p1', 'priority: p1'],
      [
        'the initiative is an application',
        'initiative: initiatives/psd2',
        'initiative: applications/checkout',
        'initiative: applications/checkout',
      ],
      [
        'a field of the block is unknown',
        '  priority: P1\n',
        '  priority: P1\n  priorities: [P1]\n',
        'priorities:',
      ],
      [
        "another type's block is present",
        'related:\n',
        'adr:\n  date: 2026-11-12\nrelated:\n',
        'adr:',
      ],
      [
        'a reviewer is repeated',
        'reviewers: [alice, bob]',
        'reviewers: [alice, bob, "alice"]',
        '"alice"]',
      ],
      [
        'the block of the type is missing',
        'prd:\n  priority: P1\n  initiative: initiatives/psd2\n  applications: [applications/checkout, applications/ledger]\n  infrastructure: [infrastructure/kafka]\n  stakeholders: [finance, risk]\n',
        '',
        '',
      ],
      [
        'the summary is too long',
        '  flow so that checkout no longer blocks on gateway latency.',
        `  ${'a'.repeat(501)}.`,
        'summary: >-',
      ],
      [
        'the status is superseded and nothing replaces it',
        'status: in-review',
        'status: superseded',
        'status: superseded',
      ],
    ],
    'Architecture document': [
      ['the level is not one of the three', 'level: container', 'level: code', 'level: code'],
      [
        'a view is in capitals',
        'views: [container, runtime',
        'views: [Container, runtime',
        'Container, runtime',
      ],
      [
        'an infrastructure is an application',
        'infrastructure: [infrastructure/kafka, infrastructure/aws-eu-west-1]',
        'infrastructure: [infrastructure/kafka, applications/checkout]',
        'applications/checkout]',
      ],
      [
        'a decision is a number',
        // An absolute path, as prd.md, section 7.3, writes one.
        '- /applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
        '- 5 # the decision',
        '5 # the decision',
      ],
      [
        'a collection it names does not exist',
        'applications: [applications/checkout, applications/ledger]',
        'applications: [applications/checkout, applications/ghost]',
        'applications/ghost',
        { collections: ['applications/ghost'] },
      ],
      [
        'a field of the header is unknown',
        'classification: confidential\n',
        'classification: confidential\nstatu: approved\n',
        'statu:',
      ],
    ],
    'ADR (body follows MADR)': [
      [
        'the date has a time',
        'date: 2026-11-12',
        'date: 2026-11-12T10:00:00Z',
        'date: 2026-11-12T10',
      ],
      [
        'there is no decision maker',
        'decision_makers: [david, alice]',
        'decision_makers: []',
        'decision_makers: []',
      ],
      ['a consulted party has capitals', 'consulted: [bob]', 'consulted: [Bob]', 'Bob]'],
      ['the type is a runbook and the block an adr', 'type: adr', 'type: runbook', 'adr:'],
    ],
  }

  for (const example of examples) {
    for (const [name, from, to, pointsAt, missing] of changes[example.name] ?? []) {
      test(`${example.name}: is refused when ${name}`, async () => {
        const { text, extra } = asNew(example)
        if (!text.includes(from)) throw new Error(`"${from}" is not in the example`)
        const changed = text.replace(from, to)
        const issues = await refusals(changed, extra, missing)
        expect(issues.length).toBeGreaterThan(0)
        if (pointsAt !== '') expect(at(issues)).toContainEqual(points(changed, pointsAt))
      })
    }
  }

  test('is refused, at the line of its collection, when a document is created in an archived collection', async () => {
    const { text, extra } = asNew(examples[0] as PrdExample)
    const fake = fakeHeaderContext(extra)
    fake.archived.add('applications/checkout')
    const result = await processMarkdownHeader(encode(text), fake.context)
    expect(result).toEqual({
      ok: false,
      issues: [
        {
          path: 'collection',
          message:
            'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
          ...place(text, 'collection: applications/checkout'),
        },
      ],
    })
  })

  test('is refused at the first line of the file when the path alone places a new document in an archived collection', async () => {
    // The header names no collection: it is read from the path, and a field that is not in the file is reported at its first line.
    const text = MINIMAL_DOCUMENT.replace('collection: applications/checkout\n', '')
    const fake = fakeHeaderContext()
    fake.archived.add('applications/checkout')
    expect(await processMarkdownHeader(encode(text), fake.context)).toEqual({
      ok: false,
      issues: [
        {
          path: 'collection',
          message:
            'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
          line: 1,
          column: 1,
        },
      ],
    })
  })

  test('names the field it refuses, as the example of architecture.md, section 9 shows', async () => {
    const { text } = asNew(examples[0] as PrdExample)
    const misspelt = text.replace('status: in-review', 'status: appproved')
    expect(await refusals(misspelt)).toEqual([
      {
        path: 'status',
        message:
          'must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated',
        line: place(misspelt, 'status: appproved').line,
        column: place(misspelt, 'status: appproved').column,
      },
    ])
    const nested = text.replace('priority: P1', 'priority: p1')
    expect(await refusals(nested)).toEqual([
      {
        path: 'prd.priority',
        message: 'must be one of: P0, P1, P2, P3',
        line: place(nested, 'priority: p1').line,
        column: place(nested, 'priority: p1').column,
      },
    ])
  })
})

describe('stamping the service fields into a file', () => {
  const stamped = [
    `id: ${NEW_ID}`,
    'created: 2026-11-29',
    `updated: ${NOW_STAMPED}`,
    'revision: 1',
    '',
  ]

  test('adds a line for each one the file lacks, before the closing fence and in a fixed order', async () => {
    const result = await accepted(MINIMAL_DOCUMENT)
    expect(writtenHeaderOf(result.content).split('\n').slice(-5)).toEqual(stamped)
  })

  test('keeps a line of authors that is empty, which names no author, and reads the file back as the header that was meant', async () => {
    // Found while the page on the header of the guide was written (R1.D3). The validator
    // fills the authors in when a header names none or an empty list, and the check that
    // the file reads back took the empty list for the authors: every such write was
    // refused as a fault of the module, and answered 500.
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      'owners: [payments-platform]\nauthors: []\n',
    )
    const result = await accepted(text)
    expect(result.header.authors).toEqual(['david'])
    // The line stays as its author wrote it; the service writes only its own fields.
    expect(writtenHeaderOf(result.content)).toContain('authors: []')
    // The same on a write that changes a document which exists, whose authors are kept.
    const stored = storedOf(decode(result.bytes))
    const changed = await accepted(text.replace('read its report.', 'read its report twice.'), {
      stored,
    })
    expect(changed.header.authors).toEqual(['david'])
  })

  test('gives the body back byte for byte', async () => {
    const result = await accepted(MINIMAL_DOCUMENT)
    expect(afterHeaderBytes(result.bytes, result.content)).toEqual(
      afterHeaderBytes(encode(MINIMAL_DOCUMENT), MINIMAL_DOCUMENT),
    )
  })

  test('keeps the line endings of the file for the lines it adds, and the rest of the bytes', async () => {
    const text = crlf(MINIMAL_DOCUMENT)
    const result = await accepted(text)
    expect(writtenHeaderOf(result.content).split('\r\n').slice(-5)).toEqual(stamped)
    expect(afterHeaderBytes(result.bytes, result.content)).toEqual(
      afterHeaderBytes(encode(text), text),
    )
  })

  test('keeps a byte order mark', async () => {
    const result = await accepted(`${BOM}${MINIMAL_DOCUMENT}`)
    expect(result.bytes.subarray(0, 3)).toEqual(Uint8Array.from([0xef, 0xbb, 0xbf]))
  })

  test('replaces a value where it stands, and keeps what else is on its line', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      `owners: [payments-platform]\nid: ${NEW_ID}   # stamped by the service\ncreated: 2026-11-20   # stamped by the service\nupdated: 2026-11-29T10:15:30Z   # stamped by the service\nrevision: 3   # stamped by the service\n`,
    )
    const result = await accepted(text, {
      stored: { ...STORED, created: '2026-11-20', revision: 3 },
    })
    expect(writtenHeaderOf(result.content).split('\n').slice(-5)).toEqual([
      `id: ${NEW_ID}   # stamped by the service`,
      'created: 2026-11-20   # stamped by the service',
      `updated: ${NOW_STAMPED}   # stamped by the service`,
      'revision: 4   # stamped by the service',
      '',
    ])
  })

  test('writes a quoted value as plain text', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      `owners: [payments-platform]\nid: "${NEW_ID}"\ncreated: "2026-11-29"\nupdated: "2026-11-29T10:15:30Z"\nrevision: 3\n`,
    )
    const result = await accepted(text, { stored: { ...STORED, revision: 3 } })
    expect(writtenHeaderOf(result.content).split('\n').slice(-5)).toEqual(
      stamped.map((line) => line.replace('revision: 1', 'revision: 4')),
    )
  })

  test('writes the approval when a person approves in this write', async () => {
    const approved = MINIMAL_DOCUMENT.replace('type: runbook', 'status: approved\ntype: runbook')
    const result = await accepted(approved, {
      approval: { by: 'alice', at: new Date('2026-11-29T14:30:00.500Z') },
    })
    expect(writtenHeaderOf(result.content)).toContain(
      `approved_by: alice\napproved_at: ${NOW_STAMPED}\n`,
    )
    expect(result.header).toMatchObject({ approved_by: 'alice', approved_at: NOW_STAMPED })
  })

  test('writes nothing about approval while the document was never approved', async () => {
    const result = await accepted(MINIMAL_DOCUMENT)
    expect(writtenHeaderOf(result.content)).not.toContain('approved_')
    expect(result.header.approved_by).toBeUndefined()
  })

  test('changes nothing else when the file already holds the service fields', async () => {
    const first = await accepted(MINIMAL_DOCUMENT)
    const again = await accepted(first.content, { stored: { ...STORED, updated: NOW_STAMPED } })
    expect(afterHeader(again.content)).toBe(afterHeader(first.content))
    expect(writtenHeaderOf(again.content)).toContain('revision: 2')
    expect(writtenHeaderOf(again.content).replace('revision: 2', 'revision: 1')).toBe(
      writtenHeaderOf(first.content),
    )
  })

  test('accepts spaces after the fences and a file that ends with the closing fence', async () => {
    const text = MINIMAL_DOCUMENT.replace(/^---\n/, '--- \n').replace(/\n---\n[\s\S]*$/, '\n---  ')
    const result = await accepted(text)
    expect(result.content.startsWith('--- \n')).toBe(true)
    expect(result.content.endsWith('\n---  ')).toBe(true)
  })

  test('indents the lines it adds like the other fields of a header whose lines are indented', async () => {
    // Before the fix, a line was added at the left margin of such a header, which could not be read back, and the module threw.
    const text = [
      '---',
      '  title: "Reconcile payments"',
      '  type: runbook',
      '  runbook: {}',
      '  collection: applications/checkout',
      '  owners: [payments-platform]',
      '---',
      '',
      '# Reconcile payments',
      '',
      'Run the reconciliation job and read its report.',
    ].join('\n')
    const result = await accepted(text)
    expect(writtenHeaderOf(result.content).split('\n').slice(-5)).toEqual([
      ...stamped.slice(0, -1).map((line) => `  ${line}`),
      '',
    ])
    expect(afterHeaderBytes(result.bytes, result.content)).toEqual(
      afterHeaderBytes(encode(text), text),
    )
  })

  test('refuses a header written as one flow collection when a service field is missing, and says why', async () => {
    // Before the fix, the module threw on this header.
    const fields =
      'title: "Reconcile payments", type: runbook, runbook: {}, collection: applications/checkout, owners: [payments-platform]'
    for (const text of [
      `---\n{${fields}}\n---\nBody.\n`,
      `---\n{\n  title: "Reconcile payments",\n  type: runbook,\n  runbook: {},\n  collection: applications/checkout,\n  owners: [payments-platform]\n}\n---\nBody.\n`,
    ]) {
      expect(await refusals(text)).toEqual([
        {
          path: 'header',
          message:
            'is written as one flow collection, { … }, and the service cannot add its own fields to it. Write each field as a line of its own: key: value',
          line: 1,
          column: 1,
        },
      ])
    }
  })

  test('still writes into a flow collection that holds every field this write stamps', async () => {
    // The two fields of an approval are not stamped while the document was never approved, so they may be missing.
    const text = `---\n{title: "Reconcile payments", type: runbook, runbook: {}, collection: applications/checkout, owners: [payments-platform], id: ${NEW_ID}, created: 2026-11-29, updated: 2026-11-29T10:15:30Z, revision: 1}\n---\nBody.\n`
    const result = await accepted(text, { stored: STORED })
    expect(writtenHeaderOf(result.content)).toContain(`updated: ${NOW_STAMPED}`)
    expect(writtenHeaderOf(result.content)).toContain('revision: 2')
  })

  test('refuses a flow collection when a person approves, since the two fields of the approval are missing', async () => {
    const text = `---\n{title: "Reconcile payments", type: runbook, status: approved, runbook: {}, collection: applications/checkout, owners: [payments-platform], id: ${NEW_ID}, created: 2026-11-29, updated: 2026-11-29T10:15:30Z, revision: 1}\n---\nBody.\n`
    const issues = await refusals(text, {
      stored: STORED,
      approval: { by: 'alice', at: new Date('2026-11-29T14:30:00Z') },
    })
    expect(issues.map(({ message }) => message)).toContain(
      'is written as one flow collection, { … }, and the service cannot add its own fields to it. Write each field as a line of its own: key: value',
    )
  })

  test('refuses a header whose keys are explicit when a service field is missing', async () => {
    const text =
      '---\n? title\n: "Reconcile payments"\ntype: runbook\nrunbook: {}\ncollection: applications/checkout\nowners: [payments-platform]\n---\n'
    const issues = await refusals(text)
    expect(issues.map(({ message }) => message)).toContain(
      'does not write each field as a plain `key: value` line, and the service cannot add its own fields after them. Write each field as a line of its own: key: value',
    )
  })
})

describe('where an issue says it is', () => {
  const withLine = (line: string): string =>
    MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      `owners: [payments-platform]\n${line}\n`,
    )

  test('is the line of the field and its first column', async () => {
    const text = MINIMAL_DOCUMENT.replace('type: runbook', 'type: runbookk')
    expect(fields(await refusals(text))).toEqual([['type', ...points(text, 'type: runbookk')]])
  })

  test('is where an item of a list stands', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]',
      'owners: [payments-platform, David]',
    )
    expect(fields(await refusals(text))).toEqual([['owners.1', ...points(text, 'David')]])
  })

  test('is where an item of a list in a block stands, indentation included', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'runbook: {}',
      'runbook:\n  applications: [infrastructure/kafka]',
    )
    expect(fields(await refusals(text))).toEqual([
      ['runbook.applications.0', ...points(text, 'infrastructure/kafka')],
    ])
  })

  test('is the line of a label', async () => {
    const text = withLine('labels: { team: "a b" }')
    // The issue is at the label itself, not at the line of the field.
    expect(fields(await refusals(text))).toEqual([['labels.team', ...points(text, 'team:')]])
  })

  test('is where a key called __proto__ stands, wherever a header has a block of fields', async () => {
    // Found in the review of R1.3. The schema left such a key out without a word, so the file was accepted without it.
    const text = withLine(
      [
        '__proto__: the-top',
        'labels:',
        '  __proto__: a-label',
        'links:',
        '  - url: https://example.org',
        '    __proto__: a-link',
      ].join('\n'),
    ).replace('runbook: {}', 'runbook:\n  __proto__: a-block')
    const issues = await refusals(text)
    // At the top, in a block, under labels and in a link: all in one round, each where it stands.
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      ['runbook.__proto__', NOT_KEPT],
      ['__proto__', NOT_KEPT],
      ['labels.__proto__', NOT_KEPT],
      ['links.0.__proto__', NOT_KEPT],
    ])
    expect(at(issues)).toEqual([
      points(text, '__proto__: a-block'),
      points(text, '__proto__: the-top'),
      points(text, '__proto__: a-label'),
      points(text, '__proto__: a-link'),
    ])
    // The rest of the header is still read in that round.
    const misspelt = text.replace(
      'owners: [payments-platform]',
      'owners: [payments-platform]\nstatu: draft',
    )
    expect((await refusals(misspelt)).map(({ path }) => path)).toEqual([
      'runbook.__proto__',
      'statu',
      '__proto__',
      'labels.__proto__',
      'links.0.__proto__',
    ])
    // The object of the test is what it was: the key replaced no prototype.
    expect(({} as { theTop?: unknown }).theTop).toBeUndefined()
  })

  test('is the field that holds a text the service cannot store, wherever a header holds one', async () => {
    // Found in the review of R1.4. The YAML reader keeps a null character and half of a surrogate pair, and nothing refused them: the first write then failed in the store, with a 500.
    const HALF = 'is not text the service can keep as it was sent: a character is half of a pair'
    const KEY =
      'has a key with a null character or half of a surrogate pair, which cannot be stored'
    const text = MINIMAL_DOCUMENT.replace(
      'title: "Reconcile payments"',
      'title: "Reconcile \\0 payments"',
    ).replace(
      'owners: [payments-platform]\n',
      [
        'owners: [payments-platform]',
        'summary: "Half of a pair: \\ud800"',
        'links:',
        '  - url: https://example.org',
        '    title: "a\\0b"',
        'related: ["a\\ud800b.md"]',
        'x_notes:',
        '  "k\\0ey": "a\\ud800b"',
        '',
      ].join('\n'),
    )
    const issues = await refusals(text)
    // In a field, in the title of a link, in a reference, under x_ as a value and as a key: all in one round, from the first line to the last.
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      ['title', 'has a null character, which cannot be stored'],
      ['summary', HALF],
      ['links.0.title', 'has a null character, which cannot be stored'],
      ['related.0', HALF],
      ['x_notes', KEY],
      ['x_notes.k\u0000ey', HALF],
    ])
    expect(at(issues)).toEqual([
      points(text, 'title:'),
      points(text, 'summary:'),
      points(text, 'title: "a'),
      // An item of a list is where the item stands, and a key in double quotes where the quotes start.
      points(text, '"a\\ud800b.md"'),
      points(text, 'x_notes:'),
      points(text, '"k\\0ey":'),
    ])
    // Like every rule that spans fields, this one runs once the schema has passed: a misspelt field is reported in its round, and these in the next.
    expect(
      (
        await refusals(
          text.replace('owners: [payments-platform]', 'owners: [payments-platform]\nstatu: draft'),
        )
      ).map(({ path }) => path),
    ).toEqual(['statu'])
    // A null character written as a byte in the file, not as an escape, is refused the same way.
    expect(
      fields(
        await refusals(MINIMAL_DOCUMENT.replace('Reconcile payments', 'Reconcile \u0000 payments')),
      ),
    ).toEqual([['title', ...points(MINIMAL_DOCUMENT, 'title:')]])
    // A whole pair, such as an emoji, is text like any other.
    const emoji = MINIMAL_DOCUMENT.replace('Reconcile payments', 'Reconcile 💶 payments')
    expect((await accepted(emoji)).header.title).toBe('Reconcile 💶 payments')
  })

  test('is the first line of the file for a field that is missing', async () => {
    const noOwners = MINIMAL_DOCUMENT.replace('owners: [payments-platform]\n', '')
    expect(fields(await refusals(noOwners))).toEqual([['owners', 1, 1]])
    const noBlock = MINIMAL_DOCUMENT.replace('runbook: {}\n', '')
    expect(fields(await refusals(noBlock))).toEqual([['runbook', 1, 1]])
  })

  test('is where the YAML reader stopped, in the field it was reading', async () => {
    const text = withLine('summary: "unterminated')
    const issues = await refusals(text)
    // The reader gives up at the end of the header, which is where the closing fence stands.
    expect(fields(issues)).toEqual([['summary', ...points(text, '---\n\n# Reconcile payments')]])
    expect(issues[0]?.message).toContain('Missing closing "quote')
  })

  test('is the line of the second key when a key appears twice', async () => {
    const text = withLine('status: in-review\nstatus: draft')
    const issues = await refusals(text)
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      ['status', 'appears more than once. A field may appear once in the header'],
    ])
    expect(at(issues)).toEqual([points(text, 'status: draft')])
  })

  test('lists the issues from the first line of the file to the last', async () => {
    const text = MINIMAL_DOCUMENT.replace('type: runbook', 'statu: 1\ntype: runbookk').replace(
      'owners: [payments-platform]',
      'owners: []',
    )
    expect(at(await refusals(text))).toEqual([
      points(text, 'statu:'),
      points(text, 'type: runbookk'),
      points(text, 'owners: []'),
    ])
  })
})

describe('a service field the service could not write into', () => {
  const forms: [string, string][] = [
    ['a value over two lines', 'updated: 2026-11-29T10:15:30Z\n  and more'],
    ['a block scalar', 'updated: |-\n  2026-11-29T10:15:30Z'],
    ['a list', 'updated: [2026-11-29T10:15:30Z]'],
    ['a block', 'updated:\n  at: 2026-11-29T10:15:30Z'],
    ['an anchored value', 'updated: &u 2026-11-29T10:15:30Z'],
    ['an alias', 'x_a: &u 2026-11-29T10:15:30Z\nupdated: *u'],
    ['an explicit key', '? updated\n: 2026-11-29T10:15:30Z'],
  ]
  for (const [name, form] of forms) {
    test(`refuses ${name}`, async () => {
      const text = MINIMAL_DOCUMENT.replace(
        'owners: [payments-platform]\n',
        `owners: [payments-platform]\n${form}\n`,
      )
      const issues = await refusals(text, { stored: STORED })
      const issue = issues.find(({ path }) => path === 'updated')
      expect(issue?.message.startsWith('cannot be written by the service')).toBe(true)
      expect(issue && [issue.line, issue.column]).toEqual(points(text, 'updated'))
    })
  }
})

describe('the YAML of a header', () => {
  const body = '\n# Title\n\nText.\n'
  /** A header text with the lines it needs, followed by whatever the test adds. */
  const header = (lines: string[]): string =>
    [
      '---',
      'title: "Outbox"',
      'type: runbook',
      'runbook: {}',
      'collection: applications/checkout',
      'owners: [ops]',
      ...lines,
      '---',
      body,
    ].join('\n')

  test('reads a header that is empty as one that is missing everything', async () => {
    expect((await refusals(`---\n---${body}`))[0]).toMatchObject({
      path: 'header',
      line: 1,
      column: 1,
      message: expect.stringMatching(/^is empty\. A header needs/),
    })
  })

  test('refuses a header that is a list or a single value', async () => {
    expect((await refusals(`---\n- title: a\n---${body}`))[0]?.message).toBe(
      'is not a block of `key: value` lines',
    )
    expect((await refusals(`---\ntitle\n---${body}`))[0]?.message).toBe(
      'is not a block of `key: value` lines',
    )
  })

  test('refuses a tag, which could give a value the service cannot store', async () => {
    const text = MINIMAL_DOCUMENT.replace('type: runbook', 'type: !!str runbook')
    const issues = await refusals(text)
    expect(issues.map(({ path }) => path)).toEqual(['type'])
    expect(issues[0]?.message).toContain('tags are not supported')
    expect(at(issues)).toEqual([points(text, 'runbook')])
  })

  test('refuses an alias whose anchor is never set, where it stands', async () => {
    const text = MINIMAL_DOCUMENT.replace('owners: [payments-platform]', 'owners: *people')
    const issues = await refusals(text)
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      ['owners', 'is an alias to "*people", and no anchor of that name is set before it'],
    ])
    expect(at(issues)).toEqual([points(text, '*people')])
  })

  test('refuses aliases that expand too far', async () => {
    const bomb = ['a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]']
    for (const [name, previous] of [
      ['b', 'a'],
      ['c', 'b'],
      ['d', 'c'],
      ['e', 'd'],
    ] as const) {
      bomb.push(
        `${name}: &${name} [${Array.from({ length: 10 }, () => `*${previous}`).join(', ')}]`,
      )
    }
    bomb.push(`f: [${Array.from({ length: 10 }, () => '*e').join(', ')}]`)
    const issues = await refusals(header(bomb))
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      [
        'header',
        'follows its aliases more than 100 times. Anchors and aliases are allowed, but not to that extent',
      ],
    ])
  })

  test('refuses a key that is a list or a block', async () => {
    const issues = await refusals(`---\n? [a, b]\n: c\n---${body}`)
    expect(issues.map(({ message }) => message)).toEqual([
      'has a key that is not a single value. Each field of the header is one `key: value` line',
    ])
  })

  test('refuses a structure nested deeper than 64 levels, under an x_ key', async () => {
    const issues = await refusals(header([`x_deep: ${'['.repeat(70)}${']'.repeat(70)}`]))
    expect(issues).toHaveLength(1)
    expect(issues[0]?.path.split('.')).toHaveLength(65)
  })

  test('takes anchors and aliases for the other fields', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]',
      'owners: &people [payments-platform]\nreviewers: *people',
    )
    expect((await accepted(text)).header.reviewers).toEqual(['payments-platform'])
  })

  test('reads dates, and words like yes and no, as text', async () => {
    const header_ = (await accepted(header(['milestone: "2027-Q1"', 'labels: { no: "on" }'])))
      .header
    expect([header_.milestone, header_.labels]).toEqual(['2027-Q1', { no: 'on' }])
  })

  test('refuses a value under an x_ key that is not a finite number', async () => {
    const text = header(['x_score: .inf'])
    expect(fields(await refusals(text))).toEqual([['x_score', ...points(text, 'x_score:')]])
  })

  test('refuses bytes that are not UTF-8 in the header, naming the line', async () => {
    const bytes = new Uint8Array([...encode('---\ntitle: "Caf'), 0xe9, ...encode('"\n---\n')])
    const result = await processMarkdownHeader(bytes, fakeHeaderContext().context)
    expect(result.ok ? [] : at(result.issues)).toEqual([[2, 1]])
  })

  test('passes bytes that are not UTF-8 in the body through', async () => {
    const garbage = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0x0a])
    const text = MINIMAL_DOCUMENT.replace('\n# Reconcile payments\n', '\n')
    const result = await processMarkdownHeader(
      new Uint8Array([...encode(text), ...garbage]),
      fakeHeaderContext().context,
    )
    if (!result.ok) throw new Error(JSON.stringify(result.issues))
    expect(result.content.subarray(result.content.length - garbage.length)).toEqual(garbage)
  })

  test('keeps a character outside the Basic Multilingual Plane and finds the fields after it', async () => {
    const text = MINIMAL_DOCUMENT.replace('"Reconcile payments"', '"Reconcile 😀 payments"')
    expect((await accepted(text)).header.title).toBe('Reconcile 😀 payments')
    const wrong = text.replace('[payments-platform]', '[David]')
    expect(at(await refusals(wrong))).toEqual([points(wrong, 'David')])
  })

  test('refuses a file that starts a header and never closes it, and one without a header', async () => {
    expect((await refusals(`---\ntitle: a\n${body}`))[0]).toMatchObject({
      line: 1,
      column: 1,
      message: expect.stringMatching(/^is not closed/),
    })
    expect((await refusals(`# Title\n${body}`))[0]).toMatchObject({
      line: 1,
      column: 1,
      message: expect.stringMatching(/^is missing/),
    })
  })

  test('refuses the marker that ends a document of YAML on a line of its own, at that line', async () => {
    // Found in the second review of R1.D3. The reader of YAML reports nothing when nothing but
    // comments and blank lines follow `...`: the fields the service stamps were written after
    // it, and the file did not read back, so every such write was a 500.
    const message =
      'holds `...` on a line of its own, and `...` ends a YAML document. A header is one document, closed by ---: take the line out'
    const text = header(['...'])
    expect(await refusals(text)).toEqual([{ path: 'header', message, ...place(text, '...\n') }])
    // With a comment after it, with a tab after it, and in a file with the line endings of Windows.
    for (const marked of [header(['... # done']), header(['...\t']), crlf(header(['...']))]) {
      expect(fields(await refusals(marked))).toEqual([['header', ...points(marked, '...')]])
    }
    // With words after the marker the reader of YAML refuses as well, and both are said, in file order.
    const words = header(['...', 'x_note: after'])
    expect(fields(await refusals(words))).toEqual([
      ['header', ...points(words, '...\n')],
      ['header', ...points(words, 'x_note: after')],
    ])
    // Three dots as a value, in quotes, in a block scalar or as a key under x_ are text.
    for (const lines of [
      ['summary: ...'],
      ['summary: "..."'],
      ['x_block: |-\n  ...'],
      ['x_o:\n  ...: dots'],
    ]) {
      expect((await accepted(header(lines))).content, JSON.stringify(lines)).toContain('...')
    }
  })

  test('refuses a file whose first line ends with a lone carriage return', async () => {
    expect((await refusals('---\rtitle: a\r---\r\r# Title\r'))[0]).toEqual({
      path: 'header',
      message:
        'starts with a line that ends with a lone carriage return. Line endings must be LF or CRLF',
      line: 1,
      column: 1,
    })
  })

  test('files an error inside an item of a list under that item', async () => {
    const issues = await refusals(header(['related:\n  - "unterminated']))
    expect(issues.map(({ path }) => path)).toEqual(['related.0'])
    expect(issues[0]?.message).toContain('Missing closing "quote')
  })

  test('names a tag of another kind as it is written', async () => {
    const issues = await refusals(header(['x_note: !mytag a note']))
    expect(issues.map(({ message }) => message)).toEqual([
      'uses the YAML tag !mytag, and tags are not supported in the header. Write the value as plain YAML',
    ])
  })

  test('says plainly that a header nested too deeply cannot be read, in little time', async () => {
    const started = Date.now()
    const issues = await refusals(header(['{'.repeat(60_000)]))
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      ['header', 'is nested too deeply to be read'],
    ])
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  // Two shapes that took seconds before the review of R1.2: each alias made the reader walk the whole header again, and each error of the reader looked at every field. A header may take 64 KiB.
  const head = [
    '---',
    'title: "Reconcile payments"',
    'type: runbook',
    'runbook: {}',
    'collection: applications/checkout',
    'owners: [payments-platform]',
  ]

  /** A file whose header holds `line` as often as fits in 64 KiB after `lines`, closed and followed by a body. */
  function filled(lines: string[], line: string): string {
    const start = [...head, ...lines].join('\n')
    const room = MAX_HEADER_BYTES - encode(start).length - '\n---\n'.length
    const times = Math.floor(room / (encode(line).length + 1))
    return `${start}\n${Array.from({ length: times }, () => line).join('\n')}\n---\n\nBody.\n`
  }

  test('answers a header of nine thousand aliases in little time', async () => {
    // It took 2.0 s before the fix.
    const text = filled(['x_a: &a [1, 2, 3]', 'x_list:'], '  - *a')
    expect('problem' in findHeader(encode(text))).toBe(false)
    const started = Date.now()
    const issues = await refusals(text)
    expect(issues.map(({ message }) => message)).toContain(
      'follows its aliases more than 100 times. Anchors and aliases are allowed, but not to that extent',
    )
    expect(Date.now() - started).toBeLessThan(500)
  })

  test('answers a header with an error on every line in little time', async () => {
    // Each line holds a dot, which the reader reports twice. It took 4.7 s before the fix; the first call is the slowest.
    const text = filled([], '.')
    expect('problem' in findHeader(encode(text))).toBe(false)
    const started = Date.now()
    const issues = await refusals(text)
    expect(issues).toHaveLength(101)
    expect(issues[0]?.message).toBe('Implicit map keys need to be followed by map values')
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  test('lists a hundred issues at most, in the order of the file, and says how many are left out', async () => {
    const keys = Array.from({ length: 150 }, () => 'k000: 1')
    const issues = await refusals(header(keys))
    expect(issues).toHaveLength(101)
    // The first key is repeated 149 times: each of those is an issue, and they come in the order of the lines.
    expect(issues.slice(0, 100).map(({ path }) => path)).toEqual(
      Array.from({ length: 100 }, () => 'k000'),
    )
    expect(issues[0]?.line).toBe(8)
    expect(issues[99]?.line).toBe(107)
    expect(issues[100]).toEqual({
      path: 'header',
      message: 'has 49 more issues that are not listed. Correct the ones above and write again',
    })
  })

  test('refuses a label with an empty value, wherever it stands, instead of failing', async () => {
    // Before the fix, each of these threw.
    for (const [lines, at] of [
      [['labels: { team: ~ }'], 'team:'],
      [['labels:', '  team:'], 'team:'],
    ] as const) {
      const text = header([...lines])
      expect(
        (await refusals(text)).map(({ path, message, line, column }) => [
          path,
          line,
          column,
          message,
        ]),
      ).toEqual([
        ['labels.team', ...points(text, at), 'is empty. Leave the line out, or give it a value'],
      ])
    }
    // Given a list, the record speaks of the list as a whole, whatever the list holds.
    for (const lines of [['labels: [a, ~]'], ['labels:', '  - team', '  -']]) {
      expect((await refusals(header(lines))).map(({ message }) => message)).toEqual([
        'is a list, and this field is a block of `key: value` lines',
      ])
    }
  })

  test('refuses a tag on a key, as on a value', async () => {
    // Before the fix, a tagged key was taken, and one with a tag the reader knows made it print a warning.
    const text = MINIMAL_DOCUMENT.replace(
      'title: "Reconcile payments"',
      '!!str title: "Reconcile payments"',
    )
    const issues = await refusals(text)
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      [
        'header',
        'uses the YAML tag !!str on a key, and tags are not supported in the header. Write the key as plain YAML',
      ],
    ])
    expect(at(issues)).toEqual([points(text, 'title:')])
    expect(
      (await refusals(header(['x_m: {!mytag k: v}']))).map(({ path, message }) => [path, message]),
    ).toEqual([
      [
        'x_m',
        'uses the YAML tag !mytag on a key, and tags are not supported in the header. Write the key as plain YAML',
      ],
    ])
  })

  test('refuses a key that is not text under x_, since plain data would change it', async () => {
    const text = header(['x_m: {1: a, ~: d, "1.0": kept}'])
    expect(
      (await refusals(text)).map(({ path, message, line, column }) => [
        path,
        line,
        column,
        message,
      ]),
    ).toEqual([
      [
        'x_m',
        ...points(text, '1: a'),
        'has the key "1", and a key under x_ must be text. Write it in quotes',
      ],
      [
        'x_m',
        ...points(text, '~: d'),
        'has an empty key, and a key under x_ must be text. Write it in quotes',
      ],
    ])
  })

  test('refuses a whole number too large to be kept exactly under x_', async () => {
    const text = header(['x_big: 9223372036854775807', 'x_ok: 9007199254740991'])
    expect((await refusals(text)).map(({ path, message }) => [path, message])).toEqual([
      ['x_big', 'is a whole number too large to be kept exactly. Write it in quotes, as text'],
    ])
  })

  test('refuses a line of the header that ends with a lone carriage return, naming the line', async () => {
    // The reader of YAML takes such a return for no line ending, and used to report the lines as errors of its own.
    expect(await refusals('---\ntitle: a\ntype: runbook\r---\r\rBody\r')).toEqual([
      {
        path: 'header',
        message:
          'has a line that ends with a lone carriage return. Line endings must be LF or CRLF',
        line: 3,
        column: 1,
      },
    ])
  })

  test('gives a key of one letter no suggestion, since anything is within two changes of it', async () => {
    expect(
      (await refusals(header(['a: 1', 'x: 1']))).map(({ path, message }) => [path, message]),
    ).toEqual([
      ['a', 'is not a field of the header. A key that starts with x_ is kept as it is'],
      ['x', 'is not a field of the header. A key that starts with x_ is kept as it is'],
    ])
  })

  test('tells an alias whose anchor is set after it from one whose anchor is set before it', async () => {
    expect(
      (await refusals(header(['x_list: [*a]', 'x_anchor: &a 1']))).map(({ message }) => message),
    ).toEqual(['is an alias to "*a", and no anchor of that name is set before it'])
    expect((await accepted(header(['x_anchor: &a 1', 'x_list: [*a]']))).header).toMatchObject({
      x_anchor: 1,
      x_list: [1],
    })
  })
})

describe('a file with a header larger than 64 KiB', () => {
  test('is refused before its header is read', async () => {
    const filler = `labels: { ${Array.from({ length: 700 }, (_, i) => `k${i}: "${'v'.repeat(120)}"`).join(', ')} }`
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]',
      `owners: [payments-platform]\n${filler}`,
    )
    expect((await refusals(text))[0]).toMatchObject({
      path: 'header',
      line: 1,
      column: 1,
      message: 'is larger than the 64 KiB a header may take',
    })
  })
})

describe('the summary of a document whose header has none', () => {
  test('is the first paragraph of its body, as plain text', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      '# Reconcile payments\n\nRun the reconciliation job and read its report.',
      '# Reconcile payments\n\nRun the **reconciliation** job, [read its report](https://example.org),\nand tell the team.\n\nLater text.',
    )
    const result = await accepted(text)
    expect(result.header.summary).toBe(
      'Run the reconciliation job, read its report, and tell the team.',
    )
    // It is not written into the file.
    expect(writtenHeaderOf(result.content)).not.toContain('summary')
  })

  test('stays what the header says', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      'owners: [payments-platform]\nsummary: Written by hand\n',
    )
    expect((await accepted(text)).header.summary).toBe('Written by hand')
  })

  test('is left out when the body starts with something that is not a paragraph for 8 KiB', async () => {
    const code = ['```python', ...Array.from({ length: 1700 }, () => 'x = 1'), '```', '', ''].join(
      '\n',
    )
    expect(code.length).toBeGreaterThan(PARAGRAPH_WINDOW_BYTES)
    const result = await accepted(
      MINIMAL_DOCUMENT.replace('# Reconcile payments', `${code}# Reconcile payments`),
    )
    expect(result.header.summary).toBeUndefined()
  })

  test('is left out for a body with no paragraph at all', async () => {
    const result = await accepted(
      '---\ntitle: "Outbox"\ntype: runbook\nrunbook: {}\ncollection: applications/checkout\nowners: [a]\n---\n# Only a heading\n',
    )
    expect(result.header.summary).toBeUndefined()
  })
})

describe('a reference in a file', () => {
  test('that names a document which does not exist is a warning with its place', async () => {
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      'owners: [payments-platform]\nrelated:\n  - ../architecture.md\n  - ./deploy.md\n',
    )
    const fake = fakeHeaderContext()
    fake.missing.documents.add('applications/checkout/architecture.md')
    fake.missing.documents.add('applications/checkout/prd/deploy.md')
    const result = await processMarkdownHeader(encode(text), fake.context)
    if (!result.ok) throw new Error(JSON.stringify(result.issues))
    expect(result.warnings.map(({ path, line, column }) => [path, line, column])).toEqual([
      ['related.0', ...points(text, '../architecture.md')],
      ['related.1', ...points(text, './deploy.md')],
    ])
  })

  test('that is an id with a fragment is asked about as an id, with its fragment', async () => {
    // Before the fix, the id was read as a path of the folder of the document.
    const id = '0193F3A0-6C1E-7C52-9B2E-3F6A9D0B3333#decision'
    const text = MINIMAL_DOCUMENT.replace(
      'owners: [payments-platform]\n',
      `owners: [payments-platform]\nrelated: ["${id}"]\n`,
    )
    const fake = fakeHeaderContext()
    fake.missing.documents.add(id.toLowerCase())
    const result = await processMarkdownHeader(encode(text), fake.context)
    if (!result.ok) throw new Error(JSON.stringify(result.issues))
    expect(fake.asked.documents).toEqual([id.toLowerCase()])
    expect(result.warnings.map(({ path, message }) => [path, message])).toEqual([
      ['related.0', `names a document that does not exist: ${id}`],
    ])
  })
})

const DOCUMENTS: [string, 'prd' | 'architecture' | 'guide'][] = [
  ['prd.md', 'prd'],
  ['architecture.md', 'architecture'],
  ['plan.md', 'guide'],
  ['tasks.md', 'guide'],
  ['ui.md', 'architecture'],
]

describe('the documents of the repository, as an import sends them', () => {
  for (const [name, type] of DOCUMENTS) {
    test(`${name} has a header the service takes`, async () => {
      const text = readFileSync(new URL(`../../docs/${name}`, import.meta.url), 'utf8')
      // An import creates the documents: the service fields are left to the service, and an approval is recorded as made.
      const imported = text.replace(SERVICE_LINE, '')
      const result = await accepted(imported, {
        path: `applications/blueprint/docs/${name}`,
        approval: text.includes('status: approved')
          ? { by: 'david', at: new Date('2026-11-29T12:00:00Z') }
          : undefined,
      })
      expect(result.header.type).toBe(type)
      expect(afterHeader(result.content)).toBe(afterHeader(imported))
    })
  }
})
