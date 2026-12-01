import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import pg from 'pg'
import type { Logger } from 'pino'
import * as schema from './schema'

export type Db = NodePgDatabase<typeof schema>

/** Anything that runs queries: the database, or a transaction inside one. */
export type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>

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
  // A client can fail on its own, for example when the server restarts. Without a
  // listener that error would be thrown as an uncaught exception and stop the process.
  // The pool listens for that only while a client is idle, and takes its listener off while
  // the client is checked out. A connection that dies with a query in flight, or in the
  // middle of a transaction, then emits its error on the client with nobody to hear it,
  // which ends the process as surely: a restart or a failover of the database took the
  // service down with it. So the error of a client is logged by a listener of its own, kept
  // for as long as the client lives, checked out or idle.
  const clientError = (error: Error): void => logger.error({ err: error }, 'database client error')
  // The pool hears an idle client too, drops it, and says the same error again. Its listener
  // is there for that: without one, emitting the error throws. It logs nothing, since the
  // error was logged when the client said it. Before the third review of R1.9 both logged,
  // and a connection that died idle was in the log twice.
  pool.on('error', () => undefined)
  pool.on('connect', (client) => client.on('error', clientError))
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
