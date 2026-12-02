import { describe, expect, test } from 'bun:test'
import { cursorOf } from '../../src/domain/cursor'
import { pathPrefix, prefixIn } from '../../src/domain/documents'
import {
  comesAfter,
  compareUnder,
  cursorAfter,
  dayOrTime,
  disagreementIn,
  type ListingSort,
  type ListingSortField,
  listDocumentsQuery,
  listDocumentsQueryShowing,
  listFoldersQuery,
  listingFilterIn,
  listingSortFields,
  positionIn,
  type SortableDocument,
  sortIn,
  sortKeyOf,
  spelled,
} from '../../src/domain/listing'

/**
 * The rules of the listing that live in the domain (architecture.md, section
 * 9.2): the order and its spellings, the cursor, the prefix of a path, the
 * filters as the service reads them, and what a query refuses. The store
 * applies the same order and the same cursor; the integration tests hold the
 * two to each other.
 */

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`

/** A document as the order reads it, with its id. */
function at(
  n: number,
  fields: {
    path?: string
    created?: string
    updated?: string
    title?: string
    type?: string
    status?: string
    stage?: string | null
    milestone?: string | null
  } = {},
): [SortableDocument, string] {
  return [
    {
      path: fields.path ?? 'applications/checkout/prd/doc.md',
      created_at: fields.created ?? '2026-11-01T00:00:00.000Z',
      updated_at: fields.updated ?? '2026-11-02T00:00:00.000Z',
      header: {
        title: fields.title ?? 'A title',
        type: fields.type ?? 'prd',
        status: fields.status ?? 'draft',
        stage: fields.stage ?? null,
        milestone: fields.milestone ?? null,
      },
    },
    id(n),
  ]
}

/** The documents of a listing, in the order asked for, by ids. */
function ordered(sort: ListingSort, documents: [SortableDocument, string][]): string[] {
  return [...documents]
    .map(([document, id], index) => ({ document, id, index }))
    .sort((left, right) => compareUnder(sort, left.document, left.id, right.document, right.id))
    .map((entry) => entry.id)
}

/** What a client sees: every page from the first to the last, following `next_cursor`. */
function walk(
  sort: ListingSort,
  documents: [SortableDocument, string][],
  limit: number,
): { seen: string[]; pages: number } {
  const seen: string[] = []
  let position: ReturnType<typeof positionIn>
  let pages = 0
  for (;;) {
    const after = documents
      .filter(([document, id]) =>
        position === undefined ? true : comesAfter(sort, document, id, position),
      )
      .sort((left, right) => compareUnder(sort, left[0], left[1], right[0], right[1]))
    const page = after.slice(0, limit)
    seen.push(...page.map(([, id]) => id))
    pages += 1
    const last = page.at(-1)
    if (after.length <= limit || last === undefined) return { seen, pages }
    // The cursor is made as the service makes it, and read as the client sends it back.
    position = positionIn(cursorAfter(sort, last[0], last[1]), sort)
    if (position === undefined) throw new Error('The cursor the rule made cannot be read')
  }
}

describe('the order of a listing', () => {
  test('is the newest first for the two times and ascending for the rest, when no direction is sent', () => {
    expect(sortIn(undefined)).toEqual({ field: 'updated', direction: 'desc' })
    expect(sortIn('updated')).toEqual({ field: 'updated', direction: 'desc' })
    expect(sortIn('created')).toEqual({ field: 'created', direction: 'desc' })
    for (const field of ['title', 'milestone', 'path', 'type', 'status', 'stage']) {
      expect(sortIn(field)).toEqual<ListingSort | undefined>({
        field: field as ListingSortField,
        direction: 'asc',
      })
    }
    expect(listingSortFields).toHaveLength(8)
  })

  test('takes a direction, and nothing else', () => {
    expect(sortIn('title:asc')).toEqual({ field: 'title', direction: 'asc' })
    expect(sortIn('updated:asc')).toEqual({ field: 'updated', direction: 'asc' })
    expect(sortIn('title:desc')).toEqual({ field: 'title', direction: 'desc' })
    for (const written of [
      '',
      'Title',
      'updated:down',
      'title:asc:desc',
      'title:',
      ':asc',
      ' titles',
      'id',
      'name',
    ]) {
      expect(sortIn(written), written).toBeUndefined()
    }
    expect(spelled({ field: 'title', direction: 'asc' })).toBe('title:asc')
  })

  test('orders titles without regard to the case of their letters, and by their id when they are equal', () => {
    const documents = [
      at(1, { title: 'Zebra' }),
      at(2, { title: 'apple pie' }),
      at(3, { title: 'ADR 12' }),
      at(4, { title: 'Checkout v2' }),
      at(5, { title: 'adr 3' }),
      at(7, { title: 'checkout v1' }),
      at(6, { title: 'Checkout v2' }),
    ]
    expect(ordered({ field: 'title', direction: 'asc' }, documents)).toEqual([
      id(3),
      id(5),
      id(2),
      id(7),
      id(4),
      id(6),
      id(1),
    ])
    expect(ordered({ field: 'title', direction: 'desc' }, documents)).toEqual([
      id(1),
      id(6),
      id(4),
      id(7),
      id(2),
      id(5),
      id(3),
    ])
  })

  test('puts a document that has no milestone, and one that has no stage, last, whatever the direction', () => {
    const documents = [
      at(1, { milestone: 'v2' }),
      at(2, { milestone: null }),
      at(3, { milestone: 'v10' }),
      at(4, { milestone: 'V1' }),
      at(5, { milestone: 'v1.1' }),
      at(9, { milestone: null }),
    ]
    // v1, v1.1, v10, v2: by their letters, so v10 comes before v2.
    expect(ordered({ field: 'milestone', direction: 'asc' }, documents)).toEqual([
      id(4),
      id(5),
      id(3),
      id(1),
      id(2),
      id(9),
    ])
    expect(ordered({ field: 'milestone', direction: 'desc' }, documents)).toEqual([
      id(1),
      id(3),
      id(5),
      id(4),
      id(9),
      id(2),
    ])
    const stages = [
      at(1, { stage: 'done' }),
      at(2, { stage: null }),
      at(3, { stage: 'in-progress' }),
    ]
    // By their bytes: "done" before "in-progress".
    expect(ordered({ field: 'stage', direction: 'asc' }, stages)).toEqual([id(1), id(3), id(2)])
    expect(ordered({ field: 'stage', direction: 'desc' }, stages)).toEqual([id(3), id(1), id(2)])
  })

  test('orders paths by their bytes, with the capital letters before the others', () => {
    const documents = [
      at(1, { path: 'applications/checkout/prd/Zebra.md' }),
      at(2, { path: 'applications/checkout/prd/apple.md' }),
      at(3, { path: 'applications/checkout/ADR/12.md' }),
      at(4, { path: 'applications/checkout-v2/prd/a.md' }),
    ]
    expect(ordered({ field: 'path', direction: 'asc' }, documents)).toEqual([
      id(4),
      id(3),
      id(1),
      id(2),
    ])
  })

  test('orders the times as moments, not as text', () => {
    const documents = [
      at(1, { updated: '2026-11-02T00:00:00.000Z' }),
      at(2, { updated: '2025-12-31T23:59:59.999Z' }),
      at(3, { updated: '2026-11-02T00:00:00.001Z' }),
    ]
    expect(ordered({ field: 'updated', direction: 'desc' }, documents)).toEqual([
      id(3),
      id(1),
      id(2),
    ])
    expect(ordered({ field: 'updated', direction: 'asc' }, documents)).toEqual([
      id(2),
      id(1),
      id(3),
    ])
  })
})

describe('the cursor of a listing', () => {
  const documents = [
    at(1, {
      title: 'Zebra',
      milestone: 'v2',
      path: 'applications/checkout/prd/z.md',
      updated: '2026-11-03T10:00:00.000Z',
    }),
    at(2, { title: 'apple', stage: 'done' }),
    at(3, { title: 'ADR 12', milestone: 'v10', path: 'applications/checkout/adr/12.md' }),
    at(4, { title: 'Checkout v2', milestone: 'V1', status: 'approved', type: 'runbook' }),
    at(5, { title: 'adr 3', milestone: 'v1.1', stage: 'in-progress' }),
    at(6, { title: 'apple', created: '2026-10-01T00:00:00.000Z' }),
    at(7, { milestone: null, stage: null, path: 'applications/checkout/runbooks/a.md' }),
    at(8, { milestone: null, stage: 'done', title: 'Checkout v2' }),
  ]

  test.each(
    listingSortFields.flatMap((field) =>
      (['asc', 'desc'] as const).map((direction) => ({ field, direction })),
    ),
  )(
    'walks every page by $field $direction, following the cursor, without repeating or skipping a document',
    (sort) => {
      for (const limit of [1, 2, 3, 7, 50]) {
        const { seen, pages } = walk(sort, documents, limit)
        expect(seen, `${spelled(sort)} with pages of ${limit}`).toEqual(ordered(sort, documents))
        expect(new Set(seen).size, `${spelled(sort)} with pages of ${limit}`).toBe(documents.length)
        expect(pages).toBe(Math.ceil(documents.length / limit))
      }
    },
  )

  test('is the last document of a page, in the order of the request, and comes back as it went', () => {
    const sort: ListingSort = { field: 'title', direction: 'desc' }
    const [first, firstId] = documents[0] as [SortableDocument, string]
    const cursor = cursorAfter(sort, first, firstId)
    expect(positionIn(cursor, sort)).toEqual({ key: 'Zebra', id: id(1) })
    // Opaque to a client: it is not JSON.
    expect(cursor).not.toContain('Zebra')
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  test('names a document without a milestone with a null key', () => {
    const sort: ListingSort = { field: 'milestone', direction: 'asc' }
    expect(
      positionIn(
        cursorAfter(
          sort,
          (documents[6] as [SortableDocument, string])[0],
          (documents[6] as [SortableDocument, string])[1],
        ),
        sort,
      ),
    ).toEqual({
      key: null,
      id: id(7),
    })
  })

  test('is refused when it was made for another order', () => {
    const [first, firstId] = documents[0] as [SortableDocument, string]
    const cursor = cursorAfter({ field: 'title', direction: 'asc' }, first, firstId)
    for (const sort of [
      { field: 'title', direction: 'desc' },
      { field: 'path', direction: 'asc' },
      { field: 'updated', direction: 'desc' },
    ] as const) {
      expect(positionIn(cursor, sort), spelled(sort)).toBeUndefined()
    }
    expect(positionIn(cursor, { field: 'title', direction: 'asc' })).toBeDefined()
  })

  test('is read as anything a client could write, and refused unless the store could compare it', () => {
    const asc: ListingSort = { field: 'updated', direction: 'asc' }
    const byTitle: ListingSort = { field: 'title', direction: 'asc' }
    const byMilestone: ListingSort = { field: 'milestone', direction: 'asc' }
    for (const cursor of [
      '',
      'not-a-cursor',
      'e30',
      'WyJhIl0',
      'e30',
      cursorOf({}),
      cursorOf({ sort: 'updated:asc' }),
      cursorOf({ sort: 'updated:asc', key: 'x', id: 'not-an-id' }),
      cursorOf({ sort: 'updated:asc', key: 'yesterday', id: id(1) }),
      cursorOf({ sort: 'updated:asc', key: 5, id: id(1) }),
      cursorOf({ sort: 'updated:asc', key: null, id: id(1) }),
      cursorOf({ sort: 'title:asc', key: null, id: id(1) }),
    ]) {
      expect(positionIn(cursor, cursor.includes('dGl0bGU') ? byTitle : asc), cursor).toBeUndefined()
    }
    // A time has to be a time the store can compare; a document without a milestone cannot name one for a field every document has.
    expect(
      positionIn(
        cursorOf({ sort: 'updated:asc', key: '2026-11-01T00:00:00.000Z', id: id(1).toUpperCase() }),
        asc,
      ),
    ).toEqual({ key: '2026-11-01T00:00:00.000Z', id: id(1) })
    expect(
      positionIn(cursorOf({ sort: 'milestone:asc', key: null, id: id(1) }), byMilestone),
    ).toEqual({ key: null, id: id(1) })
  })

  test('is refused when its key holds a null character, which no column of the store keeps', () => {
    // The key is compared with a column, whatever a client wrote into it: on every field of text the store refused the character and the route was a 500.
    for (const field of listingSortFields.filter((it) => it !== 'updated' && it !== 'created')) {
      for (const direction of ['asc', 'desc'] as const) {
        const sort: ListingSort = { field, direction }
        for (const key of ['a\u0000b', '\u0000', 'applications/checkout/\u0000', 'v\u00001']) {
          expect(
            positionIn(cursorOf({ sort: spelled(sort), key, id: id(1) }), sort),
            `${spelled(sort)} with ${JSON.stringify(key)}`,
          ).toBeUndefined()
        }
        // The same key without the character is a cursor.
        expect(
          positionIn(cursorOf({ sort: spelled(sort), key: 'a', id: id(1) }), sort),
          spelled(sort),
        ).toEqual({ key: 'a', id: id(1) })
      }
    }
  })

  test('is refused when its time is not one as the service writes it', () => {
    for (const sort of [
      { field: 'updated', direction: 'desc' },
      { field: 'created', direction: 'asc' },
    ] as const) {
      for (const key of [
        // Each is a time to Zod, which read the key before; the store refused each, and the route was a 500.
        '2026-11-01T10:00:00+18:00',
        '2026-11-01T10:00:00-23:59',
        '0000-01-01T00:00:00.000Z',
        '0000-12-31T23:59:59.999Z',
        // Not as `toISOString()` writes a time: no cursor of this service names one.
        '2026-11-01',
        '2026-11-01T10:00:00Z',
        '2026-11-01T10:00:00.000+02:00',
        '2026-11-01T10:00:00.000000Z',
        '2026-02-30T00:00:00.000Z',
        '2026-11-01T10:00:60.000Z',
        ' 2026-11-01T10:00:00.000Z',
      ]) {
        expect(
          positionIn(cursorOf({ sort: spelled(sort), key, id: id(1) }), sort),
          key,
        ).toBeUndefined()
      }
      // What the service writes: a time of the first year and of the last, to the millisecond and in UTC.
      for (const key of [
        '0001-01-01T00:00:00.000Z',
        '2026-11-01T10:00:00.000Z',
        '2026-11-01T10:00:00.123Z',
        '9999-12-31T23:59:59.999Z',
      ]) {
        expect(positionIn(cursorOf({ sort: spelled(sort), key, id: id(1) }), sort), key).toEqual({
          key,
          id: id(1),
        })
      }
    }
  })

  test('gives the value a field sorts by, and null where a document has none', () => {
    const [document] = at(1, {
      milestone: 'v2',
      stage: null,
      status: 'approved',
      type: 'adr',
      path: 'applications/x/y/z.md',
    })
    expect(sortKeyOf(document, 'title')).toBe('A title')
    expect(sortKeyOf(document, 'milestone')).toBe('v2')
    expect(sortKeyOf(document, 'stage')).toBeNull()
    expect(sortKeyOf(document, 'status')).toBe('approved')
    expect(sortKeyOf(document, 'type')).toBe('adr')
    expect(sortKeyOf(document, 'path')).toBe('applications/x/y/z.md')
    expect(sortKeyOf(document, 'updated')).toBe('2026-11-02T00:00:00.000Z')
    expect(sortKeyOf(document, 'created')).toBe('2026-11-01T00:00:00.000Z')
  })
})

describe('the prefix of a path', () => {
  test('is the address of a collection, a folder under it, a deeper folder, or a kind alone', () => {
    for (const prefix of [
      'applications',
      'applications/checkout',
      'applications/checkout/prd',
      'applications/checkout/prd/2026/q1',
      'infrastructure/aws-eu-west-1',
      'initiatives/psd2',
    ]) {
      expect(pathPrefix.safeParse(prefix).success, prefix).toBe(true)
    }
  })

  test('tolerates a slash at the start and one at the end, which mean nothing', () => {
    for (const prefix of [
      '/applications/checkout',
      'applications/checkout/',
      '/applications/checkout/',
    ]) {
      expect(pathPrefix.safeParse(prefix).success, prefix).toBe(true)
      expect(prefixIn(prefix)).toBe('applications/checkout')
    }
  })

  test('refuses what a path cannot be made of', () => {
    for (const prefix of [
      '',
      '/',
      '//',
      'applications//checkout',
      'applications/..',
      'applications/checkout/../x',
      'a b',
      'applications/checkout/x y',
      '.hidden',
      'applications/-lead',
      'x'.repeat(1025),
      `a/${'x'.repeat(201)}`,
      'a/\u0000',
      'a/\ud800',
    ]) {
      expect(pathPrefix.safeParse(prefix).success, JSON.stringify(prefix)).toBe(false)
    }
    const fault = pathPrefix.safeParse('applications/..').error?.issues[0]
    expect(fault?.message).toContain('".."')
    expect(pathPrefix.safeParse('/').error?.issues[0]?.message).toBe('is empty')
    expect(pathPrefix.safeParse('a/\u0000').error?.issues[0]?.message).toContain('null character')
  })
})

describe('the filters as the service reads them', () => {
  test('make a list of a filter sent more than once, and of one value sent once', () => {
    const filter = listingFilterIn({
      collection: ['applications/checkout', 'applications/ledger'],
      path: '/applications/checkout/prd/',
      type: 'prd',
      status: ['draft', 'in-review'],
      owner: ['payments-platform', 'alice'],
      tag: 'checkout',
      label: ['team=payments', 'app.kubernetes.io/name=checkout'],
      milestone: ['v2.1'],
      updated_after: '2026-11-01',
      updated_before: '2026-11-30T10:00:00+02:00',
      q: '  reconciliation ',
    })
    expect(filter).toEqual({
      collections: ['applications/checkout', 'applications/ledger'],
      path: 'applications/checkout/prd',
      types: ['prd'],
      statuses: ['draft', 'in-review'],
      owners: ['payments-platform', 'alice'],
      tags: ['checkout'],
      labels: [{ team: 'payments' }, { 'app.kubernetes.io/name': 'checkout' }],
      milestones: ['v2.1'],
      updatedAfter: new Date('2026-11-01T00:00:00.000Z'),
      updatedBefore: new Date('2026-11-30T08:00:00.000Z'),
      text: 'reconciliation',
      deleted: 'exclude',
    })
    expect(listingFilterIn({})).toEqual({ deleted: 'exclude' })
  })

  test('read a day as midnight in UTC', () => {
    expect(listingFilterIn({ updated_after: '2026-11-01' }).updatedAfter).toEqual(
      new Date('2026-11-01T00:00:00.000Z'),
    )
  })

  test('name the documents that are deleted only when asked for', () => {
    expect(listingFilterIn({ include_deleted: 'true' }).deleted).toBe('include')
    expect(listingFilterIn({ include_deleted: 'false' }).deleted).toBe('exclude')
    expect(listingFilterIn({ include_deleted: 'true', only_deleted: 'true' }).deleted).toBe('only')
  })

  test('refuse to ask for the deleted documents alone without the scope of a caller who may delete', () => {
    expect(disagreementIn({ only_deleted: 'true' })).toEqual({
      path: ['only_deleted'],
      message: expect.stringContaining('include_deleted=true'),
    })
    expect(disagreementIn({ only_deleted: 'true', include_deleted: 'true' })).toBeUndefined()
    expect(disagreementIn({ only_deleted: 'false' })).toBeUndefined()
  })

  test('refuse a range of update times that is empty', () => {
    expect(disagreementIn({ updated_after: '2026-11-30', updated_before: '2026-11-01' })).toEqual({
      path: ['updated_before'],
      message: expect.stringContaining('is not after updated_after'),
    })
    // The same day is an empty range too, since a day stops at its midnight and the time before is left out.
    expect(
      disagreementIn({ updated_after: '2026-11-01', updated_before: '2026-11-01' }),
    ).toBeDefined()
    expect(
      disagreementIn({
        updated_after: '2026-11-01T00:00:00Z',
        updated_before: '2026-11-01T00:00:00.000Z',
      }),
    ).toBeDefined()
    expect(
      disagreementIn({ updated_after: '2026-11-01', updated_before: '2026-11-02' }),
    ).toBeUndefined()
    expect(
      disagreementIn({
        updated_after: '2026-11-01T00:00:00Z',
        updated_before: '2026-11-01T00:00:00.001Z',
      }),
    ).toBeUndefined()
    expect(disagreementIn({ updated_after: '2026-11-01' })).toBeUndefined()
    expect(disagreementIn({ updated_before: '2026-11-01' })).toBeUndefined()
  })
})

describe('a day or a date and a time', () => {
  test('takes a day, and a date and a time with its offset', () => {
    for (const value of [
      '2026-11-01',
      '2026-11-01T10:00:00Z',
      '2026-11-01T10:00:00.123Z',
      '2026-11-01T10:00:00+02:00',
      '2026-11-30T23:59:59-05:30',
      '2024-02-29',
      // The first year the store keeps, and a year it writes with fewer digits than four in speech.
      '0001-01-01',
      '0999-12-31',
      '0001-01-01T00:00:00.000Z',
      '0001-01-01T00:00:00-05:00',
      '9999-12-31T23:59:59+05:00',
      '9999-12-31T23:59:59.999999Z',
    ]) {
      expect(dayOrTime.safeParse(value).success, value).toBe(true)
    }
    for (const value of [
      '',
      '2026-13-01',
      '2026-02-30',
      '01/02/2026',
      '2026-11-01T10:00',
      '2026-11-01T10:00:00',
      '2026-11-01 10:00:00Z',
      'yesterday',
      '2026-11-01T10:00:00Z ',
      // The year 0000 is a year to Zod and to JavaScript; the store refused it and the route was a 500.
      '0000-01-01',
      '0000-12-31',
      '0000-01-01T00:00:00Z',
      '0000-01-01T00:00:00.000Z',
      // Offsets that shift the UTC instant into year 0000 or year 10000 also reached PostgreSQL and answered 500.
      '0001-01-01T00:00:00+00:01',
      '0001-01-01T00:00:00+05:00',
      '0001-01-01T00:00:00+23:59',
      '9999-12-31T23:59:59-00:01',
      '9999-12-31T23:59:59-05:00',
      '9999-12-31T23:59:59-23:59',
    ]) {
      expect(dayOrTime.safeParse(value).success, value).toBe(false)
    }
  })

  test('says of the year 0000 that the store does not keep it', () => {
    expect(dayOrTime.safeParse('0000-01-01').error?.issues).toEqual([
      expect.objectContaining({
        code: 'custom',
        message: 'names the year 0000, which the store does not keep. Its first year is 0001',
      }),
    ])
  })
})

describe('the query of the listing', () => {
  const issuesOf = (query: Record<string, string | string[]>) => {
    const read = listDocumentsQuery.safeParse(query)
    return read.success
      ? []
      : read.error.issues.map((issue) => [[...issue.path].join('.'), issue.message] as const)
  }

  test('reads every parameter it names, and no other', () => {
    const read = listDocumentsQuery.safeParse({
      collection: 'applications/checkout',
      path: 'applications/checkout/prd',
      type: ['prd', 'adr'],
      status: 'draft',
      stage: ['not-started', 'implemented'],
      owner: 'payments-platform',
      tag: ['checkout', 'reconciliation'],
      label: ['team=payments', 'area=checkout'],
      classification: 'confidential',
      milestone: 'v2.1',
      updated_after: '2026-11-01',
      updated_before: '2026-11-30',
      q: 'reconciliation',
      include_deleted: 'true',
      only_deleted: 'true',
      sort: 'title:asc',
      limit: 200,
      cursor: 'abc',
      count: 'true',
    })
    expect(read.success).toBe(true)
    // A parameter the route does not read is refused, at the root of the query.
    expect(issuesOf({ bogus: '1' })).toEqual([['', 'Unrecognized key: "bogus"']])
    expect(issuesOf({ status: 'draft', bogus: '1', other: '2' })).toEqual([
      ['', 'Unrecognized keys: "bogus", "other"'],
    ])
  })

  test('reads a filter sent once as one value and sent more than once as its values', () => {
    const once = listDocumentsQuery.safeParse({ status: 'draft' })
    const several = listDocumentsQuery.safeParse({ status: ['draft', 'in-review'] })
    expect(once.success && once.data.status).toBe('draft')
    expect(several.success && several.data.status).toEqual(['draft', 'in-review'])
  })

  test('names the value at fault among those a filter was sent with: by its place where the value carries a rule of form, in words where it names options', () => {
    const notATag =
      'must start with a letter or a digit and use lowercase letters, digits, ":", "+", "#" or "-"'
    expect(issuesOf({ tag: 'Not a tag' })).toEqual([['tag', notATag]])
    expect(issuesOf({ tag: ['a', 'Not a tag'] })).toEqual([['tag.1', notATag]])
    expect(issuesOf({ tag: ['a', 'B', 'C'] })).toEqual([
      ['tag.1', notATag],
      ['tag.2', notATag],
    ])
    expect(issuesOf({ tag: ['a', 'x'.repeat(64)] })).toEqual([
      ['tag.1', 'may be at most 63 characters'],
    ])
    expect(issuesOf({ collection: ['applications/checkout', 'x'] })).toEqual([
      [
        'collection.1',
        'must be the address of a collection: initiatives/<slug>, applications/<slug> or infrastructure/<slug>',
      ],
    ])
    expect(issuesOf({ milestone: ['v1', ''] })).toEqual([['milestone.1', 'is empty']])
    expect(
      issuesOf({ owner: Array.from({ length: 13 }, (_, index) => (index === 12 ? 'Alice' : 'a')) }),
    ).toEqual([
      [
        'owner.12',
        'must be lowercase letters, digits, dots, underscores or hyphens, starting with a letter or a digit',
      ],
    ])
    const notAnOption =
      'Invalid option: expected one of "draft"|"in-review"|"approved"|"rejected"|"withdrawn"|"superseded"|"deprecated"'
    expect(issuesOf({ status: 'bogus' })).toEqual([['status', notAnOption]])
    expect(issuesOf({ status: ['draft', 'bogus', 'in-review'] })).toEqual([
      ['status', `${notAnOption} (the second value)`],
    ])
    expect(issuesOf({ type: ['prd', 'bogus', 'bogus'] })).toEqual([
      [
        'type',
        'Invalid option: expected one of "prd"|"architecture"|"adr"|"rfc"|"runbook"|"guide" (the second value)',
      ],
    ])
    expect(issuesOf({ classification: ['public', 'secret'] })).toEqual([
      [
        'classification',
        'Invalid option: expected one of "public"|"internal"|"confidential"|"restricted" (the second value)',
      ],
    ])
  })

  test('holds at most fifty values in a filter sent more than once', () => {
    const values = Array.from({ length: 50 }, () => 'draft')
    expect(listDocumentsQuery.safeParse({ status: values }).success).toBe(true)
    expect(
      listDocumentsQuery.safeParse({ tag: Array.from({ length: 50 }, () => 'a') }).success,
    ).toBe(true)
    expect(issuesOf({ status: [...values, 'draft'] })).toEqual([
      ['status', 'Too big: expected array to have <=50 items'],
    ])
  })

  test('refuses what is not a label, as a header would', () => {
    expect(
      listDocumentsQuery.safeParse({ label: ['team=payments', 'app.kubernetes.io/name=checkout'] })
        .success,
    ).toBe(true)
    // A label may have an empty value, as a header may write one.
    expect(listDocumentsQuery.safeParse({ label: 'team=' }).success).toBe(true)
    for (const label of [
      'team',
      '=x',
      'a=b=c',
      'Team =Pay',
      '',
      `${'x'.repeat(64)}=v`,
      'team=v alue',
    ]) {
      expect(issuesOf({ label }), label).toEqual([
        ['label', expect.stringContaining('is not a label as a header writes it')],
      ])
    }
    expect(issuesOf({ label: '__proto__=x' })).toEqual([
      ['label', expect.stringContaining('"__proto__" is reserved')],
    ])
  })

  test('refuses a text match that is empty or too long, and text the store could not keep', () => {
    for (const q of ['', '   ', 'x'.repeat(201), '\u0000', '\ud800']) {
      expect(issuesOf({ q }), JSON.stringify(q).slice(0, 20)).toEqual([['q', expect.any(String)]])
    }
    expect(issuesOf({ q: 'x'.repeat(200) })).toEqual([])
    expect(issuesOf({ q: '  pay  ' })).toEqual([])
  })

  test('refuses a milestone that is blank, as the header refuses a milestone that is empty', () => {
    for (const milestone of ['', '   ', '\t\n']) {
      expect(issuesOf({ milestone }), JSON.stringify(milestone)).toEqual([
        ['milestone', 'is empty'],
      ])
      // Among several values, the one at fault is named by its place.
      expect(issuesOf({ milestone: ['v2', '  '] })).toEqual([['milestone.1', 'is empty']])
    }
    expect(issuesOf({ milestone: 'v2' })).toEqual([])
    expect(issuesOf({ milestone: ['v2', 'V1'] })).toEqual([])
  })

  test('refuses a time in the year 0000 on both parameters of time, naming the parameter', () => {
    const message = 'names the year 0000, which the store does not keep. Its first year is 0001'
    expect(issuesOf({ updated_after: '0000-01-01' })).toEqual([['updated_after', message]])
    expect(issuesOf({ updated_before: '0000-12-31T23:59:59Z' })).toEqual([
      ['updated_before', message],
    ])
    // The other parameter is not said to disagree with it.
    expect(issuesOf({ updated_after: '0000-01-01', updated_before: '0001-01-01' })).toEqual([
      ['updated_after', message],
    ])
    expect(issuesOf({ updated_after: '0001-01-01', updated_before: '0002-01-01' })).toEqual([])
    // The folders take the same filters.
    const folderIssues = (query: Record<string, string>) => {
      const read = listFoldersQuery.safeParse(query)
      return read.success
        ? []
        : read.error.issues.map((issue) => [[...issue.path].join('.'), issue.message] as const)
    }
    expect(
      folderIssues({ collection: 'applications/checkout', updated_after: '0000-01-01' }),
    ).toEqual([['updated_after', message]])
    expect(folderIssues({ path: 'applications/checkout', updated_after: '0001-01-01' })).toEqual([])
  })

  test('refuses a sort it does not know, saying what it knows', () => {
    expect(issuesOf({ sort: 'name:asc' })).toEqual([
      [
        'sort',
        expect.stringContaining(
          'Write one of updated, created, title, milestone, path, type, status, stage',
        ),
      ],
    ])
  })

  test('refuses a limit out of bounds, and a flag that is neither true nor false', () => {
    for (const limit of ['0', '201', '-1', '1.5', 'x', '']) {
      expect(issuesOf({ limit }), limit).toEqual([['limit', expect.any(String)]])
    }
    for (const limit of ['1', '50', '200']) expect(issuesOf({ limit })).toEqual([])
    for (const flag of ['include_deleted', 'only_deleted', 'count']) {
      expect(issuesOf({ [flag]: 'TRUE' })).toEqual([
        [flag, 'Invalid option: expected one of "true"|"false"'],
      ])
      expect(issuesOf({ [flag]: '1' })).toEqual([
        [flag, 'Invalid option: expected one of "true"|"false"'],
      ])
    }
  })

  test('keeps its rules when a route gives every parameter its example', () => {
    const shown = listDocumentsQueryShowing({
      limit: 10,
      status: ['draft'],
      sort: 'title:asc',
      updated_after: '2026-11-01',
    })
    expect(
      shown.safeParse({ limit: 5, status: 'draft', updated_before: '2026-11-30' }).success,
    ).toBe(true)
    // An example is checked against its parameter: one that does not fit stops the service when it loads.
    expect(() => listDocumentsQueryShowing({ limit: 0 })).toThrow(
      'An example in the reference does not match its schema',
    )
    expect(() => listDocumentsQueryShowing({ status: 'bogus' })).toThrow(
      'An example in the reference does not match its schema',
    )
    // A rule that spans two parameters is not judged at load: each example is checked against its own parameter.
    expect(() => listDocumentsQueryShowing({ only_deleted: 'true' })).not.toThrow()
    // What the query refuses is refused with the examples on it too.
    expect(shown.safeParse({ bogus: '1' }).success).toBe(false)
    expect(shown.safeParse({ limit: 201 }).success).toBe(false)
    expect(shown.safeParse({ status: Array.from({ length: 51 }, () => 'draft') }).success).toBe(
      false,
    )
    expect(shown.safeParse({ only_deleted: 'true' }).success).toBe(false)
    expect(shown.safeParse({ only_deleted: 'true', include_deleted: 'true' }).success).toBe(true)
    expect(
      shown.safeParse({ updated_after: '2026-11-02', updated_before: '2026-11-01' }).success,
    ).toBe(false)
  })
})

describe('the query of the folders', () => {
  const issuesOf = (query: Record<string, string | string[]>) => {
    const read = listFoldersQuery.safeParse(query)
    return read.success
      ? []
      : read.error.issues.map((issue) => [[...issue.path].join('.'), issue.message] as const)
  }

  test('takes the filters of the listing, a collection and a folder', () => {
    const read = listFoldersQuery.safeParse({
      collection: 'applications/checkout',
      path: '/applications/checkout/prd/',
      status: ['draft', 'in-review'],
      q: 'pay',
    })
    expect(read.success).toBe(true)
    expect(read.success && read.data.path).toBe('/applications/checkout/prd/')
  })

  test('needs a collection or a folder', () => {
    expect(issuesOf({})).toEqual([['', expect.stringContaining('names no folder')]])
    expect(issuesOf({ status: 'draft' })).toEqual([
      ['', expect.stringContaining('names no folder')],
    ])
  })

  test('refuses a folder outside the collection, naming the folder', () => {
    expect(issuesOf({ collection: 'applications/checkout', path: 'applications/ledger' })).toEqual([
      ['path', 'is not in the collection applications/checkout'],
    ])
    expect(
      issuesOf({ collection: 'applications/checkout', path: 'applications/checkout-v2/x' }),
    ).toEqual([['path', 'is not in the collection applications/checkout']])
    for (const path of [
      'applications/checkout',
      '/applications/checkout/',
      'applications/checkout/prd/adr',
    ]) {
      expect(issuesOf({ collection: 'applications/checkout', path })).toEqual([])
    }
    expect(issuesOf({ path: 'applications/checkout/prd' })).toEqual([])
  })

  test('reads one collection, and refuses paging and order', () => {
    expect(issuesOf({ collection: ['applications/checkout', 'applications/ledger'] })).toEqual([
      ['collection', 'Invalid input: expected string, received array'],
    ])
    for (const parameter of ['limit', 'cursor', 'count', 'sort']) {
      expect(issuesOf({ collection: 'applications/checkout', [parameter]: '1' })).toEqual([
        ['', `Unrecognized key: "${parameter}"`],
      ])
    }
    expect(issuesOf({ collection: 'applications/checkout', only_deleted: 'true' })).toEqual([
      ['only_deleted', expect.stringContaining('include_deleted=true')],
    ])
  })
})
