import { describe, expect, test } from 'bun:test'
import {
  backoffMs,
  errorOf,
  JOB_BACKOFF_SECONDS,
  jobCursorAfter,
  jobInCursor,
  listJobsQuery,
  MAX_ERROR_LENGTH,
  MAX_JOB_ATTEMPTS,
} from '../../src/domain/jobs'

/**
 * The rules of a job that need no store (R1.9; architecture.md, D-11 and
 * section 9.3): the backoff, the text of an error, the cursor of the list,
 * and what the list is asked.
 */

const ATTEMPTS_AFTER_A_FAILURE = [1, 2, 3, 4]

describe('the backoff of a job', () => {
  test('waits 5, 30, 120 and 600 seconds after each failure, exponential (D-11)', () => {
    expect([...JOB_BACKOFF_SECONDS]).toEqual([5, 30, 120, 600])
    // The whole of the wait at the top of the randomness.
    expect(ATTEMPTS_AFTER_A_FAILURE.map((failed) => backoffMs(failed, () => 1))).toEqual([
      5_000, 30_000, 120_000, 600_000,
    ])
    // Half of it at the bottom: the wait is never shorter than half of itself.
    expect(ATTEMPTS_AFTER_A_FAILURE.map((failed) => backoffMs(failed, () => 0))).toEqual([
      2_500, 15_000, 60_000, 300_000,
    ])
    expect(ATTEMPTS_AFTER_A_FAILURE.map((failed) => backoffMs(failed, () => 0.5))).toEqual([
      3_750, 22_500, 90_000, 450_000,
    ])
  })

  test('has one step for each failure that is followed by another attempt', () => {
    // The fifth attempt makes a job dead, so nothing waits after it.
    expect(JOB_BACKOFF_SECONDS.length === MAX_JOB_ATTEMPTS - 1).toBe(true)
  })

  test('counts no failure as the first, and no number beyond its steps as the last', () => {
    expect(backoffMs(0, () => 1)).toBe(5_000)
    expect(backoffMs(-3, () => 1)).toBe(5_000)
    expect(backoffMs(MAX_JOB_ATTEMPTS, () => 1)).toBe(600_000)
    expect(backoffMs(99, () => 1)).toBe(600_000)
  })

  test('reads a randomness outside the unit interval as its nearest bound', () => {
    expect(backoffMs(1, () => -1)).toBe(2_500)
    expect(backoffMs(1, () => 7)).toBe(5_000)
  })

  test('lands between half of the wait and the whole of it', () => {
    for (let n = 0; n < 300; n += 1) {
      const ms = backoffMs(2)
      expect(ms).toBeGreaterThanOrEqual(15_000)
      expect(ms).toBeLessThanOrEqual(30_000)
    }
  })
})

describe('why an attempt failed, as last_error keeps it', () => {
  test('is the name and the message of the error', () => {
    expect(errorOf(new TypeError('a is not a function'))).toBe('TypeError: a is not a function')
    expect(errorOf(new Error('the file is not there'))).toBe('Error: the file is not there')
  })

  test('is on one line, however the message was written', () => {
    const many = new Error('the first line\n  the second\tline\r\nand a third  ')
    expect(errorOf(many)).toBe('Error: the first line the second line and a third')
  })

  test('is the value itself when it is no error', () => {
    expect(errorOf('a string that was thrown')).toBe('a string that was thrown')
    expect(errorOf(42)).toBe('42')
    expect(errorOf(null)).toBe('null')
    expect(errorOf(undefined)).toBe('undefined')
  })

  test('is cut to the length the store keeps, with an ellipsis', () => {
    const kept = errorOf(new Error('x'.repeat(MAX_ERROR_LENGTH * 5)))
    expect(kept.length).toBe(MAX_ERROR_LENGTH)
    expect(kept.endsWith('…')).toBe(true)
    expect(kept.startsWith('Error: xxx')).toBe(true)
    // A message within the length is kept whole.
    expect(errorOf(new Error('y'.repeat(MAX_ERROR_LENGTH - 7)))).toBe(
      `Error: ${'y'.repeat(MAX_ERROR_LENGTH - 7)}`,
    )
  })

  test('says what the store said when an error wraps it, and not the wrapper', () => {
    // The query builder wraps the error of PostgreSQL in its own, whose message is the text of the statement: the reason comes last, where the length cuts it.
    const statement = `Failed query: insert into "document_chunks" values (${'?, '.repeat(400)}?)\nparams: ${'[1, 2]'.repeat(200)}`
    const refused = new Error('relation "document_chunks" does not exist')
    refused.name = 'DatabaseError'
    const wrapped = new Error(statement, { cause: refused })
    wrapped.name = 'DrizzleQueryError'
    expect(errorOf(wrapped)).toBe('DatabaseError: relation "document_chunks" does not exist')
    // Along a chain, to the first error: each wrapper says where it was caught, and the first says why.
    const outer = new TypeError('fetch failed', {
      cause: new Error('aggregate', { cause: wrapped }),
    })
    expect(errorOf(outer)).toBe('DatabaseError: relation "document_chunks" does not exist')
  })

  test('keeps the error itself when what it wraps is no error, and when the chain leads back to it', () => {
    expect(errorOf(new Error('a wrapper', { cause: 'a string that was thrown' }))).toBe(
      'Error: a wrapper',
    )
    expect(errorOf(new Error('a wrapper', { cause: { code: '42P01' } }))).toBe('Error: a wrapper')
    const itself = new Error('its own cause')
    itself.cause = itself
    expect(errorOf(itself)).toBe('Error: its own cause')
    // What is cut is the reason, and the reason fits where the statement did not.
    const long = new Error('x'.repeat(MAX_ERROR_LENGTH * 5), { cause: new Error('the reason') })
    expect(errorOf(long)).toBe('Error: the reason')
  })
})

describe('the cursor of the list of jobs', () => {
  const id = '01a228c3-b809-7e41-9a6b-3a4b5c6d7e8f'

  test('names the last job of a page, and reads back as that job', () => {
    expect(jobInCursor(jobCursorAfter(id))).toBe(id)
  })

  test('is opaque: it says the job in base64url and nothing more', () => {
    const cursor = jobCursorAfter(id)
    expect(cursor).not.toContain(id)
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({ id })
  })

  test('reads an identifier written in capitals as the same job', () => {
    expect(jobInCursor(jobCursorAfter(id.toUpperCase()))).toBe(id)
  })

  test('is no cursor of this service when it names anything but one identifier', () => {
    const notGiven = [
      '',
      'not base64 at all!',
      Buffer.from('[]', 'utf8').toString('base64url'),
      Buffer.from('"a string"', 'utf8').toString('base64url'),
      Buffer.from('{}', 'utf8').toString('base64url'),
      Buffer.from('{"id":5}', 'utf8').toString('base64url'),
      Buffer.from('{"id":"not-a-uuid"}', 'utf8').toString('base64url'),
      Buffer.from(`{"id":"${id}x"}`, 'utf8').toString('base64url'),
      Buffer.from(`{"id":"${id.slice(0, 30)}"}`, 'utf8').toString('base64url'),
      `${jobCursorAfter(id)}more`,
    ]
    for (const cursor of notGiven) expect(jobInCursor(cursor), cursor).toBeUndefined()
  })
})

describe('what the list of jobs is asked', () => {
  test('reads a state, a document, a page size and a cursor, and nothing by default', () => {
    expect(listJobsQuery.parse({})).toEqual({})
    const document = '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a'
    expect(
      listJobsQuery.parse({ status: 'dead', document_id: document, limit: '3', cursor: 'abc' }),
    ).toEqual({ status: 'dead', document_id: document, limit: 3, cursor: 'abc' })
    expect(listJobsQuery.parse({ limit: '200' })).toEqual({ limit: 200 })
  })

  test('refuses what it does not name', () => {
    const refused = [
      { status: 'lost' },
      { limit: '0' },
      { limit: '201' },
      { limit: '2.5' },
      { limit: 'many' },
      { document_id: 'checkout' },
      { cursor: '' },
      { sort: 'created:desc' },
      { type: 'index' },
    ]
    for (const query of refused)
      expect(listJobsQuery.safeParse(query).success, JSON.stringify(query)).toBe(false)
  })
})
