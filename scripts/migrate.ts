import { loadConfig } from '../src/config'
import { createLogger } from '../src/obs/logger'
import { createDatabase } from '../src/storage/db'
import { runMigrations } from '../src/storage/db/migrate'

// `bun run migrate`. The Compose stack runs it as a one-shot job before the API starts.
const config = loadConfig()
const logger = createLogger(config)
const database = createDatabase(config.databaseUrl, logger)
try {
  await runMigrations(database.pool)
  logger.info('database migrations are up to date')
} finally {
  await database.close()
}
