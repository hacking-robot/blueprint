import { describe, expect, test } from 'bun:test'
import {
  type AuditAction,
  auditActions,
  auditCursorAfter,
  auditFilterIn,
  auditMayRepeat,
  auditMicrosIn,
  auditPositionIn,
  auditTimeIn,
  listAuditQuery,
  listAuditQueryShowing,
  storedTimeIn,
} from '../../src/domain/audit'
import { cursorOf } from '../../src/domain/cursor'
import { EXAMPLES } from '../../src/routes/openapi'

/**
 * The rules of the query of the audit log (R1.13; architecture.md, section
 * 9.8), written once for the domain: what it reads, what it refuses, and the
 * cursor. The store is held to the same rules by the integration tests.
 */

const DOCUMENT = '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a'
const CLIENT = '01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a'
const EVENT = '01a228d2-b3f8-7e41-9a6b-9a0b1c2d3e4f'
const STORED = '2026-11-29T19:40:27.123456Z'

const issuesOf = (query: unknown) => {
  const parsed = listAuditQuery.safeParse(query)
  return parsed.success
    ? []
    : parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message }))
}

describe('the actions of the audit log', () => {
  test('are the actions the services write, and no others', async () => {
    const written = new Set<string>()
    for (const file of new Bun.Glob('src/services/**/*.ts').scanSync('.')) {
      const text = await Bun.file(file).text()
      for (const match of text.matchAll(/'((?:collection|client|document|asset|job)\.[a-z_]+)'/g)) {
        written.add(match[1] ?? '')
      }
    }
    // A service that writes an action the list does not hold does not compile; a member of the list that nothing writes is caught here.
    expect([...written].sort()).toEqual([...auditActions].sort())
    expect(auditActions).toHaveLength(18)
    // Every one is of a part of the service, by its name.
    for (const action of auditActions) expect(action).toMatch(/^[a-z]+\.[a-z_]+$/)
    const listed: readonly AuditAction[] = auditActions
    expect(listed).toContain('document.approval_refused')
  })
})

describe('the query of the audit log', () => {
  test('reads every parameter, a number from the text of a limit, and the filters as the service compares them', () => {
    const parsed = listAuditQuery.parse({
      document: DOCUMENT,
      client: CLIENT,
      actor: ['my-pipeline', 'alice'],
      action: ['document.deleted', 'document.moved'],
      from: '2026-11-29',
      to: '2026-11-30T10:00:00Z',
      limit: '7',
      cursor: 'a-cursor',
    })
    expect(parsed.limit).toBe(7)
    expect(parsed.cursor).toBe('a-cursor')
    expect(auditFilterIn(parsed)).toEqual({
      documentId: DOCUMENT,
      clientId: CLIENT,
      actors: ['my-pipeline', 'alice'],
      actions: ['document.deleted', 'document.moved'],
      // A day counts from its midnight in UTC, normalised to microseconds for PostgreSQL.
      from: '2026-11-29T00:00:00.000000Z',
      to: '2026-11-30T10:00:00.000000Z',
    })
  })

  test('reads a filter sent once as one value, and nothing as an empty filter', () => {
    const one = listAuditQuery.parse({ actor: 'alice', action: 'job.retried' })
    expect(auditFilterIn(one)).toEqual({ actors: ['alice'], actions: ['job.retried'] })
    expect(auditFilterIn(listAuditQuery.parse({}))).toEqual({})
  })

  test('reads a day with an offset as the same instant, keeping microsecond precision', () => {
    const { from, to } = auditFilterIn(
      listAuditQuery.parse({
        from: '2026-12-01T20:00:00.123456-05:00',
        to: '2026-12-03',
      }),
    )
    expect(from).toBe('2026-12-02T01:00:00.123456Z')
    expect(to).toBe('2026-12-03T00:00:00.000000Z')
    // Offsets beyond ±15:59 normalise to UTC; pre-1970 and sub-microsecond inputs ceil cleanly.
    expect(auditTimeIn('2026-11-29T10:00:00.123456+23:59')).toBe('2026-11-28T10:01:00.123456Z')
    expect(auditTimeIn('0001-01-01T00:00:00.000001Z')).toBe('0001-01-01T00:00:00.000001Z')
    expect(auditTimeIn('2026-11-29T23:59:59.9999991Z')).toBe('2026-11-30T00:00:00.000000Z')
    expect(auditTimeIn('9999-12-31T23:59:59.9999991Z')).toBe('10000-01-01T00:00:00.000000Z')
    // Normalising a year-10000 ceiling stays idempotent and round-trips through auditMicrosIn.
    const ceiled = auditTimeIn('9999-12-31T23:59:59.9999999Z')
    expect(ceiled).toBe('10000-01-01T00:00:00.000000Z')
    expect(auditMicrosIn(ceiled)).toBe(auditMicrosIn('9999-12-31T23:59:59.9999999Z'))
    expect(auditTimeIn(ceiled)).toBe(ceiled)
    // Malformed strings fail loudly rather than silently clamping to year 0001.
    expect(() => auditTimeIn('not-a-time')).toThrow()
    expect(() => auditMicrosIn('2026-99-99')).toThrow()
  })

  test('normalises long zero-prefixed fractional seconds in linear time', () => {
    const longZeroFraction = `2026-11-29T10:00:00.${'0'.repeat(100_000)}1Z`
    const started = performance.now()
    const parsed = listAuditQuery.parse({ from: longZeroFraction, to: '2026-11-30' })
    const filter = auditFilterIn(parsed)
    const elapsedMs = performance.now() - started
    expect(filter.from).toBe('2026-11-29T10:00:00.000001Z')
    expect(elapsedMs).toBeLessThan(250)
  })

  test('may send actor and action more than once, and nothing else twice', () => {
    expect(auditMayRepeat).toEqual(['actor', 'action'])
  })

  test('refuses a parameter it does not name, at the root of the query', () => {
    expect(issuesOf({ type: 'prd' })).toEqual([
      { path: [], message: expect.stringContaining('type') },
    ])
    expect(issuesOf({ document_id: DOCUMENT })[0]?.path).toEqual([])
  })

  test('refuses an identifier that is no UUID, at the filter that names it', () => {
    for (const name of ['document', 'client']) {
      const issues = issuesOf({ [name]: 'checkout' })
      expect(issues, name).toHaveLength(1)
      expect(issues[0]?.path, name).toEqual([name])
      expect(issues[0]?.message, name).toContain('UUID')
    }
  })

  test('reads an actor as the log keeps it, and refuses one that is empty, too long, or not text the store keeps', () => {
    // The name of an account and of a client is a slug, and a client made by the script is recorded under `cli:` and the name of an account of the operating system, which no slug is.
    for (const actor of ['alice', 'my-pipeline', 'cli:david', 'cli:jane.doe', 'Alice']) {
      expect(issuesOf({ actor }), actor).toEqual([])
    }
    // A name that matches nothing answers an empty page; it is no fault of the request.
    for (const [actor, contains] of [
      ['', 'empty'],
      ['a'.repeat(129), 'longer than'],
      ['a\u0000b', 'null character'],
    ] as const) {
      const issues = issuesOf({ actor })
      expect(issues[0]?.path, JSON.stringify(actor)).toEqual(['actor'])
      expect(issues[0]?.message, JSON.stringify(actor)).toContain(contains)
    }
    expect(issuesOf({ actor: 'a'.repeat(128) })).toEqual([])
    // A value at fault among several is named where it stands.
    expect(issuesOf({ actor: ['alice', ''] })[0]?.path).toEqual(['actor', 1])
    const action = issuesOf({ action: 'document.updatd' })[0]
    expect(action?.path).toEqual(['action'])
    // The message names what may be sent.
    expect(action?.message).toContain('document.updated')
    const actions = issuesOf({ action: ['document.deleted', 'job.retry'] })[0]
    expect(actions?.path).toEqual(['action'])
    expect(actions?.message).toContain('(the second value)')
    // An empty list is no value.
    expect(issuesOf({ actor: [] })).toHaveLength(1)
  })

  test('refuses a time that is neither a day nor a date and a time, and years outside 0001..9999 in UTC', () => {
    for (const name of ['from', 'to']) {
      for (const value of [
        'yesterday',
        '2026-13-01',
        '2026-11-29T10:00',
        '0000-01-01',
        '0000-01-01T00:00:00Z',
        '0001-01-01T00:00:00+05:00',
        '9999-12-31T23:59:59-05:00',
      ]) {
        const issues = issuesOf({ [name]: value })
        expect(issues, `${name}=${value}`).toHaveLength(1)
        expect(issues[0]?.path, `${name}=${value}`).toEqual([name])
      }
    }
  })

  test('refuses a to that is not after from, at to, since no event can be between them', () => {
    for (const [from, to] of [
      ['2026-11-29', '2026-11-29'],
      ['2026-11-30', '2026-11-29'],
      ['2026-11-29T10:00:00Z', '2026-11-29T10:00:00.000Z'],
      ['2026-11-29T10:00:00Z', '2026-11-29T05:00:00-05:00'],
      ['2026-11-29T10:00:00.000200Z', '2026-11-29T10:00:00.000100Z'],
      ['2026-11-29T10:00:00.000100Z', '2026-11-29T10:00:00.0001000Z'],
    ]) {
      const issues = issuesOf({ from, to })
      expect(issues, `${from} … ${to}`).toEqual([
        { path: ['to'], message: expect.stringContaining('is not after from') },
      ])
    }
    // A microsecond, millisecond or day apart is a range.
    expect(issuesOf({ from: '2026-11-29', to: '2026-11-30' })).toEqual([])
    expect(issuesOf({ from: '2026-11-29T10:00:00Z', to: '2026-11-29T10:00:00.001Z' })).toEqual([])
    expect(
      issuesOf({ from: '2026-11-29T10:00:00.000100Z', to: '2026-11-29T10:00:00.000200Z' }),
    ).toEqual([])
    // One bound alone needs nothing.
    expect(issuesOf({ from: '2026-11-29' })).toEqual([])
    expect(issuesOf({ to: '2026-11-29' })).toEqual([])
  })

  test('refuses a page size out of range, and an empty or a long cursor', () => {
    for (const [limit, contains] of [
      ['0', '1 or more'],
      ['201', 'at most 200'],
      ['-1', '1 or more'],
      ['2.5', 'whole number'],
      ['abc', 'number'],
    ] as const) {
      const issues = issuesOf({ limit })
      expect(issues[0]?.path, limit).toEqual(['limit'])
      expect(issues[0]?.message, limit).toContain(contains)
    }
    expect(issuesOf({ limit: '200' })).toEqual([])
    expect(issuesOf({ limit: '1' })).toEqual([])
    expect(issuesOf({ cursor: '' })[0]?.message).toContain('empty')
    expect(issuesOf({ cursor: 'x'.repeat(257) })[0]?.message).toContain('longer than')
    expect(issuesOf({ cursor: 'x'.repeat(256) })).toEqual([])
  })

  test('accepts the request of the examples, as a route validates it', () => {
    const showing = listAuditQueryShowing(EXAMPLES.auditList.request)
    const parsed = showing.safeParse(EXAMPLES.auditList.request)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.action).toEqual(['document.updated', 'document.moved'])
      expect(parsed.data.cursor).toBe(EXAMPLES.auditList.request.cursor)
    }
  })
})

describe('the cursor of the audit log', () => {
  const position = { ts: STORED, id: EVENT.toUpperCase() }

  test('names the time of the last event as the store keeps it, and its identifier, and is read back as it was made', () => {
    const cursor = auditCursorAfter(position)
    expect(cursor.length).toBeLessThan(256)
    expect(auditPositionIn(cursor)).toEqual({ ts: STORED, id: EVENT })
    // Opaque: a client reads nothing into it.
    expect(cursor).not.toContain(STORED)
  })

  test('is refused when it is not one the service gave: not a cursor at all, or one without a time and an identifier', () => {
    for (const cursor of [
      '',
      'bm90IGEgY3Vyc29y',
      cursorOf({ id: EVENT }),
      cursorOf({ ts: STORED }),
      cursorOf({ ts: 1, id: EVENT }),
      cursorOf({ ts: STORED, id: 7 }),
      // An identifier that is no UUID.
      cursorOf({ ts: STORED, id: 'ffffffff-7e41-9a6b-8f2d-fffffffffff' }),
      cursorOf({ ts: STORED, id: 'not-a-uuid' }),
    ]) {
      expect(auditPositionIn(cursor), cursor).toBeUndefined()
    }
  })

  test('is refused when its time is not one the store keeps: cut to the millisecond, of another precision, with an offset, or not a moment', () => {
    // The time of an event is written by the clock of the database, to the microsecond. A cursor cut to the millisecond would skip every event that shares the last millisecond of a page.
    for (const ts of [
      '2026-11-29T19:40:27.123Z',
      '2026-11-29T19:40:27Z',
      '2026-11-29T19:40:27.1234Z',
      '2026-11-29T19:40:27.1234567Z',
      '2026-11-29T19:40:27.123456+00:00',
      '2026-11-29 19:40:27.123456',
      '2026-11-29T20:40:27.123456+01:00',
      '0000-01-01T00:00:00.000000Z',
      // Not a date.
      '2026-02-30T00:00:00.000000Z',
      '2026-13-01T00:00:00.000000Z',
      '2026-11-32T00:00:00.000000Z',
      '2026-11-29T25:00:00.000000Z',
      '2026-11-29T19:61:00.000000Z',
      '2026-11-29T19:40:61.000000Z',
    ]) {
      expect(storedTimeIn(ts), ts).toBe(false)
      expect(auditPositionIn(cursorOf({ ts, id: EVENT })), ts).toBeUndefined()
    }
    // The same time at another precision is refused, where the first 23 characters are the same.
    expect(STORED.slice(0, 23)).toBe('2026-11-29T19:40:27.123')
    expect(auditPositionIn(cursorOf({ ts: `${STORED.slice(0, 23)}Z`, id: EVENT }))).toBeUndefined()
  })

  test('reads the last moment of a day and the first of the one after, and every digit of the fraction', () => {
    for (const ts of [
      STORED,
      '2026-11-29T23:59:59.999999Z',
      '2026-11-30T00:00:00.000000Z',
      '2028-02-29T00:00:00.000000Z',
      '0001-01-01T00:00:00.000000Z',
      '9999-12-31T23:59:59.999999Z',
    ]) {
      expect(storedTimeIn(ts), ts).toBe(true)
      expect(auditPositionIn(cursorOf({ ts, id: EVENT }))).toEqual({ ts, id: EVENT })
    }
    // 2026 and 2027 are no leap years.
    expect(storedTimeIn('2026-02-29T00:00:00.000000Z')).toBe(false)
    expect(storedTimeIn('2027-02-29T00:00:00.000000Z')).toBe(false)
  })
})
