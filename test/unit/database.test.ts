import { describe, expect, test } from 'bun:test'
import { Writable } from 'node:stream'
import pg from 'pg'
import { pino } from 'pino'
import { createDatabase } from '../../src/storage/db'
import { isUniqueViolation } from '../../src/storage/db/errors'

describe('isUniqueViolation', () => {
  test('finds the code of PostgreSQL along the chain of causes, and nowhere else', () => {
    // Drizzle wraps the error of the driver, which wraps the error of PostgreSQL.
    expect(isUniqueViolation({ cause: { cause: { code: '23505' } } })).toBe(true)
    expect(isUniqueViolation(new Error('another fault'))).toBe(false)
    expect(isUniqueViolation({ cause: { cause: { code: '22P02' } } })).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
    expect(isUniqueViolation('23505')).toBe(false)
  })
})

describe('createDatabase', () => {
  test('logs the error of a client once, checked out or idle, instead of letting it stop the process', async () => {
    const lines: string[] = []
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk))
        callback()
      },
    })
    const database = createDatabase(
      'postgres://blueprint:blueprint@127.0.0.1:1/blueprint',
      pino({ level: 'error' }, stream),
    )
    // What the pool says of a client it made, said here as the pool says it: the listener of the client is attached from there.
    const client = new pg.Client()
    database.pool.emit('connect', client)
    // A client fails on its own, for example when the server restarts. Without a
    // listener, emitting the error throws.
    client.emit('error', new Error('connection terminated unexpectedly'))
    // An idle client that failed is dropped by the pool, which says the same error
    // again: without a listener of its own on the pool that throws too, and with the
    // listener of the client it was said twice, once by each.
    database.pool.emit('error', new Error('connection terminated unexpectedly'), client)
    await database.close()
    expect(
      lines.filter(
        (line) =>
          line.includes('database client error') &&
          line.includes('connection terminated unexpectedly'),
      ),
    ).toHaveLength(1)
  })
})
