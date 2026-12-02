import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Writable } from 'node:stream'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import type { PoolClient } from 'pg'
import { pino } from 'pino'
import { createDatabase } from '../../src/storage/db'

/**
 * The pool of connections against a real PostgreSQL (R0,
 * `src/storage/db/index.ts`): what becomes of the process when a connection
 * dies. `test/unit/database.test.ts` covers the client that fails while it is
 * idle; here it is one the service is using.
 */

/** Polls until `condition` holds, or fails after `timeoutMs`. */
async function until(condition: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const end = performance.now() + timeoutMs
  while (performance.now() < end) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Gave up waiting for ${what} after ${timeoutMs} ms`)
}

describe('the pool against a real PostgreSQL', () => {
  let container: StartedPostgreSqlContainer
  const lines: string[] = []
  const logger = pino(
    { level: 'error' },
    new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk))
        callback()
      },
    }),
  )

  beforeAll(async () => {
    container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
  }, 180_000)

  afterAll(async () => {
    await container?.stop()
  }, 60_000)

  test('a connection that dies while its client is checked out does not end the process: the query in flight fails, the error is logged, and the pool goes on', async () => {
    const database = createDatabase(container.getConnectionUri(), logger)
    // What ended the process is an error event with nobody to hear it, which is an uncaught exception. It is heard here, so that the test can say so; the runner of Bun is told of it as well.
    const uncaught: unknown[] = []
    const hear = (error: unknown): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', hear)
    // The clients the test takes, given back at the end however it goes: the pool cannot close over one that is kept.
    const taken: PoolClient[] = []
    const take = async (): Promise<PoolClient> => {
      const client = await database.pool.connect()
      taken.push(client)
      return client
    }
    try {
      const busy = await take()
      const pid = (await busy.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid
      if (pid === undefined) throw new Error('the store did not say which connection it is')
      // Another session holds a lock, and the client that is checked out waits for it.
      const holder = await take()
      await holder.query('create table if not exists pool_locked (n int)')
      await holder.query('insert into pool_locked values (1)')
      await holder.query('begin')
      await holder.query('select * from pool_locked for update')
      const waiting = busy.query('select * from pool_locked for update').then(
        () => 'answered',
        (error: Error) => `failed: ${error.message}`,
      )
      await until(
        async () =>
          (
            await database.pool.query(
              `select count(*)::int as n from pg_stat_activity where pid = $1 and wait_event_type = 'Lock'`,
              [pid],
            )
          ).rows[0]?.n === 1,
        'the client to wait for the lock',
      )
      // The database ends the connection of the busy client, as a restart or a failover does.
      await database.pool.query('select pg_terminate_backend($1)', [pid])
      expect(await waiting).toMatch(/^failed: terminating connection/)
      // The error of the connection reaches the client after the query has failed: that is the moment where it was thrown. Before the second review of R1.9 it was thrown with nobody to hear it.
      await until(
        async () => lines.some((line) => line.includes('database client error')),
        'the error of the connection to be logged',
      )
      expect(uncaught).toEqual([])
      expect(
        lines.filter(
          (line) =>
            // The client is told twice: the error of the store makes the query fail, and the socket that closes is the error the client itself emits.
            line.includes('database client error') && /terminat/.test(line),
        ),
      ).toHaveLength(1)
      // The pool goes on with the connections it has, and makes good the one it lost.
      await database.ping()
    } finally {
      process.off('uncaughtException', hear)
      // One of them lost its connection: the pool drops a client that did not answer as it should.
      for (const client of taken) client.release()
      await database.close()
    }
  }, 30_000)

  test('a connection that dies while its client is idle is logged once, and the pool makes good the client it lost', async () => {
    const database = createDatabase(container.getConnectionUri(), logger)
    // The client that ends the connection, given back at the end however it goes: the pool cannot close over one that is kept.
    let killer: PoolClient | undefined
    try {
      const client = await database.pool.connect()
      const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]
        ?.pid
      if (pid === undefined) throw new Error('the store did not say which connection it is')
      // The pool hands out the client given back last, so the query that ends the connection holds one of its own.
      killer = await database.pool.connect()
      // Given back: from here the pool watches it, and it is idle.
      client.release()
      lines.length = 0
      await killer.query('select pg_terminate_backend($1)', [pid])
      await until(
        async () => lines.some((line) => line.includes('database client error')),
        'the error of the connection to be logged',
      )
      // The pool hears the client, and speaks after it: what it has to say is given a moment. Before the third review of R1.9 the error was logged twice, once by the pool and once by the client.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(lines.filter((line) => line.includes('database client error'))).toHaveLength(1)
      // The pool goes on with the connections it has, and makes good the one it lost.
      await database.ping()
    } finally {
      killer?.release()
      await database.close()
    }
  }, 30_000)
})
