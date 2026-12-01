import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import pg from 'pg'
import type { Logger } from 'pino'
import * as schema from './schema'

export type Db = NodePgDatabase<typeof schema>

/** Anything that runs queries: the database, or a transaction inside one. */
export type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

export interface Database {
  pool: Pool
  /** The typed query builder over the same pool. */
  db: Db
  /** Resolves when a query can be run. */
  ping(): Promise<void>
  close(): Promise<void>
}

/** Five seconds to obtain a connection, so readiness does not hang on a database that is down. */
const CONNECTION_TIMEOUT_MS = 5_000

export function createDatabase(connectionString: string, logger: Logger): Database {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  })
  // An idle client can fail on its own, for example when the server restarts. Without a
  // listener that error would be thrown as an uncaught exception and stop the process.
  pool.on('error', (error) => logger.error({ err: error }, 'database client error'))
  // The pool listens for that only while a client is idle, and takes its listener off while
  // the client is checked out. A connection that dies with a query in flight, or in the
  // middle of a transaction, then emits its error on the client with nobody to hear it,
  // which ends the process as surely: a restart or a failover of the database took the
  // service down with it. Each client keeps a listener of its own for as long as it lives.
  pool.on('connect', (client) =>
    client.on('error', (error) => logger.error({ err: error }, 'database client error')),
  )
  return {
    pool,
    db: drizzle(pool, { schema }),
    async ping() {
      await pool.query('select 1')
    },
    async close() {
      await pool.end()
    },
  }
}
