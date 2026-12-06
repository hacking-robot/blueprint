import { describe, expect, test } from 'bun:test'
import { isNotFound } from '@tanstack/react-router'
import { readAddress, writeAddress } from '../src/address'
import {
  ACTIVE_STATUSES,
  bytesOf,
  collectionOf,
  documentAt,
  fileOf,
  folderOf,
  INACTIVE_STATUSES,
  kindOfAddress,
  kindOfSegment,
  needsMe,
  routeOfAddress,
  stepsOf,
} from '../src/documents'
import {
  addressOf,
  directionOf,
  filtered,
  NO_FILTERS,
  ORDERS,
  queryOf,
  readFilters,
  sorted,
  statusesOf,
  toggled,
  writeFilters,
} from '../src/filters'
import { UUID } from '../src/markdown/links'
import { orNotFound } from '../src/not-found'
import { ago, dayOf } from '../src/time'
import { aDocument, aRefusal, IDs } from './helpers/fixtures'

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

describe('a time on a screen', () => {
  test('a day is written by its name', () => {
    // Noon of that day in UTC: the same day where the browser stands, from UTC-10 to UTC+11.
    expect(dayOf('2026-11-20T12:00:00.000Z')).toBe('20 November 2026')
  })
  test('a time that cannot be read is written as it is', () => {
    expect(dayOf('not a time')).toBe('not a time')
  })
  const now = Date.parse('2026-12-05T21:40:00.000Z')
  const at = (ms: number): string => new Date(now - ms).toISOString()
  test('what is recent is written as how long ago', () => {
    expect(ago(at(30_000), now)).toBe('just now')
    expect(ago(at(MINUTE), now)).toBe('1 minute ago')
    expect(ago(at(5 * MINUTE + 59_000), now)).toBe('5 minutes ago')
    expect(ago(at(3 * HOUR), now)).toBe('3 hours ago')
    expect(ago(at(DAY), now)).toBe('1 day ago')
    expect(ago(at(29 * DAY + HOUR), now)).toBe('29 days ago')
  })
  test('what is older is written as its day, and so is a time ahead of the clock of the browser', () => {
    expect(ago(at(30 * DAY), now)).toBe(dayOf(at(30 * DAY)))
    expect(ago('2027-01-01T12:00:00.000Z', now)).toBe('1 January 2027')
  })
  test('a time that cannot be read is written as it is', () => {
    expect(ago('later', now)).toBe('later')
  })
  test('the clock of the browser is read when none is given', () => {
    expect(ago(new Date().toISOString())).toBe('just now')
  })
})

describe('the kinds of collection', () => {
  test('a segment of the address names a kind, and what is not one of the three names none', () => {
    expect(kindOfSegment('applications')).toEqual({
      kind: 'application',
      segment: 'applications',
      label: 'Applications',
    })
    expect(kindOfSegment('Application')).toBeUndefined()
    expect(kindOfSegment('')).toBeUndefined()
  })
  test('the kind of a collection is read from the first part of its address', () => {
    expect(kindOfAddress('initiatives/psd2')?.label).toBe('Initiatives')
    expect(kindOfAddress('infrastructure/kafka')?.kind).toBe('infrastructure')
    expect(kindOfAddress('teams/checkout')).toBeUndefined()
  })
  test('the route of a collection encodes each part of its address', () => {
    expect(routeOfAddress('applications/checkout')).toBe('/c/applications/checkout')
    expect(routeOfAddress('initiatives/psd 2')).toBe('/c/initiatives/psd%202')
  })
})

describe('the statuses', () => {
  test('the active ones are draft, in review and approved; the rest are left out by the chip', () => {
    expect([...ACTIVE_STATUSES]).toEqual(['draft', 'in-review', 'approved'])
    expect([...INACTIVE_STATUSES]).toEqual(['rejected', 'withdrawn', 'superseded', 'deprecated'])
  })
})

describe('who a document in review needs', () => {
  test('one of its reviewers; and when it names none, one of its owners', () => {
    const withReviewers = aDocument({ reviewers: ['bob', 'carol'], owners: ['payments-platform'] })
    expect(needsMe(withReviewers, 'carol')).toBe(true)
    // An owner is not needed when the document names its reviewers.
    expect(needsMe(withReviewers, 'payments-platform')).toBe(false)
    const withoutReviewers = aDocument({ reviewers: [] })
    expect(needsMe(withoutReviewers, 'payments-platform')).toBe(true)
    expect(needsMe(withoutReviewers, 'dora')).toBe(false)
  })
})

describe('the parts of a path', () => {
  test('the folder of a path is what stands before its last part', () => {
    expect(folderOf('applications/checkout/prd/checkout-v2.md')).toBe('applications/checkout/prd')
    expect(folderOf('checkout-v2.md')).toBe('')
  })
  test('the name of the file is the last part', () => {
    expect(fileOf('applications/checkout/prd/checkout-v2.md')).toBe('checkout-v2.md')
    expect(fileOf('checkout-v2.md')).toBe('checkout-v2.md')
  })
  test('the collection of a document is the first two parts of its path', () => {
    expect(collectionOf('infrastructure/kafka/runbooks/restart.md')).toBe('infrastructure/kafka')
    expect(collectionOf('infrastructure')).toBe('infrastructure')
  })
  test('the steps are the folders after the collection, each with the path that opens it', () => {
    expect(stepsOf('applications/checkout/prd/arch/checkout-v2.md')).toEqual([
      { name: 'prd', path: 'applications/checkout/prd' },
      { name: 'arch', path: 'applications/checkout/prd/arch' },
    ])
    expect(stepsOf('applications/checkout/runbook.md')).toEqual([])
  })
})

describe('the address of a document', () => {
  test('an id names the current revision', () => {
    expect(documentAt(IDs.prd)).toEqual({ kind: 'document', id: IDs.prd })
    // The API gives ids in small letters; the address is read whatever the case.
    expect(documentAt(IDs.prd.toUpperCase())).toEqual({ kind: 'document', id: IDs.prd })
  })
  test('an id, v and a count from one name one revision', () => {
    expect(documentAt(`${IDs.prd}/v/2`)).toEqual({ kind: 'revision', id: IDs.prd, revision: 2 })
    expect(documentAt(`${IDs.prd}/v/12`)).toEqual({ kind: 'revision', id: IDs.prd, revision: 12 })
    // As far as the API keeps a count: four bytes.
    expect(documentAt(`${IDs.prd}/v/2147483647`)).toEqual({
      kind: 'revision',
      id: IDs.prd,
      revision: 2147483647,
    })
  })
  test('anything else is a reference, which the API resolves', () => {
    expect(documentAt('applications/checkout/prd/checkout-v2.md')).toEqual({
      kind: 'reference',
      reference: 'applications/checkout/prd/checkout-v2.md',
    })
    expect(documentAt(`${IDs.prd}/v/0`)).toEqual({ kind: 'reference', reference: `${IDs.prd}/v/0` })
    expect(documentAt(`${IDs.prd}/v/02`)).toEqual({
      kind: 'reference',
      reference: `${IDs.prd}/v/02`,
    })
    expect(documentAt(`${IDs.prd}/v/x`)).toEqual({ kind: 'reference', reference: `${IDs.prd}/v/x` })
    // Found in Chrome 158 in the first review of P4 (2026-12-06): a count beyond what the API keeps was asked of it
    // as a revision, and the page said "Request validation failed", with a Retry.
    expect(documentAt(`${IDs.prd}/v/2147483648`)).toEqual({
      kind: 'reference',
      reference: `${IDs.prd}/v/2147483648`,
    })
    expect(documentAt(`${IDs.prd}/v/99999999999999999999`)).toEqual({
      kind: 'reference',
      reference: `${IDs.prd}/v/99999999999999999999`,
    })
    expect(documentAt(`${IDs.prd}/edit`)).toEqual({
      kind: 'reference',
      reference: `${IDs.prd}/edit`,
    })
    expect(documentAt(`${IDs.prd}/v/2/x`)).toEqual({
      kind: 'reference',
      reference: `${IDs.prd}/v/2/x`,
    })
    expect(documentAt('')).toEqual({ kind: 'reference', reference: '' })
  })
  test('an id is a UUID as the service gives it', () => {
    expect(UUID.test('01a228c4-0000-7000-8000-000000000001')).toBe(true)
    expect(UUID.test('01a228c4-0000-7000-8000-00000000000')).toBe(false)
  })
})

describe('a size in bytes', () => {
  test('as the screens write it', () => {
    expect(bytesOf(0)).toBe('0 B')
    expect(bytesOf(512)).toBe('512 B')
    expect(bytesOf(5_120)).toBe('5 KB')
    expect(bytesOf(1_048_576)).toBe('1.0 MB')
    expect(bytesOf(5 * 1_048_576 + 200_000)).toBe('5.2 MB')
    expect(bytesOf(12 * 1_048_576)).toBe('12 MB')
  })
})

describe('the filters kept in the address', () => {
  test('nothing in the address is the chip alone', () => {
    expect(readFilters({})).toEqual(NO_FILTERS)
  })
  test('what the address holds is read back, each value one the API knows and once', () => {
    expect(
      readFilters({
        path: 'applications/checkout/prd',
        type: 'prd, adr,prd',
        status: 'approved',
        stage: 'in-progress',
        active: 'false',
        sort: 'title:asc',
      }),
    ).toEqual({
      path: 'applications/checkout/prd',
      type: ['prd', 'adr'],
      status: ['approved'],
      stage: ['in-progress'],
      active: false,
      sort: 'title:asc',
    })
  })
  test('what is not a value the API knows is left out: an address is written by anyone', () => {
    expect(
      readFilters({ type: ['prd'], status: 'signed', stage: 'done', sort: 'size:asc', path: 7 }),
    ).toEqual({
      ...NO_FILTERS,
      // A value written in another shape is not the word `false`.
      active: true,
    })
    expect(readFilters({ active: 'FALSE' }).active).toBe(true)
  })
  test('an order without a direction is the one the column is listed in by default', () => {
    expect(readFilters({ sort: 'updated' }).sort).toBe('updated:desc')
    expect(readFilters({ sort: 'title' }).sort).toBe('title:asc')
    expect(readFilters({ sort: 'title:sideways' }).sort).toBe('')
    expect(readFilters({ sort: 3 }).sort).toBe('')
  })
  test('what is empty, or as it is by default, is left out of the address', () => {
    expect(writeFilters(NO_FILTERS)).toEqual({})
    expect(
      writeFilters({
        path: 'a/b',
        type: ['prd', 'adr'],
        status: ['approved'],
        stage: ['in-progress'],
        active: false,
        sort: 'title:asc',
      }),
    ).toEqual({
      path: 'a/b',
      type: 'prd,adr',
      status: 'approved',
      stage: 'in-progress',
      active: 'false',
      sort: 'title:asc',
    })
  })
  test('a round trip keeps the filters', () => {
    const filters = readFilters({ type: 'adr', sort: 'stage:desc', active: 'false', path: 'x/y' })
    expect(readFilters(writeFilters(filters))).toEqual(filters)
  })
})

describe('what the API is asked for', () => {
  test('the statuses: those chosen, and with the chip on, the active ones alone', () => {
    expect(statusesOf(NO_FILTERS)).toEqual(['draft', 'in-review', 'approved'])
    expect(statusesOf({ ...NO_FILTERS, status: ['approved', 'rejected'] })).toEqual(['approved'])
    // Every status asked for by name is as if none were, for the chip leaves out what it leaves out.
    expect(
      statusesOf({
        ...NO_FILTERS,
        status: [
          'draft',
          'in-review',
          'approved',
          'rejected',
          'withdrawn',
          'superseded',
          'deprecated',
        ],
      }),
    ).toEqual(['draft', 'in-review', 'approved'])
    expect(statusesOf({ ...NO_FILTERS, active: false, status: ['rejected'] })).toEqual(['rejected'])
    expect(
      statusesOf({
        ...NO_FILTERS,
        active: false,
        status: [
          'draft',
          'in-review',
          'approved',
          'rejected',
          'withdrawn',
          'superseded',
          'deprecated',
        ],
      }),
    ).toEqual([])
    // The active statuses asked for by name are the three the chip leaves in.
    expect(statusesOf({ ...NO_FILTERS, status: ['draft', 'in-review', 'approved'] })).toEqual([
      'draft',
      'in-review',
      'approved',
    ])
  })
  test('the first page, with the count, and only what is set', () => {
    expect(queryOf(NO_FILTERS, 'applications/checkout')).toEqual({
      collection: 'applications/checkout',
      status: ['draft', 'in-review', 'approved'],
      limit: 25,
      count: 'true',
    })
    expect(
      queryOf(
        {
          path: 'applications/checkout/prd',
          type: ['adr'],
          status: [],
          stage: ['in-progress'],
          active: false,
          sort: 'title:asc',
        },
        'applications/checkout',
      ),
    ).toEqual({
      collection: 'applications/checkout',
      path: 'applications/checkout/prd',
      type: ['adr'],
      stage: ['in-progress'],
      sort: 'title:asc',
      limit: 25,
      count: 'true',
    })
  })
  test('whether a filter is set besides the chip', () => {
    expect(filtered(NO_FILTERS)).toBe(false)
    expect(filtered({ ...NO_FILTERS, path: 'a/b' })).toBe(true)
    expect(filtered({ ...NO_FILTERS, type: ['adr'] })).toBe(true)
    expect(filtered({ ...NO_FILTERS, status: ['draft'] })).toBe(true)
    expect(filtered({ ...NO_FILTERS, stage: ['deferred'] })).toBe(true)
    expect(filtered({ ...NO_FILTERS, active: false, sort: 'title:asc' })).toBe(false)
  })
  test('the part of the address the listing depends on', () => {
    expect(addressOf(NO_FILTERS)).not.toBe(addressOf({ ...NO_FILTERS, sort: 'title:asc' }))
    expect(addressOf({ ...NO_FILTERS, type: ['prd'] })).toBe(
      addressOf({ ...NO_FILTERS, type: ['prd'] }),
    )
  })
})

describe('the order of the table', () => {
  test('the columns, and that a column that is not one of them changes nothing', () => {
    expect(ORDERS.map((order) => order.field)).toEqual([
      'updated',
      'title',
      'type',
      'status',
      'stage',
    ])
    expect(sorted(NO_FILTERS, 'owners')).toBe(NO_FILTERS)
  })
  test('a column that was not the order becomes it, newest first for a time and ascending for the rest', () => {
    expect(sorted(NO_FILTERS, 'updated').sort).toBe('updated:desc')
    expect(sorted(NO_FILTERS, 'title').sort).toBe('title:asc')
    expect(sorted({ ...NO_FILTERS, sort: 'title:asc' }, 'stage').sort).toBe('stage:asc')
  })
  test('the column that was the order is reversed', () => {
    expect(sorted({ ...NO_FILTERS, sort: 'title:asc' }, 'title').sort).toBe('title:desc')
    expect(sorted({ ...NO_FILTERS, sort: 'title:desc' }, 'title').sort).toBe('title:asc')
  })
  test('the direction of a column now, and nothing where the column is not the order', () => {
    const filters = { ...NO_FILTERS, sort: 'title:asc' }
    expect(directionOf(filters, 'title')).toBe('ascending')
    expect(directionOf({ ...filters, sort: 'title:desc' }, 'title')).toBe('descending')
    expect(directionOf(filters, 'updated')).toBeUndefined()
  })
})

describe('a value switched in a filter', () => {
  test('added where it was not, in the order of the list of the API', () => {
    const once = toggled(NO_FILTERS, 'type', 'adr')
    expect(once.type).toEqual(['adr'])
    expect(toggled(once, 'type', 'prd').type).toEqual(['prd', 'adr'])
    expect(toggled(toggled(NO_FILTERS, 'status', 'rejected'), 'status', 'draft').status).toEqual([
      'draft',
      'rejected',
    ])
    expect(toggled(NO_FILTERS, 'stage', 'deferred').stage).toEqual(['deferred'])
  })
  test('taken out where it was', () => {
    expect(toggled({ ...NO_FILTERS, type: ['prd', 'adr'] }, 'type', 'prd').type).toEqual(['adr'])
    expect(toggled({ ...NO_FILTERS, status: ['draft'] }, 'status', 'draft').status).toEqual([])
    expect(toggled({ ...NO_FILTERS, stage: ['deferred'] }, 'stage', 'deferred').stage).toEqual([])
  })
})

describe('a read the API refused with 404', () => {
  test('gives what was read', async () => {
    expect(await orNotFound(async () => 'read')).toBe('read')
  })
  test('is no page', async () => {
    const error = await orNotFound(async () => {
      throw aRefusal(404, 'Not Found', { detail: 'No such document' })
    }).catch((caught: unknown) => caught)
    expect(isNotFound(error)).toBe(true)
  })
  test('every other refusal is thrown on, to the error boundary of the root', async () => {
    const refused = aRefusal(503, 'Service not ready')
    expect(
      await orNotFound(async () => {
        throw refused
      }).catch((caught: unknown) => caught),
    ).toBe(refused)
    const failed = new TypeError('not an answer of the API')
    expect(
      await orNotFound(async () => {
        throw failed
      }).catch((caught: unknown) => caught),
    ).toBe(failed)
  })
})

describe('what an address holds after its path', () => {
  test('read as text whatever it looks like, as the default of TanStack Router does not', () => {
    // The default reads a value as JSON (measured on 2026-12-06 with router-core 1.171.39): `false` was a boolean and
    // `123` a number, which no filter reads.
    expect(readAddress('?active=false&path=123&status=in-review')).toEqual({
      active: 'false',
      path: '123',
      status: 'in-review',
    })
    expect(readAddress('active=%22false%22')).toEqual({ active: '"false"' })
    expect(readAddress('')).toEqual({})
    expect(readAddress('?q=a%2Bb&empty=&space=a%20b')).toEqual({
      q: 'a+b',
      empty: '',
      space: 'a b',
    })
    // A key written twice keeps its last value.
    expect(readAddress('?a=1&a=2')).toEqual({ a: '2' })
  })
  test('written as text, quoted by no one', () => {
    expect(
      writeAddress({ active: 'false', path: 'applications/checkout/prd', sort: 'title:asc' }),
    ).toBe('?active=false&path=applications%2Fcheckout%2Fprd&sort=title%3Aasc')
    expect(writeAddress({ q: 'a+b', space: 'a b' })).toBe('?q=a%2Bb&space=a+b')
    // What is not a string is written as JSON, as TanStack Router writes it; what is undefined is left out.
    expect(writeAddress({ ids: ['a', 'b'], none: undefined })).toBe('?ids=%5B%22a%22%2C%22b%22%5D')
    expect(writeAddress({})).toBe('')
  })
  test('what is written is read as it was', () => {
    const search = { path: '123', active: 'false', status: 'in-review', sort: 'title:asc' }
    expect(readAddress(writeAddress(search))).toEqual(search)
  })
})
