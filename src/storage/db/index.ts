import type { Pool } from 'pg'
import pg from 'pg'
import type { Logger } from 'pino'

export interface Database {
  pool: Pool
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
    async ping() {
      await pool.query('select 1')
    },
    async close() {
      await pool.end()
    },
  }
}
