import { describe, expect, test } from 'bun:test'
import { Writable } from 'node:stream'
import { pino } from 'pino'
import { createDatabase } from '../../src/storage/db'

describe('createDatabase', () => {
  test('logs the error of an idle client instead of letting it stop the process', async () => {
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
    // A client fails on its own, for example when the server restarts. Without a
    // listener, emitting the error throws.
    database.pool.emit('error', new Error('connection terminated unexpectedly'))
    await database.close()
    expect(
      lines.some(
        (line) =>
          line.includes('database client error') &&
          line.includes('connection terminated unexpectedly'),
      ),
    ).toBe(true)
  })
})
