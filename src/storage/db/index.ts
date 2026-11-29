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
