import { createApp } from './app'
import { type Config, ConfigError, loadConfig } from './config'
import { createPasswordVerifier } from './domain/auth/accounts'
import { parseStoredPassword } from './domain/auth/passwords'
import { serverBodyLimit } from './domain/documents'
import { problemResponse, problems } from './domain/problems'
import { createLogger } from './obs/logger'
import { createAuthService } from './services/auth/service'
import { createCollectionService } from './services/collection/service'
import { createDocumentService } from './services/document/service'
import { S3BlobStore } from './storage/blob/s3'
import { createS3Client } from './storage/blob/s3-client'
import { createDatabase } from './storage/db'
import { createReadiness } from './storage/readiness'

/**
 * Seconds a connection may stay silent before it is closed. Bun's default of
 * 10 also covers a handler that has not answered yet, which is short for a
 * slow upload; this matches the request timeout of the application.
 */
const IDLE_TIMEOUT_SECONDS = 30

function loadConfigOrExit(): Config {
  try {
    return loadConfig()
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
      process.exit(1)
    }
    throw error
  }
}

async function main(): Promise<void> {
  const config = loadConfigOrExit()
  const logger = createLogger(config)

  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled rejection')
  })

  const database = createDatabase(config.databaseUrl, logger)
  const verifyPassword = createPasswordVerifier(
    config.auth.basicUsers.map((user) => ({
      name: user.name,
      password: parseStoredPassword(user.passwordHash),
    })),
  )
  const auth = createAuthService({ database, logger })
  const collections = createCollectionService({ database })
  const blobs = new S3BlobStore({
    client: createS3Client(config.s3),
    bucket: config.s3.bucket,
    region: config.s3.region,
    logger,
  })
  const documents = createDocumentService({
    database,
    blobs,
    documentBytes: config.limits.documentBytes,
    retentionDeletedDays: config.retentionDeletedDays,
    logger,
  })
  const readiness = createReadiness({
    database,
    objectStore: blobs,
    requireVersioning: config.s3.requireVersioning,
    logger,
  })
  const app = createApp({
    role: config.role,
    logger,
    readiness,
    auth,
    collections,
    documents,
    verifyPassword,
    documentBytes: config.limits.documentBytes,
    publicBaseUrl: config.publicBaseUrl,
  })

  const server = Bun.serve({
    port: config.port,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    // A backstop above the limit the application sets itself (D-02). Above it Bun answers 413 on its own, without problem details.
    maxRequestBodySize: serverBodyLimit(config.limits.documentBytes),
    fetch: app.fetch,
    // Errors here never reached the application, for example a request that is not valid HTTP.
    error: (error) => {
      logger.error({ err: error }, 'request failed before it reached the application')
      return problemResponse(problems.internal())
    },
  })

  logger.info(
    {
      env: config.nodeEnv,
      role: config.role,
      port: server.port,
      objectStore: {
        endpoint: config.s3.endpoint,
        bucket: config.s3.bucket,
        region: config.s3.region,
      },
      ai: config.ai.provider,
    },
    'listening',
  )

  let stopping = false
  const stop = async (signal: NodeJS.Signals) => {
    if (stopping) return
    stopping = true
    logger.info({ signal }, 'stopping')
    await server.stop()
    await database.close()
    logger.info('stopped')
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
}

await main()
