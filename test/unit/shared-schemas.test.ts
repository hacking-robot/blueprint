import { describe, expect, test } from 'bun:test'
import {
  type DocumentType,
  documentTypes,
  HEADER_SHAPES_MATCH,
  type HeaderValidationContext,
  MAX_HEADER_BYTES,
  type StoredHeader,
  sameJson,
  validateHeaderObject,
  validateMarkdownHeader,
} from '@blueprint/schemas'
import { templateOf } from '../../src/domain/templates'
import { processMarkdownHeader, processObjectHeader } from '../../src/markdown/header'
import { createTestApp, HUMANS, TODAY } from '../helpers/app'
import { basicCredentials } from '../helpers/auth'
import { encode, fakeHeaderContext, prdExamples } from '../helpers/header'

const COLLECTION = 'applications/checkout'
const DOC_PATH = `${COLLECTION}/prd/checkout-v2.md`
const ACTOR = 'alice'

const STORED: StoredHeader = {
  id: '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111',
  created: '2026-11-20',
  updated: '2026-11-29T10:15:30Z',
  revision: 3,
  status: 'draft',
  aliases: ['applications/checkout/old.md'],
}

const STORED_APPROVED: StoredHeader = {
  ...STORED,
  status: 'approved',
  approvedBy: 'alice',
  approvedAt: '2026-11-20T09:12:00Z',
}

const STORED_LEFT_APPROVED: StoredHeader = {
  ...STORED_APPROVED,
  status: 'in-review',
}

const VALID_HEADERS: Record<DocumentType, Record<string, unknown>> = {
  prd: {
    title: 'Checkout v2',
    type: 'prd',
    collection: COLLECTION,
    owners: ['payments-platform'],
    prd: { priority: 'P1', applications: [COLLECTION] },
  },
  architecture: {
    title: 'Checkout architecture',
    type: 'architecture',
    collection: COLLECTION,
    owners: ['payments-platform'],
    architecture: { level: 'container', views: ['runtime'] },
  },
  adr: {
    title: 'Use outbox pattern',
    type: 'adr',
    collection: COLLECTION,
    owners: ['payments-platform'],
    adr: { date: '2026-11-12', decision_makers: ['alice'] },
  },
  rfc: {
    title: 'Event schema evolution',
    type: 'rfc',
    collection: COLLECTION,
    owners: ['payments-platform'],
    rfc: { start_date: '2026-11-12', discussion: 'https://example.org/rfc/42' },
  },
  runbook: {
    title: 'Reconcile payments',
    type: 'runbook',
    collection: COLLECTION,
    owners: ['payments-platform'],
    runbook: { applications: [COLLECTION] },
  },
  guide: {
    title: 'Getting started',
    type: 'guide',
    collection: COLLECTION,
    owners: ['payments-platform'],
    guide: { applies_to: [COLLECTION] },
  },
}

/** Builds an object with an own `__proto__` property, as JSON.parse or YAML produces. */
function withProto(base: Record<string, unknown>, value: unknown = { polluted: true }) {
  const copy = { ...base }
  Object.defineProperty(copy, '__proto__', {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
  return copy
}

function deeplyNested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: 1 }
  for (let i = 0; i < depth; i++) value = { next: value }
  return value
}

/** Runs both the shared portal validator and the API object-header processor with the same context. */
async function compareObject(value: unknown, shared: HeaderValidationContext = {}) {
  const { context } = fakeHeaderContext({
    actor: shared.actor ?? ACTOR,
    path: shared.path ?? DOC_PATH,
    stored: shared.stored,
    approval: shared.approval,
    collectionClassification: shared.collectionClassification,
  })
  const portal = validateHeaderObject(value, {
    actor: context.actor,
    path: context.path,
    stored: context.stored,
    approval: context.approval,
    collectionClassification: context.collectionClassification,
    defaultSummary: shared.defaultSummary,
  })
  const api = await processObjectHeader(value, context)
  return { portal, api }
}

/** Runs both the shared portal Markdown validator and the API Markdown processor with the same context. */
async function compareMarkdown(input: string | Uint8Array, shared: HeaderValidationContext = {}) {
  const bytes = typeof input === 'string' ? encode(input) : input
  const { context } = fakeHeaderContext({
    actor: shared.actor ?? ACTOR,
    path: shared.path ?? DOC_PATH,
    stored: shared.stored,
    approval: shared.approval,
    collectionClassification: shared.collectionClassification,
  })
  const portal = validateMarkdownHeader(input, {
    actor: context.actor,
    path: context.path,
    stored: context.stored,
    approval: context.approval,
    collectionClassification: context.collectionClassification,
  })
  const api = await processMarkdownHeader(bytes, context)
  return { portal, api }
}

describe('packages/schemas: browser compatibility', () => {
  test('all schema interfaces match their Zod definitions', () => {
    expect(HEADER_SHAPES_MATCH).toBe(true)
  })

  test('bundles cleanly for the browser target with no Node or Bun imports', async () => {
    const entry = new URL('../../packages/schemas/src/index.ts', import.meta.url).pathname
    const build = await Bun.build({
      entrypoints: [entry],
      target: 'browser',
      format: 'esm',
    })
    expect(build.logs).toEqual([])
    expect(build.success).toBe(true)
    expect(build.outputs).toHaveLength(1)
    const code = (await build.outputs[0]?.text()) ?? ''
    expect(code.length).toBeGreaterThan(0)
    expect(code).not.toMatch(/from\s+["']node:/)
    expect(code).not.toMatch(/from\s+["']bun["']/)
    expect(code).not.toMatch(/require\(["']node:/)
  })
})

describe('packages/schemas: object header parity between portal and API', () => {
  test('accepts every document type in both portal and API, with matching fields', async () => {
    for (const type of documentTypes) {
      const header = VALID_HEADERS[type]
      const { portal, api } = await compareObject(header)
      expect(portal.ok).toBe(true)
      expect(api.ok).toBe(true)
      if (portal.ok && api.ok) {
        expect(portal.header.type).toBe(api.header.type)
        expect(portal.header.title).toBe(api.header.title)
        expect(portal.header.collection).toBe(api.header.collection)
        expect(portal.header.classification).toBe(api.header.classification)
        expect(portal.header.authors).toEqual(api.header.authors)
      }
      // Standalone portal call (no context options) also accepts every valid header.
      expect(validateHeaderObject(header).ok).toBe(true)
    }
  })

  test('agrees on context defaults, extensions, service fields and approvals', async () => {
    const acceptedCases: [string, Record<string, unknown>, HeaderValidationContext?][] = [
      [
        'collection inferred from path',
        {
          title: 'Derived collection',
          type: 'guide',
          owners: ['payments-platform'],
          guide: {},
        },
        { path: DOC_PATH },
      ],
      [
        'classification defaulted from collection default',
        VALID_HEADERS.prd,
        { collectionClassification: 'confidential' },
      ],
      [
        'explicit defaultSummary string applied when summary is omitted',
        VALID_HEADERS.guide,
        { defaultSummary: 'A short summary from the form.' },
      ],
      ['empty authors list filled from actor', { ...VALID_HEADERS.prd, authors: [] }],
      [
        'x_ extension fields preserved',
        { ...VALID_HEADERS.prd, x_team: { cost_center: 'eng-1', active: true } },
      ],
      [
        'superseded status with superseded_by',
        {
          ...VALID_HEADERS.prd,
          status: 'superseded',
          superseded_by: 'applications/checkout/v3.md',
        },
      ],
      [
        'updating an existing document with matching service fields',
        {
          ...VALID_HEADERS.prd,
          id: STORED.id,
          created: STORED.created,
          updated: STORED.updated,
          revision: STORED.revision,
          aliases: STORED.aliases,
        },
        { stored: STORED },
      ],
      [
        'human approval sets status to approved on a new document',
        { ...VALID_HEADERS.prd, status: 'approved' },
        { approval: { by: ACTOR, at: TODAY } },
      ],
      [
        'keeping status approved on an already approved document',
        { ...VALID_HEADERS.prd, status: 'approved' },
        { stored: STORED_APPROVED },
      ],
    ]

    for (const [label, header, ctx] of acceptedCases) {
      const { portal, api } = await compareObject(header, ctx)
      expect(portal.ok, `${label}: portal`).toBe(true)
      expect(api.ok, `${label}: api`).toBe(true)
      if (portal.ok && typeof ctx?.defaultSummary === 'string') {
        expect(portal.header.summary).toBe(ctx.defaultSummary)
      }
    }
  })

  test('refuses the exact same invalid object headers with identical issues', async () => {
    const refusedCases: [string, unknown, HeaderValidationContext?][] = [
      ['null header', null],
      ['undefined header', undefined],
      ['array header', []],
      ['scalar header', 'not a block'],
      ['__proto__ at top level', withProto(VALID_HEADERS.prd)],
      ['__proto__ inside type block', { ...VALID_HEADERS.prd, prd: withProto({ priority: 'P1' }) }],
      ['__proto__ inside labels', { ...VALID_HEADERS.prd, labels: withProto({ team: 'pay' }) }],
      [
        '__proto__ inside a link',
        { ...VALID_HEADERS.prd, links: [withProto({ url: 'https://example.org' })] },
      ],
      [
        '__proto__ inside an x_ extension',
        { ...VALID_HEADERS.prd, x_extra: withProto({ ok: true }) },
      ],
      [
        '__proto__ inside a type-block x_ extension',
        { ...VALID_HEADERS.prd, prd: { priority: 'P1', x_extra: withProto({ ok: true }) } },
      ],
      [
        'Infinity inside a type-block x_ extension',
        { ...VALID_HEADERS.prd, prd: { priority: 'P1', x_num: Number.POSITIVE_INFINITY } },
      ],
      [
        'NaN inside a type-block x_ extension',
        { ...VALID_HEADERS.prd, prd: { priority: 'P1', x_num: Number.NaN } },
      ],
      [
        'unsafe integer inside a type-block x_ extension',
        { ...VALID_HEADERS.prd, prd: { priority: 'P1', x_big: Number.MAX_SAFE_INTEGER + 1 } },
      ],
      [
        'type-block x_ extension nested deeper than 64 levels',
        { ...VALID_HEADERS.prd, prd: { priority: 'P1', x_deep: deeplyNested(65) } },
      ],
      ['BigInt in x_ extension', { ...VALID_HEADERS.prd, x_val: 10n }],
      ['Date in x_ extension', { ...VALID_HEADERS.prd, x_val: new Date('2026-12-02T00:00:00Z') }],
      ['Map in x_ extension', { ...VALID_HEADERS.prd, x_val: new Map([['a', 1]]) }],
      ['undefined in x_ extension', { ...VALID_HEADERS.prd, x_val: undefined }],
      ['function in x_ extension array', { ...VALID_HEADERS.prd, x_val: [() => 1] }],
      ['superseded without superseded_by', { ...VALID_HEADERS.prd, status: 'superseded' }],
      ['approved without approval on new document', { ...VALID_HEADERS.prd, status: 'approved' }],
      [
        're-approving a document that left approved without human approval',
        { ...VALID_HEADERS.prd, status: 'approved' },
        { stored: STORED_LEFT_APPROVED },
      ],
      ['null character in title', { ...VALID_HEADERS.prd, title: 'Bad\u0000Title' }],
      ['lone surrogate in title', { ...VALID_HEADERS.prd, title: 'Bad\uD800Title' }],
      ['null character in x_ key', { ...VALID_HEADERS.prd, x_bad: { 'a\u0000b': 1 } }],
      ['lone surrogate in x_ key', { ...VALID_HEADERS.prd, x_bad: { 'a\uDC00b': 1 } }],
      ['Infinity in x_ extension', { ...VALID_HEADERS.prd, x_num: Number.POSITIVE_INFINITY }],
      ['NaN in x_ extension', { ...VALID_HEADERS.prd, x_num: Number.NaN }],
      [
        'unsafe integer in x_ extension',
        { ...VALID_HEADERS.prd, x_big: Number.MAX_SAFE_INTEGER + 1 },
      ],
      [
        'x_ extension nested deeper than 64 levels',
        { ...VALID_HEADERS.prd, x_deep: deeplyNested(65) },
      ],
      [
        'collection conflicts with document path',
        { ...VALID_HEADERS.prd, collection: 'applications/ledger' },
        { path: DOC_PATH },
      ],
      ['revision sent on new document', { ...VALID_HEADERS.prd, revision: 1 }],
      ['created sent on new document', { ...VALID_HEADERS.prd, created: '2026-11-20' }],
      [
        'mismatched revision on existing document',
        { ...VALID_HEADERS.prd, revision: 99 },
        { stored: STORED },
      ],
      [
        'approved_by sent on never-approved document',
        { ...VALID_HEADERS.prd, approved_by: 'alice' },
        { stored: STORED },
      ],
      ['unknown key with typo suggestion', { ...VALID_HEADERS.prd, titel: 'oops' }],
      ['wrong type block included', { ...VALID_HEADERS.prd, guide: {} }],
      ['missing type with other errors', { owners: [] }],
      ['duplicate tag', { ...VALID_HEADERS.prd, tags: ['pay', 'pay'] }],
      ['non-http link', { ...VALID_HEADERS.prd, links: [{ url: 'javascript:alert(1)' }] }],
      ['invalid label key', { ...VALID_HEADERS.prd, labels: { '-bad': 'ok' } }],
      ['invalid label value', { ...VALID_HEADERS.prd, labels: { team: 'has space' } }],
    ]

    for (const [label, header, ctx] of refusedCases) {
      const { portal, api } = await compareObject(header, ctx)
      expect(portal.ok, `${label}: portal must refuse`).toBe(false)
      expect(api.ok, `${label}: api must refuse`).toBe(false)
      if (!portal.ok && !api.ok) {
        expect(portal.issues, `${label}: issues must match`).toEqual(api.issues)
      }
    }
  })

  test('refuses circular references and bounds shared DAGs in linear time', async () => {
    const objectCycle: Record<string, unknown> = {}
    objectCycle.a = objectCycle
    objectCycle.b = objectCycle
    const cyclicObj = await compareObject({ ...VALID_HEADERS.guide, x_cycle: objectCycle })
    expect(cyclicObj.portal.ok).toBe(false)
    expect(cyclicObj.api.ok).toBe(false)
    if (!cyclicObj.portal.ok && !cyclicObj.api.ok) {
      expect(cyclicObj.portal.issues).toEqual(cyclicObj.api.issues)
      expect(cyclicObj.portal.issues[0]?.message).toContain('circular reference')
    }

    const arrayCycle: unknown[] = []
    arrayCycle.push(arrayCycle, arrayCycle)
    const cyclicArr = await compareObject({ ...VALID_HEADERS.guide, x_cycle: arrayCycle })
    expect(cyclicArr.portal.ok).toBe(false)
    expect(cyclicArr.api.ok).toBe(false)
    if (!cyclicArr.portal.ok && !cyclicArr.api.ok) {
      expect(cyclicArr.portal.issues).toEqual(cyclicArr.api.issues)
    }

    // 2-branch object and array DAGs of depth 50 (2^50 paths) must finish in milliseconds.
    let objectDag: Record<string, unknown> = { leaf: 'ok' }
    let arrayDag: unknown[] = ['ok']
    for (let i = 0; i < 50; i++) {
      objectDag = { l: objectDag, r: objectDag }
      arrayDag = [arrayDag, arrayDag]
    }
    const dagResult = await compareObject({
      ...VALID_HEADERS.guide,
      x_obj: objectDag,
      x_arr: arrayDag,
    })
    expect(dagResult.portal.ok).toBe(true)
    expect(dagResult.api.ok).toBe(true)

    // A shared subtree that fits at depth 1 but overflows 64 levels at a deeper branch is still refused.
    let shared: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 10; i++) shared = { s: shared }
    let wrapped: Record<string, unknown> = shared
    for (let i = 0; i < 55; i++) wrapped = { w: wrapped }
    const overflow = await compareObject({
      ...VALID_HEADERS.guide,
      x_first: shared,
      x_second: wrapped,
    })
    expect(overflow.portal.ok).toBe(false)
    expect(overflow.api.ok).toBe(false)
    if (!overflow.portal.ok && !overflow.api.ok) {
      expect(overflow.portal.issues).toEqual(overflow.api.issues)
      expect(overflow.portal.issues[0]?.message).toContain('deeper than 64 levels')
    }
  })

  test('sameJson checks own properties and distinguishes primitives', () => {
    expect(sameJson({ constructor: Object }, { x: 1 })).toBe(false)
    expect(sameJson({ toString: Object.prototype.toString }, { a: 1 })).toBe(false)
    expect(sameJson(1, 2)).toBe(false)
    expect(sameJson({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 })).toBe(true)
  })
})

describe('packages/schemas: Markdown header parity between portal and API', () => {
  test('accepts every PRD example, every R1 template, BOM, CRLF and emoji bodies in both', async () => {
    const serviceLine = /^(id|created|updated|revision|approved_by|approved_at):.*\n/gm
    for (const example of prdExamples()) {
      const colMatch = /^collection:\s*(\S+)/m.exec(example.text)
      const path = `${colMatch?.[1] ?? COLLECTION}/doc.md`
      // As written (with stamped service fields), both refuse it for a new document with identical issues.
      const raw = await compareMarkdown(example.text, { path })
      expect(raw.portal.ok, `${example.name} (raw): portal`).toBe(false)
      expect(raw.api.ok, `${example.name} (raw): api`).toBe(false)
      if (!raw.portal.ok && !raw.api.ok) expect(raw.portal.issues).toEqual(raw.api.issues)

      // Without service fields (and with approval for approved examples), both accept it.
      const stripped = example.text.replace(serviceLine, '')
      const approval = stripped.includes('status: approved') ? { by: ACTOR, at: TODAY } : undefined
      const matched = await compareMarkdown(stripped, { path, approval })
      expect(matched.portal.ok, `${example.name}: portal`).toBe(true)
      expect(matched.api.ok, `${example.name}: api`).toBe(true)
    }

    for (const type of documentTypes) {
      const template = templateOf(type, { actor: ACTOR, today: TODAY })
      const { portal, api } = await compareMarkdown(template, { path: DOC_PATH })
      expect(portal.ok, `template ${type}: portal`).toBe(true)
      expect(api.ok, `template ${type}: api`).toBe(true)
    }

    // BOM + CRLF + 300-emoji body paragraph (600 UTF-16 units, 300 code points <= 500 limit).
    const emojiDoc = `\uFEFF---\r\ntitle: Emoji test\r\ntype: guide\r\ncollection: ${COLLECTION}\r\nowners: [alice]\r\nguide: {}\r\n---\r\n\r\n${'🚀'.repeat(300)}\r\n\r\nMore text.\r\n`
    const { portal, api } = await compareMarkdown(emojiDoc, { path: DOC_PATH })
    expect(portal.ok).toBe(true)
    expect(api.ok).toBe(true)
  })

  test('refuses the exact same invalid Markdown files with identical positions and messages', async () => {
    const base = `title: Test\ntype: guide\ncollection: ${COLLECTION}\nowners: [alice]\nguide: {}\n`
    const invalidUtf8 = new Uint8Array([
      ...encode('---\ntitle: '),
      0xff,
      0xfe,
      ...encode('\n---\n'),
    ])
    const aliasBomb = [
      '---',
      base.trimEnd(),
      'x_a: &a [1, 2, 3, 4]',
      'x_b: &b [*a, *a, *a, *a]',
      'x_c: &c [*b, *b, *b, *b]',
      'x_d: &d [*c, *c, *c, *c]',
      'x_e: [*d, *d, *d, *d]',
      '---',
      '',
    ].join('\n')

    const refusedCases: [string, string | Uint8Array, HeaderValidationContext?][] = [
      ['missing frontmatter', '# Just a heading\n'],
      ['unclosed frontmatter', `---\n${base}`],
      ['header larger than 64 KiB', `---\n${base}x_pad: "${'a'.repeat(MAX_HEADER_BYTES)}"\n---\n`],
      ['lone CR on opening fence', `---\r${base}---\n`],
      ['lone CR inside header', `---\ntitle: Test\rtype: guide\n---\n`],
      ['invalid UTF-8 bytes in header', invalidUtf8],
      ['duplicate YAML key', `---\n${base}title: Twice\n---\n`],
      ['YAML tag on value', `---\n${base}x_tag: !!str hi\n---\n`],
      ['YAML tag on key', `---\n${base}!!str x_tag: hi\n---\n`],
      ['unanchored alias', `---\n${base}x_ref: *missing\n---\n`],
      ['alias expansion bomb', aliasBomb],
      ['non-string key under x_', `---\n${base}x_map:\n  1: one\n---\n`],
      [
        'non-string key under type-block x_',
        `---\ntitle: Test\ntype: prd\ncollection: ${COLLECTION}\nowners: [alice]\nprd:\n  priority: P1\n  x_map:\n    1: one\n---\n`,
      ],
      [
        'non-finite number under type-block x_',
        `---\ntitle: Test\ntype: prd\ncollection: ${COLLECTION}\nowners: [alice]\nprd:\n  priority: P1\n  x_num: .inf\n---\n`,
      ],
      [
        'unsafe integer under type-block x_',
        `---\ntitle: Test\ntype: prd\ncollection: ${COLLECTION}\nowners: [alice]\nprd:\n  priority: P1\n  x_big: 9223372036854775807\n---\n`,
      ],
      [
        'flow-mapping header missing stamped fields',
        `---\n{ title: Test, type: guide, collection: ${COLLECTION}, owners: [alice], guide: {} }\n---\n`,
      ],
      [
        'multi-line stamped field cannot be rewritten in place',
        `---\n${base}id: >-\n  ${STORED.id}\n---\n`,
        { stored: STORED },
      ],
      ['__proto__ in YAML header', `---\n${base}__proto__: bad\n---\n`],
      ['superseded without superseded_by in YAML', `---\n${base}status: superseded\n---\n`],
      ['approved without human approval in YAML', `---\n${base}status: approved\n---\n`],
      ['YAML syntax error', `---\ntitle: "unclosed\n---\n`],
    ]

    for (const [label, doc, ctx] of refusedCases) {
      const { portal, api } = await compareMarkdown(doc, ctx)
      expect(portal.ok, `${label}: portal must refuse`).toBe(false)
      expect(api.ok, `${label}: api must refuse`).toBe(false)
      if (!portal.ok && !api.ok) {
        expect(portal.issues, `${label}: issues must match`).toEqual(api.issues)
      }
    }
  })

  test('refuses a literal lone UTF-16 surrogate in a Markdown string header instead of replacing it with U+FFFD', () => {
    const withLoneSurrogate = `---\ntitle: Bad\uD800Title\ntype: guide\ncollection: ${COLLECTION}\nowners: [alice]\nguide: {}\n---\nBody.\n`
    const result = validateMarkdownHeader(withLoneSurrogate, { actor: ACTOR, path: DOC_PATH })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toEqual([
        {
          path: 'header',
          message: 'is not text the service can keep as it was sent: a character is half of a pair',
          line: 2,
          column: 11,
        },
      ])
    }
  })
})

describe('packages/schemas: end-to-end HTTP parity with POST /v1/documents', () => {
  test('accepted Markdown and JSON headers get 201; refused ones get 422 with identical errors', async () => {
    const { app } = createTestApp()
    const auth = { Authorization: basicCredentials('alice', HUMANS.alice) }

    // 1. Valid Markdown document
    const validMd = templateOf('guide', { actor: 'alice', today: TODAY })
    const mdPath = `${COLLECTION}/guides/welcome.md`
    const portalValidMd = validateMarkdownHeader(validMd, { actor: 'alice', path: mdPath })
    expect(portalValidMd.ok).toBe(true)
    const createValidMd = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: mdPath, content: validMd }),
    })
    expect(createValidMd.status).toBe(201)

    // 2. Refused Markdown document (__proto__ + superseded without superseded_by)
    const badMd = [
      '---',
      'title: Bad doc',
      'type: guide',
      `collection: ${COLLECTION}`,
      'status: superseded',
      'owners: [alice]',
      'guide: {}',
      '__proto__: bad',
      '---',
      '',
      'Body.',
    ].join('\n')
    const badMdPath = `${COLLECTION}/guides/bad.md`
    const portalBadMd = validateMarkdownHeader(badMd, { actor: 'alice', path: badMdPath })
    expect(portalBadMd.ok).toBe(false)
    const createBadMd = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: badMdPath, content: badMd }),
    })
    expect(createBadMd.status).toBe(422)
    const badMdBody = (await createBadMd.json()) as { errors: unknown }
    if (!portalBadMd.ok) expect(badMdBody.errors).toEqual(portalBadMd.issues)

    // 3. Valid non-Markdown document (JSON header + plain text content)
    const validJsonHeader = VALID_HEADERS.guide
    const txtPath = `${COLLECTION}/guides/notes.txt`
    const portalValidObj = validateHeaderObject(validJsonHeader, { actor: 'alice', path: txtPath })
    expect(portalValidObj.ok).toBe(true)
    const createValidTxt = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: txtPath, content: 'Plain notes.\n', header: validJsonHeader }),
    })
    expect(createValidTxt.status).toBe(201)

    // 4. Refused non-Markdown document (raw JSON containing "__proto__")
    const badJsonText = `{"path":"${COLLECTION}/guides/bad.txt","content":"Notes","header":{"title":"Bad","type":"guide","collection":"${COLLECTION}","owners":["alice"],"guide":{},"__proto__":{"x":1}}}`
    const parsedBadHeader = (JSON.parse(badJsonText) as { header: unknown }).header
    const portalBadObj = validateHeaderObject(parsedBadHeader, {
      actor: 'alice',
      path: `${COLLECTION}/guides/bad.txt`,
    })
    expect(portalBadObj.ok).toBe(false)
    const createBadTxt = await app.request('/v1/documents', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: badJsonText,
    })
    expect(createBadTxt.status).toBe(422)
    const badTxtBody = (await createBadTxt.json()) as { errors: unknown }
    if (!portalBadObj.ok) expect(badTxtBody.errors).toEqual(portalBadObj.issues)
  })
})
