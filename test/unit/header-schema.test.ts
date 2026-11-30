import { describe, expect, test } from 'bun:test'
import { problemBody, problems, problemTypes, problemTypeUri } from '../../src/domain/problems'
import {
  type DocumentType,
  type EffectiveHeader,
  type HeaderContext,
  type HeaderIssue,
  processObjectHeader,
} from '../../src/markdown/header'
import {
  architectureLevels,
  classifications,
  collectionAddress,
  collectionAddressIn,
  collectionSlug,
  documentTypes,
  HEADER_SHAPES_MATCH,
  linkTypes,
  priorities,
  stages,
  statuses,
} from '../../src/markdown/header/schema'
import { fakeHeaderContext, type HeaderContextFake, NEW_ID, NOW_STAMPED } from '../helpers/header'

/** Remove a field. */
const REMOVE = Symbol('remove')

type Path = readonly string[]
type Object = Record<string, unknown>

const COLLECTION_ADDRESS =
  'must be the address of a collection: initiatives/<slug>, applications/<slug> or infrastructure/<slug>'
const SLUG =
  'must be lowercase letters, digits, dots, underscores or hyphens, starting with a letter or a digit'
const TAG =
  'must start with a letter or a digit and use lowercase letters, digits, ":", "+", "#" or "-"'
const LABEL_KEY =
  'is not a label key. Write it like team or app.kubernetes.io/name: letters, digits, "-", "_" or ".", starting and ending with a letter or a digit'
const LABEL_VALUE =
  'is not a label value. Use letters, digits, "-", "_" or ".", starting and ending with a letter or a digit, or leave it empty'
const NOT_A_FIELD = 'A key that starts with x_ is kept as it is'
/** The refusal of a key called `__proto__`, which the schema would otherwise leave out in silence. */
const NOT_KEPT =
  'is a key the service cannot keep. "__proto__" is reserved, and it would be left out in silence. Choose another name'
const SET_BY_SERVICE = 'is set by the service. Leave it out of the header of a new document'
const NEVER_APPROVED =
  'is set by the service when a person approves the document, and this document was never approved. Remove the line'
const DOCUMENT_PATH = 'must be the path of a document: <segment>/<slug>/…/file.ext'
const DOCUMENT_REFERENCE = 'must be a document id or a path, without spaces'
const LANGUAGE = 'must be a language tag, such as en or en-US'
const HTTP = 'must be an http or https address'
const DATE = 'must be a date written as YYYY-MM-DD'
const DATE_TIME = 'must be a date and time written as YYYY-MM-DDThh:mm:ssZ'

/** What every header below has, without its type block. */
const COMMON = {
  title: 'Checkout v2',
  type: 'prd',
  collection: 'applications/checkout',
  owners: ['payments-platform'],
}

/** The shortest header of each type that passes. */
const SHORTEST: Record<DocumentType, Object> = {
  prd: { ...COMMON, prd: { priority: 'P1' } },
  architecture: { ...COMMON, type: 'architecture', architecture: { level: 'container' } },
  adr: { ...COMMON, type: 'adr', adr: { date: '2026-11-12', decision_makers: ['david'] } },
  rfc: {
    ...COMMON,
    type: 'rfc',
    rfc: { start_date: '2026-11-12', discussion: 'https://example.org/r/1' },
  },
  runbook: { ...COMMON, type: 'runbook', runbook: {} },
  guide: { ...COMMON, type: 'guide', guide: {} },
}
const PRD: Object = SHORTEST.prd as Object

const times = (count: number, prefix: string): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`)

/** What the service holds about a document that exists, approved by nobody. */
const STORED = {
  id: '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111',
  created: '2026-11-20',
  updated: '2026-11-29T10:15:30Z',
  revision: 3,
  status: 'draft' as const,
  aliases: ['applications/checkout/old.md'],
}

/** What it holds about one that alice approved, which is still approved. */
const STORED_APPROVED = {
  ...STORED,
  status: 'approved' as const,
  approvedBy: 'alice',
  approvedAt: '2026-11-20T09:12:00Z',
}

/** What it holds about one that alice approved, which has since left that status. */
const STORED_LEFT_APPROVED = { ...STORED_APPROVED, status: 'in-review' as const }

/** A copy of a header with one field replaced; `REMOVE` takes the field out. */
function withPath(base: Object, path: Path, value: unknown): Object {
  const copy: Object = structuredClone(base)
  let at = copy
  for (const key of path.slice(0, -1)) at = at[key] as Object
  const last = path[path.length - 1]
  if (last !== undefined) {
    if (value === REMOVE) delete at[last]
    else at[last] = value
  }
  return copy
}

async function check(object: unknown, extra: Partial<HeaderContext> = {}) {
  return processObjectHeader(object, fakeHeaderContext(extra).context)
}

/** The issues of a header that is refused, as `[path, message]` pairs in the order of their paths. Fails when it is accepted. */
async function refusals(object: unknown, extra: Partial<HeaderContext> = {}): Promise<string[][]> {
  const result = await check(object, extra)
  if (result.ok) throw new Error(`accepted: ${JSON.stringify(result.header)}`)
  return byPath(result.issues)
}

/** The effective header of one that passes. Fails when it is refused. */
async function accepted(
  object: unknown,
  extra: Partial<HeaderContext> = {},
): Promise<EffectiveHeader> {
  const result = await check(object, extra)
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.issues)}`)
  return result.header
}

function byPath(issues: readonly HeaderIssue[]): string[][] {
  return issues
    .map((issue) => [issue.path, issue.message] as [string, string])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
}

describe('the fields of a header', () => {
  // What is wrong, where it is set, what is sent, where the issue is, what it says, and the context of the write when it matters.
  const refused: [string, Path, unknown, string, string, Partial<HeaderContext>?][] = [
    ['a title that is left out', ['title'], REMOVE, 'title', 'is required'],
    ['a title that is empty', ['title'], '', 'title', 'is empty'],
    ['a title of spaces', ['title'], '   ', 'title', 'is empty'],
    [
      'a title of 301 characters',
      ['title'],
      'a'.repeat(301),
      'title',
      'is longer than 300 characters',
    ],
    [
      'a title that is a number',
      ['title'],
      2026,
      'title',
      'is the number 2026, and this field is text. Quote it to keep it as text, as "2026"',
    ],
    [
      'a title that is yes or no',
      ['title'],
      true,
      'title',
      'is true, and this field is text. Quote it to keep it as text, as "true"',
    ],
    ['a title that is a list', ['title'], ['a'], 'title', 'is a list, and this field is text'],
    ['a title that is a block', ['title'], { a: 1 }, 'title', 'is a block, and this field is text'],
    [
      'a title that is empty after its colon',
      ['title'],
      null,
      'title',
      'is empty. Leave the line out, or give it a value',
    ],
    ['a type that is left out', ['type'], REMOVE, 'type', 'is required'],
    [
      'a type that is not one of the six',
      ['type'],
      'pdr',
      'type',
      `must be one of: ${documentTypes.join(', ')}`,
    ],
    [
      'a collection without its segment',
      ['collection'],
      'checkout',
      'collection',
      COLLECTION_ADDRESS,
      { path: 'notes/x.md' },
    ],
    [
      'a collection with a segment that is not one of the three',
      ['collection'],
      'teams/checkout',
      'collection',
      COLLECTION_ADDRESS,
      { path: 'teams/checkout/x.md' },
    ],
    [
      'a collection with capitals in its slug',
      ['collection'],
      'applications/Checkout',
      'collection',
      COLLECTION_ADDRESS,
      { path: 'notes/x.md' },
    ],
    [
      'a collection with two slashes',
      ['collection'],
      'applications/checkout/x',
      'collection',
      COLLECTION_ADDRESS,
      { path: 'notes/x.md' },
    ],
    [
      'a collection that is not where the path places the document',
      ['collection'],
      'applications/ledger',
      'collection',
      'names applications/ledger, but the path of the document places it in applications/checkout',
    ],
    ['owners that are left out', ['owners'], REMOVE, 'owners', 'is required'],
    ['no owner', ['owners'], [], 'owners', 'needs at least one owner'],
    ['eleven owners', ['owners'], times(11, 'owner-'), 'owners', 'may hold at most 10 owners'],
    ['an owner with a space', ['owners'], ['payments platform'], 'owners.0', SLUG],
    ['an owner with capitals', ['owners'], ['David'], 'owners.0', SLUG],
    [
      'an owner that is a list',
      ['owners'],
      [['a']],
      'owners.0',
      'is a list, and this field is text',
    ],
    [
      'an owner that is repeated',
      ['owners'],
      ['david', 'alice', 'david'],
      'owners.2',
      'Repeats "david". A value may appear once in a list.',
    ],
    [
      'a status that is not one of the seven',
      ['status'],
      'appoved',
      'status',
      `must be one of: ${statuses.join(', ')}`,
    ],
    [
      'a stage that is not one of the five',
      ['stage'],
      'done',
      'stage',
      `must be one of: ${stages.join(', ')}`,
    ],
    ['a tag with capitals', ['tags'], ['Payments'], 'tags.0', TAG],
    ['a tag that starts with a dash', ['tags'], ['-payments'], 'tags.0', TAG],
    [
      'a tag of 64 characters',
      ['tags'],
      ['a'.repeat(64)],
      'tags.0',
      'may be at most 63 characters',
    ],
    ['31 tags', ['tags'], times(31, 't'), 'tags', 'may hold at most 30 tags'],
    [
      'a tag that is repeated',
      ['tags'],
      ['a', 'b', 'a'],
      'tags.2',
      'Repeats "a". A value may appear once in a list.',
    ],
    [
      'a tag that is a number',
      ['tags'],
      [2027],
      'tags.0',
      'is the number 2027, and this field is text. Quote it to keep it as text, as "2027"',
    ],
    [
      'a label key that ends with a dash',
      ['labels'],
      { 'team-': 'checkout' },
      'labels.team-',
      LABEL_KEY,
    ],
    [
      'a label key that starts with an underscore',
      ['labels'],
      { _team: 'checkout' },
      'labels._team',
      LABEL_KEY,
    ],
    ['a label key with two slashes', ['labels'], { 'a/b/c': 'x' }, 'labels.a/b/c', LABEL_KEY],
    [
      'a label key of 64 characters after its slash',
      ['labels'],
      { [`a/${'n'.repeat(64)}`]: 'x' },
      `labels.a/${'n'.repeat(64)}`,
      LABEL_KEY,
    ],
    [
      'a label value that starts with a dash',
      ['labels'],
      { team: '-x' },
      'labels.team',
      LABEL_VALUE,
    ],
    ['a label value with a space', ['labels'], { team: 'a b' }, 'labels.team', LABEL_VALUE],
    [
      'a label value of 64 characters',
      ['labels'],
      { team: 'v'.repeat(64) },
      'labels.team',
      LABEL_VALUE,
    ],
    [
      'a label value that is a number',
      ['labels'],
      { team: 1 },
      'labels.team',
      'is the number 1, and this field is text. Quote it to keep it as text, as "1"',
    ],
    [
      'a label with an empty value',
      ['labels'],
      { team: null },
      'labels.team',
      'is empty. Leave the line out, or give it a value',
    ],
    [
      'a classification that is not one of the four',
      ['classification'],
      'secret',
      'classification',
      `must be one of: ${classifications.join(', ')}`,
    ],
    ['a language with an underscore', ['language'], 'en_US', 'language', LANGUAGE],
    ['a language written as a word', ['language'], 'english-usa', 'language', LANGUAGE],
    ['a language that is empty', ['language'], '', 'language', LANGUAGE],
    [
      'a milestone that is a number',
      ['milestone'],
      1.1,
      'milestone',
      'is the number 1.1, and this field is text. Quote it to keep it as text, as "1.1"',
    ],
    ['a milestone that is empty', ['milestone'], '', 'milestone', 'is empty'],
    [
      'a milestone of 101 characters',
      ['milestone'],
      'm'.repeat(101),
      'milestone',
      'is longer than 100 characters',
    ],
    [
      'a summary of 501 characters',
      ['summary'],
      's'.repeat(501),
      'summary',
      'is longer than 500 characters',
    ],
    [
      'a link whose address is a script',
      ['links'],
      [{ url: 'javascript:alert(1)' }],
      'links.0.url',
      HTTP,
    ],
    [
      'a link whose address is relative',
      ['links'],
      [{ url: '/browse/PAY-142' }],
      'links.0.url',
      HTTP,
    ],
    ['a link without an address', ['links'], [{ title: 'x' }], 'links.0.url', 'is required'],
    [
      'a link whose title is a number',
      ['links'],
      [{ url: 'https://example.org', title: 1 }],
      'links.0.title',
      'is the number 1, and this field is text. Quote it to keep it as text, as "1"',
    ],
    [
      'a link of a type that is not one of the six',
      ['links'],
      [{ url: 'https://example.org', type: 'tracker' }],
      'links.0.type',
      `must be one of: ${linkTypes.join(', ')}`,
    ],
    [
      'a related document that is a number',
      ['related'],
      [5],
      'related.0',
      'is the number 5, and this field is text. Quote it to keep it as text, as "5"',
    ],
    ['a related document with a space', ['related'], ['a b'], 'related.0', DOCUMENT_REFERENCE],
    [
      'a revision of zero',
      ['revision'],
      0,
      'revision',
      'must be a whole number of 1 or more',
      { stored: STORED },
    ],
    [
      'a revision that is text',
      ['revision'],
      '3',
      'revision',
      'is the text "3", and this field is a whole number',
      { stored: STORED },
    ],
    [
      'a revision that is not whole',
      ['revision'],
      3.5,
      'revision',
      'is the number 3.5, and this field is a whole number',
      { stored: STORED },
    ],
    [
      'an id of another version of UUID',
      ['id'],
      '0193f3a0-1c1e-4c52-9b2e-3f6a9d0b1111',
      'id',
      'must be a UUIDv7, as the service stamps it',
    ],
    [
      'a created date that is not a date',
      ['created'],
      '2026-02-30',
      'created',
      DATE,
      { stored: STORED },
    ],
    [
      'a created date with a time',
      ['created'],
      '2026-11-29T10:15:30Z',
      'created',
      DATE,
      { stored: STORED },
    ],
    [
      'an updated time that is a date',
      ['updated'],
      '2026-11-29',
      'updated',
      DATE_TIME,
      { stored: STORED },
    ],
    [
      'an alias with a leading slash',
      ['aliases'],
      ['/applications/checkout/old.md'],
      'aliases.0',
      DOCUMENT_PATH,
      { stored: STORED },
    ],
    [
      'an alias that is one segment',
      ['aliases'],
      ['old.md'],
      'aliases.0',
      DOCUMENT_PATH,
      { stored: STORED },
    ],
  ]

  test('says what kind of value a field takes when it gets another', async () => {
    const kinds: [string, Path, unknown, string][] = [
      [
        'owners',
        ['owners'],
        'payments-platform',
        'is the text "payments-platform", and this field is a list: [a, b], or lines that start with a dash',
      ],
      [
        'the block of the type',
        ['prd'],
        'x',
        'is the text "x", and this field is a block of `key: value` lines',
      ],
      [
        'labels',
        ['labels'],
        'x',
        'is the text "x", and this field is a block of `key: value` lines',
      ],
      [
        'a link',
        ['links'],
        ['x'],
        'is the text "x", and this field is a block of `key: value` lines',
      ],
    ]
    for (const [name, path, value, message] of kinds) {
      const issues = await refusals(withPath(PRD, path, value))
      expect(
        issues.map(([, said]) => said),
        name,
      ).toContain(message)
    }
  })

  for (const [name, path, value, at, message, extra] of refused) {
    test(`refuses ${name}`, async () => {
      const issues = await refusals(withPath(PRD, path, value), extra)
      expect(issues.find(([issuePath]) => issuePath === at)).toEqual([at, message])
    })
  }

  test('refuses a header with no collection when its path has none either', async () => {
    expect(
      await refusals(withPath(PRD, ['collection'], REMOVE), { path: 'notes/checkout-v2.md' }),
    ).toEqual([['collection', 'is required']])
  })

  test('refuses labels that are a list holding nothing, once, and a label whose value is a list, once', async () => {
    // Before the fix, the check of the labels threw on a value that was not text, and a label whose value was a block was reported twice.
    expect(await refusals(withPath(PRD, ['labels'], ['a', null]))).toEqual([
      ['labels', 'is a list, and this field is a block of `key: value` lines'],
    ])
    expect(await refusals(withPath(PRD, ['labels'], ['a', {}]))).toEqual([
      ['labels', 'is a list, and this field is a block of `key: value` lines'],
    ])
    expect(await refusals(withPath(PRD, ['labels'], { team: {} }))).toEqual([
      ['labels.team', 'is a block, and this field is text'],
    ])
  })

  const taken: [string, Path, unknown, Partial<HeaderContext>?][] = [
    ['a title of 300 characters', ['title'], 'a'.repeat(300)],
    [
      'a collection with a hyphenated slug',
      ['collection'],
      'applications/aws-eu-west-1',
      { path: 'applications/aws-eu-west-1/x.md' },
    ],
    [
      'a collection the path does not name, when the path has none',
      ['collection'],
      'applications/checkout',
      { path: 'notes/checkout-v2.md' },
    ],
    ['ten owners', ['owners'], times(10, 'owner-')],
    ['an owner with dots, underscores and hyphens', ['owners'], ['payments-platform_v2.0']],
    ['every status but approved', ['status'], 'withdrawn'],
    ['every stage', ['stage'], 'abandoned'],
    ['30 tags', ['tags'], times(30, 't')],
    ['a tag with a colon, a plus, a hash and a dash', ['tags'], ['a:b+c#d-e']],
    ['a tag of 63 characters', ['tags'], ['a'.repeat(63)]],
    ['a label with a prefix and an empty value', ['labels'], { 'app.kubernetes.io/name': '' }],
    ['a label key with capitals in its name', ['labels'], { Team: 'checkout' }],
    ['a label with a dot, an underscore and a hyphen', ['labels'], { 'team.name_v2-x': 'a.b_c-d' }],
    ['each classification', ['classification'], 'restricted'],
    ['a language', ['language'], 'en'],
    ['a language with a region', ['language'], 'zh-Hans'],
    ['a language with a script, a region and a year', ['language'], 'de-CH-1996'],
    ['a milestone of 100 characters', ['milestone'], 'm'.repeat(100)],
    ['a milestone that reads like a number', ['milestone'], '1.10'],
    ['a summary of 500 characters', ['summary'], 's'.repeat(500)],
    [
      'a link with all three fields',
      ['links'],
      [{ url: 'https://jira.acme.com/browse/PAY-142', title: 'PAY-142', type: 'issue' }],
    ],
    [
      'a link of the type other, with an http address',
      ['links'],
      [{ url: 'http://intranet/wiki', type: 'other' }],
    ],
    ['a document id as a related document', ['related'], ['0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111']],
    ['a relative path as a related document', ['related'], ['../architecture.md']],
    [
      'a path with a fragment as the document that supersedes',
      ['superseded_by'],
      '/applications/checkout/architecture.md#payments',
    ],
  ]
  for (const [name, path, value, extra] of taken) {
    test(`takes ${name}`, async () => {
      const header = await accepted(withPath(PRD, path, value), extra)
      let at: unknown = header
      for (const key of path) at = (at as Object)[key]
      expect(at).toEqual(value)
    })
  }

  test('stores a padded title and a padded summary trimmed', async () => {
    const header = await accepted({ ...PRD, title: '  Checkout v2  ', summary: '  A summary  ' })
    expect([header.title, header.summary]).toEqual(['Checkout v2', 'A summary'])
  })
})

describe('a header without a type', () => {
  test('is refused for its type, and its block of any type is left alone', async () => {
    expect(await refusals(withPath(PRD, ['type'], REMOVE))).toEqual([['type', 'is required']])
    expect(await refusals({ ...PRD, type: 'pdr' })).toEqual([
      ['type', 'must be one of: prd, architecture, adr, rfc, runbook, guide'],
    ])
  })

  test('reports what else is wrong in the same round', async () => {
    expect(await refusals({ ...PRD, type: 'pdr', owners: [], statu: 'draft' })).toEqual([
      ['owners', 'needs at least one owner'],
      ['statu', `is not a field of the header. Did you mean "status"? ${NOT_A_FIELD}`],
      ['type', 'must be one of: prd, architecture, adr, rfc, runbook, guide'],
    ])
  })
})

describe('the type blocks', () => {
  const types = Object.keys(SHORTEST) as DocumentType[]

  for (const type of types) {
    test(`take the shortest header of the ${type} type`, async () => {
      expect((await accepted(SHORTEST[type] as Object)).type).toBe(type)
    })
  }

  // What is wrong, the type, where it is set, what is sent, where the issue is, and what it says.
  const refused: [string, DocumentType, Path, unknown, string, string][] = [
    ['a prd without its block', 'prd', ['prd'], REMOVE, 'prd', 'is required'],
    ['a prd without a priority', 'prd', ['prd'], {}, 'prd.priority', 'is required'],
    [
      'a prd with a lowercase priority',
      'prd',
      ['prd', 'priority'],
      'p1',
      'prd.priority',
      `must be one of: ${priorities.join(', ')}`,
    ],
    [
      'a prd whose initiative is an application',
      'prd',
      ['prd', 'initiative'],
      'applications/checkout',
      'prd.initiative',
      'must be the address of a collection of kind initiative: initiatives/<slug>',
    ],
    [
      'a prd whose applications include an initiative',
      'prd',
      ['prd', 'applications'],
      ['initiatives/psd2'],
      'prd.applications.0',
      'must be the address of a collection of kind application: applications/<slug>',
    ],
    [
      'a prd whose infrastructure is an application',
      'prd',
      ['prd', 'infrastructure'],
      ['applications/checkout'],
      'prd.infrastructure.0',
      'must be the address of a collection of kind infrastructure: infrastructure/<slug>',
    ],
    [
      'a prd with a stakeholder that is a number',
      'prd',
      ['prd', 'stakeholders'],
      [1],
      'prd.stakeholders.0',
      'is the number 1, and this field is text. Quote it to keep it as text, as "1"',
    ],
    [
      'an architecture without a level',
      'architecture',
      ['architecture'],
      {},
      'architecture.level',
      'is required',
    ],
    [
      'an architecture with a level that is not one of the three',
      'architecture',
      ['architecture', 'level'],
      'code',
      'architecture.level',
      `must be one of: ${architectureLevels.join(', ')}`,
    ],
    [
      'an architecture with a view in capitals',
      'architecture',
      ['architecture', 'views'],
      ['Runtime'],
      'architecture.views.0',
      'must be a lowercase word, such as runtime or data-security',
    ],
    [
      'an architecture with a quality attribute that has a space',
      'architecture',
      ['architecture', 'quality_attributes'],
      ['high availability'],
      'architecture.quality_attributes.0',
      'must be a lowercase word, such as availability',
    ],
    [
      'an architecture that lists a decision with a space in it',
      'architecture',
      ['architecture', 'decisions'],
      ['a b'],
      'architecture.decisions.0',
      DOCUMENT_REFERENCE,
    ],
    [
      'an adr without a date',
      'adr',
      ['adr'],
      { decision_makers: ['david'] },
      'adr.date',
      'is required',
    ],
    [
      'an adr with a date and a time',
      'adr',
      ['adr', 'date'],
      '2026-11-12T10:00:00Z',
      'adr.date',
      DATE,
    ],
    [
      'an adr with a date that does not exist',
      'adr',
      ['adr', 'date'],
      '2026-13-01',
      'adr.date',
      DATE,
    ],
    [
      'an adr without a decision maker',
      'adr',
      ['adr', 'decision_makers'],
      [],
      'adr.decision_makers',
      'needs at least one decision maker',
    ],
    [
      'an adr with a decision maker who is repeated',
      'adr',
      ['adr', 'decision_makers'],
      ['david', 'david'],
      'adr.decision_makers.1',
      'Repeats "david". A value may appear once in a list.',
    ],
    [
      'an rfc without a start date',
      'rfc',
      ['rfc'],
      { discussion: 'https://example.org/r/1' },
      'rfc.start_date',
      'is required',
    ],
    [
      'an rfc whose discussion is not a web address',
      'rfc',
      ['rfc', 'discussion'],
      'mailto:dev@example.org',
      'rfc.discussion',
      HTTP,
    ],
    [
      'a runbook whose applications include an infrastructure',
      'runbook',
      ['runbook', 'applications'],
      ['infrastructure/kafka'],
      'runbook.applications.0',
      'must be the address of a collection of kind application: applications/<slug>',
    ],
    [
      'a guide that applies to something that is not a collection',
      'guide',
      ['guide', 'applies_to'],
      ['everywhere'],
      'guide.applies_to.0',
      COLLECTION_ADDRESS,
    ],
    [
      'a prd with a field that is not one of its block',
      'prd',
      ['prd', 'priorities'],
      ['P1'],
      'prd.priorities',
      `is not a field of the prd block. Did you mean "priority"? ${NOT_A_FIELD}`,
    ],
  ]
  for (const [name, type, path, value, at, message] of refused) {
    test(`refuse ${name}`, async () => {
      const issues = await refusals(withPath(SHORTEST[type] as Object, path, value))
      expect(issues.find(([issuePath]) => issuePath === at)).toEqual([at, message])
    })
  }

  test('refuse the block of another type', async () => {
    for (const type of types) {
      for (const other of types.filter((candidate) => candidate !== type)) {
        expect(await refusals({ ...(SHORTEST[type] as Object), [other]: {} })).toEqual([
          [
            other,
            `is the block of a document of type ${other}, and a header has only the block of its own type`,
          ],
        ])
      }
    }
  })

  test('fill the lists a block leaves out', async () => {
    const header = await accepted({
      ...COMMON,
      type: 'architecture',
      architecture: { level: 'context' },
    })
    expect(header).toMatchObject({
      architecture: {
        level: 'context',
        views: [],
        applications: [],
        infrastructure: [],
        initiatives: [],
        decisions: [],
        quality_attributes: [],
      },
    })
  })
})

describe('keys that are not fields', () => {
  test('are refused by name, with the field they come closest to', async () => {
    expect(
      await refusals({
        ...PRD,
        statu: 'draft',
        zzz: 1,
        links: [{ url: 'https://example.org', titel: 'x' }],
      }),
    ).toEqual([
      ['links.0.titel', `is not a field of a link. Did you mean "title"? ${NOT_A_FIELD}`],
      ['statu', `is not a field of the header. Did you mean "status"? ${NOT_A_FIELD}`],
      ['zzz', `is not a field of the header. ${NOT_A_FIELD}`],
    ])
  })

  test('give a one-letter key no suggestion, since anything is within two changes of it', async () => {
    expect(await refusals({ ...PRD, a: 1, x: 1 })).toEqual([
      ['a', `is not a field of the header. ${NOT_A_FIELD}`],
      ['x', `is not a field of the header. ${NOT_A_FIELD}`],
    ])
  })

  test('are refused when one is called __proto__, wherever a header has a block of fields', async () => {
    // Found in the review of R1.3. Zod leaves such a key out of an object or a record without a word, so the header was accepted without it.
    const BASE = '"title":"T","type":"runbook","collection":"applications/checkout","owners":["a"]'
    const everywhere = JSON.parse(
      `{${BASE},"__proto__":{"a":1},"runbook":{"__proto__":"x"},"labels":{"team":"a","__proto__":"x"},"links":[{"url":"https://example.org","__proto__":"x"}]}`,
    )
    // At the top, in a block, under labels and in a link: all in one round.
    expect(await refusals(everywhere)).toEqual([
      ['__proto__', NOT_KEPT],
      ['labels.__proto__', NOT_KEPT],
      ['links.0.__proto__', NOT_KEPT],
      ['runbook.__proto__', NOT_KEPT],
    ])
    // The rest of the header is read in that round.
    expect((await refusals({ ...everywhere, statu: 'draft' })).map(([path]) => path)).toEqual([
      '__proto__',
      'labels.__proto__',
      'links.0.__proto__',
      'runbook.__proto__',
      'statu',
    ])
    // A value under x_ is still reported once, in words of its own.
    expect(await refusals({ ...everywhere, x_notes: JSON.parse('{"__proto__":"x"}') })).toEqual([
      ['__proto__', NOT_KEPT],
      ['labels.__proto__', NOT_KEPT],
      ['links.0.__proto__', NOT_KEPT],
      ['runbook.__proto__', NOT_KEPT],
      ['x_notes', 'has the key "__proto__", which is not allowed'],
    ])
    // A header with a label that merely looks like it is not touched.
    expect(await accepted({ ...PRD, labels: { constructor: 'a', prototype: 'b' } })).toMatchObject({
      labels: { constructor: 'a', prototype: 'b' },
    })
  })
})

describe('keys that start with x_', () => {
  test('pass through as they are, in the header and in its block', async () => {
    const header = await accepted({
      ...PRD,
      x_ticket: 'PAY-142',
      x_reviewed: { by: ['alice'], late: false },
      prd: { priority: 'P1', x_board: ['a', 1] },
    })
    expect(header).toMatchObject({
      x_ticket: 'PAY-142',
      x_reviewed: { by: ['alice'], late: false },
      prd: { priority: 'P1', x_board: ['a', 1] },
    })
  })

  test('hold a number that is not finite are refused', async () => {
    expect(
      await refusals({ ...PRD, x_score: { home: Number.NEGATIVE_INFINITY, away: Number.NaN } }),
    ).toEqual([
      ['x_score.away', 'is not a number the service can store: it is infinite or not a number'],
      ['x_score.home', 'is not a number the service can store: it is infinite or not a number'],
    ])
  })

  test('hold a key called __proto__ are refused', async () => {
    const object: unknown = JSON.parse(
      '{"title":"T","type":"guide","collection":"applications/checkout","owners":["a"],"guide":{},"x_a":{"__proto__":{"polluted":true}}}',
    )
    expect(await refusals(object)).toEqual([
      ['x_a', 'has the key "__proto__", which is not allowed'],
    ])
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  test('hold a value nested deeper than 64 levels are refused', async () => {
    let nested: Object = {}
    for (let depth = 0; depth < 70; depth++) nested = { a: nested }
    const issues = await refusals({ ...PRD, x_deep: nested })
    expect(issues).toHaveLength(1)
    expect(issues[0]?.[0]?.split('.')).toHaveLength(65)
    expect(issues[0]?.[1]).toBe(
      'is nested deeper than 64 levels, which is more than a header may hold',
    )
  })

  test('hold a whole number too large to be kept exactly are refused, as JSON would change it', async () => {
    // An integer above 2^53 - 1 is refused whatever its value: the header cannot tell the ones a double happens to keep, such as 2^60, from 9223372036854775807, which comes back changed.
    expect(await refusals({ ...PRD, x_big: 2 ** 60 })).toEqual([
      ['x_big', 'is a whole number too large to be kept exactly. Write it in quotes, as text'],
    ])
    expect(await accepted({ ...PRD, x_ok: 2 ** 53 - 1, x_float: 1.5 })).toMatchObject({
      x_ok: 2 ** 53 - 1,
      x_float: 1.5,
    })
  })
})

describe('a text the service cannot store', () => {
  const NULL = 'has a null character, which cannot be stored'
  const HALF = 'is not text the service can keep as it was sent: a character is half of a pair'
  const KEY = 'has a key with a null character or half of a surrogate pair, which cannot be stored'

  test('is refused wherever a header sent as JSON holds one, by its field', async () => {
    // Found in the review of R1.4. JSON carries both, and PostgreSQL refuses the first in a column and in JSON: the write was a 500.
    const object: unknown = JSON.parse(
      '{"title":"a\\u0000b","type":"runbook","collection":"applications/checkout","owners":["a"],"runbook":{},"summary":"a\\ud800b","milestone":"v\\ud83d","links":[{"url":"https://example.org","title":"a\\u0000b"}],"related":["a\\ud800b.md"],"x_n":{"k\\u0000ey":"a\\ud800b"}}',
    )
    expect(await refusals(object)).toEqual([
      ['links.0.title', NULL],
      ['milestone', HALF],
      ['related.0', HALF],
      ['summary', HALF],
      ['title', NULL],
      ['x_n', KEY],
      ['x_n.k\u0000ey', HALF],
    ])
    // Like every rule that spans fields, this one runs once the schema has passed: a misspelt field is reported in its round, and these in the next.
    expect(
      (await refusals({ ...(object as Object), statu: 'draft' })).map(([path]) => path),
    ).toEqual(['statu'])
    // A whole pair, such as an emoji, is text like any other.
    expect(await accepted({ ...SHORTEST.runbook, title: '💶', milestone: '💶' })).toMatchObject({
      title: '💶',
      milestone: '💶',
    })
  })
})

describe('the schema version', () => {
  test('is 1 when the header does not say', async () => {
    expect((await accepted(PRD)).schema_version).toBe(1)
  })

  test('is refused when it is another version', async () => {
    expect(await refusals({ ...PRD, schema_version: 2 })).toEqual([
      ['schema_version', 'this service reads header version 1'],
    ])
    expect(await refusals({ ...PRD, schema_version: '1' })).toEqual([
      ['schema_version', 'this service reads header version 1'],
    ])
  })
})

describe('the defaults of a new document', () => {
  test('fill what the author left out, and leave what has no default absent', async () => {
    expect(await accepted(PRD)).toEqual({
      schema_version: 1,
      title: 'Checkout v2',
      type: 'prd',
      collection: 'applications/checkout',
      status: 'draft',
      owners: ['payments-platform'],
      authors: ['david'],
      reviewers: [],
      tags: [],
      labels: {},
      classification: 'internal',
      language: 'en',
      links: [],
      related: [],
      supersedes: [],
      prd: { priority: 'P1', applications: [], infrastructure: [], stakeholders: [] },
      id: NEW_ID,
      created: '2026-11-29',
      updated: NOW_STAMPED,
      revision: 1,
      aliases: [],
    })
  })

  test('take the collection from the path of the document', async () => {
    expect((await accepted(withPath(PRD, ['collection'], REMOVE))).collection).toBe(
      'applications/checkout',
    )
  })

  test('take the classification of the collection, and otherwise internal', async () => {
    expect((await accepted(PRD, { collectionClassification: 'confidential' })).classification).toBe(
      'confidential',
    )
    expect((await accepted(withPath(PRD, ['classification'], 'public'))).classification).toBe(
      'public',
    )
  })

  test('keep the authors the header names', async () => {
    expect((await accepted(withPath(PRD, ['authors'], ['alice', 'bob']))).authors).toEqual([
      'alice',
      'bob',
    ])
  })
})

describe('the fields the service owns, on a document that is created', () => {
  test('may hold an id, which the document takes', async () => {
    const header = await accepted({ ...PRD, id: '0193F3A0-6C1E-7C52-9B2E-3F6A9D0B1234' })
    expect(header.id).toBe('0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1234')
    expect(header.revision).toBe(1)
  })

  const notForAClient: [string, Object][] = [
    ['created', { created: '2026-11-29' }],
    ['updated', { updated: '2026-11-29T10:15:30Z' }],
    ['revision', { revision: 1 }],
    ['approved_by', { approved_by: 'alice' }],
    ['approved_at', { approved_at: '2026-11-29T10:15:30Z' }],
    ['aliases', { aliases: [] }],
  ]
  for (const [field, sent] of notForAClient) {
    test(`refuse a ${field} the client sends`, async () => {
      expect(await refusals({ ...PRD, ...sent })).toEqual([[field, SET_BY_SERVICE]])
    })
  }
})

describe('the fields the service owns, on a document that exists', () => {
  const allSent = {
    id: STORED.id,
    created: STORED.created,
    updated: STORED.updated,
    revision: STORED.revision,
    aliases: STORED.aliases,
  }
  const stamped = {
    id: STORED.id,
    created: '2026-11-20',
    updated: NOW_STAMPED,
    revision: 4,
    aliases: ['applications/checkout/old.md'],
  }

  test('are accepted when they are what the service holds, and stamped anew', async () => {
    const header = await accepted({ ...PRD, ...allSent }, { stored: STORED })
    expect(header).toMatchObject(stamped)
    expect(header.approved_by).toBeUndefined()
  })

  test('are stamped when the header leaves them out', async () => {
    expect(await accepted(PRD, { stored: STORED })).toMatchObject(stamped)
  })

  const contradicting: [string, Object, string][] = [
    [
      'id',
      { id: '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222' },
      'does not match the document: the service holds 0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111. Leave the line out, or keep that value',
    ],
    [
      'created',
      { created: '2026-11-21' },
      'does not match the document: the service holds 2026-11-20. Leave the line out, or keep that value',
    ],
    [
      'updated',
      { updated: '2026-11-29T10:15:31Z' },
      'does not match the document: the service holds 2026-11-29T10:15:30Z. Leave the line out, or keep that value',
    ],
    [
      'revision',
      { revision: 2 },
      'does not match the document: the service holds 3. Leave the line out, or keep that value',
    ],
    ['approved_by', { approved_by: 'alice' }, NEVER_APPROVED],
    ['approved_at', { approved_at: '2026-11-20T09:12:00Z' }, NEVER_APPROVED],
    [
      'aliases',
      { aliases: ['applications/checkout/other.md'] },
      'does not match the document: the service holds [applications/checkout/old.md]. Leave the line out, or keep that value',
    ],
  ]
  for (const [field, sent, message] of contradicting) {
    test(`refuse a ${field} that contradicts the document`, async () => {
      expect(await refusals({ ...PRD, ...sent }, { stored: STORED })).toEqual([[field, message]])
    })
  }

  test('take an id in capitals and a time in another zone, which name the same values', async () => {
    const header = await accepted(
      { ...PRD, id: STORED.id.toUpperCase(), updated: '2026-11-29T12:15:30+02:00' },
      { stored: STORED },
    )
    expect(header.id).toBe(STORED.id)
  })

  test('take the aliases of the document in another order', async () => {
    const stored = { ...STORED, aliases: ['a/b/c.md', 'a/b/d.md'] }
    expect(
      (await accepted({ ...PRD, aliases: ['a/b/d.md', 'a/b/c.md'] }, { stored })).aliases,
    ).toEqual(['a/b/c.md', 'a/b/d.md'])
  })
})

describe('approval', () => {
  const approved = withPath(PRD, ['status'], 'approved')

  test('is refused when the status is approved and nobody is recorded as having approved', async () => {
    expect(await refusals(approved)).toEqual([
      [
        'status',
        'is approved, but nobody is recorded as having approved the document. Only a person can approve, in the portal',
      ],
    ])
  })

  test('is recorded when a person approves in this write', async () => {
    const header = await accepted(approved, {
      stored: STORED,
      approval: { by: 'alice', at: new Date('2026-11-29T14:30:00.500Z') },
    })
    expect(header).toMatchObject({
      status: 'approved',
      approved_by: 'alice',
      approved_at: NOW_STAMPED,
    })
  })

  test('stays what it was when the document does not change its status', async () => {
    expect(await accepted(approved, { stored: STORED_APPROVED })).toMatchObject({
      approved_by: 'alice',
      approved_at: '2026-11-20T09:12:00Z',
    })
  })

  test('stays recorded when the status is no longer approved', async () => {
    expect(
      await accepted(withPath(PRD, ['status'], 'in-review'), { stored: STORED_APPROVED }),
    ).toMatchObject({ status: 'in-review', approved_by: 'alice' })
  })

  test("does not let a write set the status back to approved, which is a person's change each time", async () => {
    // Before the fix, the approval a document kept was enough for any writer to set the status back.
    expect(await refusals(approved, { stored: STORED_LEFT_APPROVED })).toEqual([
      [
        'status',
        'is set to approved, which only a person can do, and nobody approved the document in this write. It was approved by alice at 2026-11-20T09:12:00Z, before it left that status, and that approval does not cover this write',
      ],
    ])
  })

  test('is recorded anew when a person approves a document that had left the status', async () => {
    expect(
      await accepted(approved, {
        stored: STORED_LEFT_APPROVED,
        approval: { by: 'bob', at: new Date('2026-11-29T14:30:00Z') },
      }),
    ).toMatchObject({ status: 'approved', approved_by: 'bob', approved_at: NOW_STAMPED })
  })

  test('given for a write whose header does not say approved is left out', async () => {
    // An approval never sticks to a document that is not approved; the one it already had stays.
    const approval = { by: 'bob', at: new Date('2026-11-29T14:30:00Z') }
    const inReview = withPath(PRD, ['status'], 'in-review')
    expect((await accepted(inReview, { stored: STORED, approval })).approved_by).toBeUndefined()
    expect((await accepted(inReview, { stored: STORED_APPROVED, approval })).approved_by).toBe(
      'alice',
    )
  })

  test('may be sent again when it is what the service holds', async () => {
    const header = await accepted(
      { ...approved, approved_by: 'alice', approved_at: '2026-11-20T09:12:00Z' },
      { stored: STORED_APPROVED },
    )
    expect(header.approved_by).toBe('alice')
  })

  test('is refused when it names another account than the service holds', async () => {
    expect(
      await refusals({ ...approved, approved_by: 'bob' }, { stored: STORED_APPROVED }),
    ).toEqual([
      [
        'approved_by',
        'does not match the document: the service holds alice. Leave the line out, or keep that value',
      ],
    ])
  })
})

describe('the references of a header', () => {
  function refusing(addresses: string[], extra: Partial<HeaderContext> = {}): HeaderContextFake {
    const fake = fakeHeaderContext(extra)
    for (const address of addresses) fake.missing.collections.add(address)
    return fake
  }

  test('must name collections that exist', async () => {
    const fake = refusing(['applications/ghost'], { path: 'applications/ghost/prd/ghost.md' })
    const result = await processObjectHeader(
      { ...PRD, collection: 'applications/ghost' },
      fake.context,
    )
    expect(result).toEqual({
      ok: false,
      issues: [
        {
          path: 'collection',
          message: 'names a collection that does not exist: applications/ghost',
        },
      ],
    })
  })

  test('are every collection field of every block', async () => {
    const ghost = ['applications/ghost', 'initiatives/ghost', 'infrastructure/ghost']
    const decision = '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b9999'
    const headers: Record<DocumentType, [Object, string[]]> = {
      prd: [
        {
          ...PRD,
          prd: {
            priority: 'P1',
            initiative: ghost[1] ?? '',
            applications: [ghost[0]],
            infrastructure: [ghost[2]],
          },
        },
        ['prd.applications.0', 'prd.infrastructure.0', 'prd.initiative'],
      ],
      architecture: [
        {
          ...COMMON,
          type: 'architecture',
          architecture: {
            level: 'container',
            applications: [ghost[0]],
            infrastructure: [ghost[2]],
            initiatives: [ghost[1]],
            decisions: [decision],
          },
        },
        [
          'architecture.applications.0',
          'architecture.infrastructure.0',
          'architecture.initiatives.0',
        ],
      ],
      adr: [SHORTEST.adr as Object, []],
      rfc: [SHORTEST.rfc as Object, []],
      runbook: [
        {
          ...COMMON,
          type: 'runbook',
          runbook: { applications: [ghost[0]], infrastructure: [ghost[2]] },
        },
        ['runbook.applications.0', 'runbook.infrastructure.0'],
      ],
      guide: [
        { ...COMMON, type: 'guide', guide: { applies_to: ghost } },
        ['guide.applies_to.0', 'guide.applies_to.1', 'guide.applies_to.2'],
      ],
    }
    for (const [type, [object, paths]] of Object.entries(headers) as [
      DocumentType,
      [Object, string[]],
    ][]) {
      const fake = refusing(ghost)
      const result = await processObjectHeader(object, fake.context)
      expect(result.ok ? [] : result.issues.map((issue) => issue.path).sort(), type).toEqual(
        [...paths].sort(),
      )
      // Each collection is asked about once.
      expect(new Set(fake.asked.collections).size, type).toBe(fake.asked.collections.length)
    }
  })

  test('to a decision that does not exist are a warning in the block', async () => {
    const decision = '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b9999'
    const fake = fakeHeaderContext()
    fake.missing.documents.add(decision)
    const result = await processObjectHeader(
      {
        ...COMMON,
        type: 'architecture',
        architecture: { level: 'container', decisions: [decision] },
      },
      fake.context,
    )
    expect(result.ok && result.warnings).toEqual([
      {
        path: 'architecture.decisions.0',
        message: `names a document that does not exist: ${decision}`,
      },
    ])
  })

  test('to documents that do not exist are warnings, and the write passes', async () => {
    const fake = fakeHeaderContext()
    fake.missing.documents.add('applications/checkout/ledger/a.md')
    const result = await processObjectHeader(
      {
        ...COMMON,
        type: 'runbook',
        runbook: {},
        related: ['../ledger/a.md', '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111'],
      },
      fake.context,
    )
    expect(result.ok).toBe(true)
    expect(result.ok && result.warnings).toEqual([
      { path: 'related.0', message: 'names a document that does not exist: ../ledger/a.md' },
    ])
  })

  test('are resolved against the folder of the document before the index is asked, each once', async () => {
    const fake = fakeHeaderContext()
    const result = await processObjectHeader(
      {
        ...COMMON,
        type: 'runbook',
        runbook: {},
        related: [
          '../architecture.md',
          '/applications/ledger/a.md',
          '0193F3A0-6C1E-7C52-9B2E-3F6A9D0B1111',
          './adr/./x.md#decision',
        ],
        supersedes: ['/applications/checkout/architecture.md'],
      },
      fake.context,
    )
    expect(result.ok).toBe(true)
    expect(fake.asked.documents).toEqual([
      'applications/checkout/architecture.md',
      'applications/ledger/a.md',
      '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111',
      'applications/checkout/prd/adr/x.md#decision',
    ])
    expect(fake.asked.collections).toEqual(['applications/checkout'])
  })

  test('keep the fragment of an id with it, instead of reading the id as a path', async () => {
    const fake = fakeHeaderContext()
    await processObjectHeader(
      {
        ...COMMON,
        type: 'runbook',
        runbook: {},
        related: ['0193F3A0-6C1E-7C52-9B2E-3F6A9D0B3333#decision'],
      },
      fake.context,
    )
    expect(fake.asked.documents).toEqual(['0193f3a0-6c1e-7c52-9b2e-3f6a9d0b3333#decision'])
  })

  test('to an archived collection: a new document is refused there, and a document that exists is not', async () => {
    const fake = fakeHeaderContext()
    fake.archived.add('applications/checkout')
    expect(await processObjectHeader(PRD, fake.context)).toEqual({
      ok: false,
      issues: [
        {
          path: 'collection',
          message:
            'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
        },
      ],
    })
    // The archive does not move a document out of its collection, so the document is still written.
    const updated = await processObjectHeader(PRD, { ...fake.context, stored: STORED })
    expect(updated.ok).toBe(true)
    expect(updated.ok && updated.warnings).toEqual([])
  })

  test('to an archived collection that a block names are accepted, and asked about once', async () => {
    const fake = fakeHeaderContext()
    fake.archived.add('applications/checkout').add('infrastructure/kafka')
    const result = await processObjectHeader(
      { ...PRD, prd: { priority: 'P1', infrastructure: ['infrastructure/kafka'] } },
      { ...fake.context, stored: STORED },
    )
    expect(result.ok).toBe(true)
    expect(result.ok && result.warnings).toEqual([])
    expect(fake.asked.collections).toEqual(['applications/checkout', 'infrastructure/kafka'])
  })

  test('to a document are asked about as documents, even when the path resolves to a collection address', async () => {
    // `..` from applications/checkout/prd/checkout-v2.md is applications/checkout, which is a collection and no document.
    const fake = fakeHeaderContext()
    fake.missing.documents.add('applications/checkout')
    const result = await processObjectHeader(
      { ...COMMON, type: 'runbook', runbook: {}, related: ['..'] },
      fake.context,
    )
    expect(result.ok && result.warnings).toEqual([
      { path: 'related.0', message: 'names a document that does not exist: ..' },
    ])
    expect(fake.asked.collections).toEqual(['applications/checkout'])
    expect(fake.asked.documents).toEqual(['applications/checkout'])
  })
})

describe('the address of a collection', () => {
  test('names a kind and a slug', () => {
    expect(collectionAddressIn('applications/checkout')).toEqual({
      kind: 'application',
      slug: 'checkout',
    })
    expect(collectionAddressIn('initiatives/psd2')).toEqual({ kind: 'initiative', slug: 'psd2' })
    expect(collectionAddressIn('infrastructure/aws-eu-west-1')).toEqual({
      kind: 'infrastructure',
      slug: 'aws-eu-west-1',
    })
  })

  test('is read as one wherever the header accepts one, and as none wherever the header refuses one', () => {
    const slugs = [
      'a',
      'checkout',
      'aws-eu-west-1',
      'a_b',
      '-lead',
      '1st',
      'a'.repeat(63),
      'a'.repeat(64),
      '',
      'Checkout',
    ]
    const segments = ['applications', 'initiatives', 'infrastructure', 'application', 'Apps']
    let accepted = 0
    for (const segment of segments) {
      for (const slug of slugs) {
        const address = `${segment}/${slug}`
        const byHeader = collectionAddress.safeParse(address).success
        const byName = collectionAddressIn(address) !== undefined
        expect(byName, address).toBe(byHeader)
        if (byHeader) accepted += 1
      }
    }
    expect(accepted).toBe(3 * 5)
    for (const notAnAddress of [
      'applications',
      'applications/checkout/x',
      '/applications/checkout',
      'a/b',
      '',
    ]) {
      expect(collectionAddressIn(notAnAddress), notAnAddress).toBeUndefined()
    }
  })

  test('is made of a segment and a slug that each follow their own rule', () => {
    for (const slug of ['checkout', 'aws-eu-west-1', 'a'.repeat(63)]) {
      expect(collectionSlug.safeParse(slug).success, slug).toBe(true)
    }
    for (const slug of ['', 'Checkout', 'a_b', '-lead', 'a'.repeat(64), 'a b']) {
      expect(collectionSlug.safeParse(slug).success, slug).toBe(false)
    }
  })
})

describe('a header that is not a block of fields', () => {
  const refused: [string, unknown, string][] = [
    ['nothing', undefined, 'is empty. A header needs at least title, type, collection and owners'],
    ['null', null, 'is empty. A header needs at least title, type, collection and owners'],
    ['a list', ['title: a'], 'is not a block of `key: value` lines'],
    ['text', 'title: a', 'is not a block of `key: value` lines'],
  ]
  for (const [name, object, message] of refused) {
    test(`refuses ${name}`, async () => {
      expect(await refusals(object)).toEqual([['header', message]])
    })
  }
})

describe('a header that is not in a file', () => {
  test('has issues without a line or a column', async () => {
    const result = await check({ ...PRD, statu: 'draft', owners: ['David'] })
    if (result.ok) throw new Error('accepted')
    expect(result.issues.map((issue) => issue.path).sort()).toEqual(['owners.0', 'statu'])
    for (const issue of result.issues) {
      expect(issue).not.toHaveProperty('line')
      expect(issue).not.toHaveProperty('column')
    }
  })
})

describe('the problem a refused header becomes', () => {
  test('is a 422 with one issue per field, in the shape of the API', async () => {
    const result = await check({ ...PRD, statu: 'draft' })
    if (result.ok) throw new Error('accepted')
    const problem = problems.headerValidation(result.issues)
    expect(problemBody(problem, { requestId: 'req_1' })).toEqual({
      type: problemTypeUri(problemTypes.validation),
      title: 'Header validation failed',
      status: 422,
      request_id: 'req_1',
      errors: [
        {
          path: 'statu',
          message: `is not a field of the header. Did you mean "status"? ${NOT_A_FIELD}`,
        },
      ],
    })
  })
})

describe('the interfaces and the schemas', () => {
  test('name the same fields', () => {
    expect(HEADER_SHAPES_MATCH).toBe(true)
  })
})
