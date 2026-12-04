import { resolve } from 'node:path'
import pg from 'pg'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import { createPasswordVerifier } from '../../src/domain/auth/accounts'
import { parseStoredPassword } from '../../src/domain/auth/passwords'
import { serverBodyLimit } from '../../src/domain/documents'
import { createAssetService } from '../../src/services/asset/service'
import { createAuditService } from '../../src/services/audit/service'
import { createAuthService } from '../../src/services/auth/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService } from '../../src/services/document/service'
import { createJobService } from '../../src/services/job/service'
import { createSearchService } from '../../src/services/search/service'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import {
  ASSET_BYTES,
  DOCUMENT_BYTES,
  PUBLIC_BASE_URL,
  READY,
  RETENTION_DELETED_DAYS,
  readinessWith,
} from './app'
import { checkGuidePage, type GuideHandlers } from './guide'

const REPOSITORY = new URL('../../', import.meta.url).pathname

/** The stores the pages of the guide run against: a PostgreSQL, in which a database is made for each page, and an object store. */
export interface GuideStores {
  /** Reaches PostgreSQL as an administrator, which may create a database. */
  postgresUrl: string
  s3: {
    endpoint: string
    region: string
    accessKeyId: string
    secretAccessKey: string
  }
}

/** A page of the guide with what is wrong with it, empty when every example got the answer it shows. */
export interface GuidePageResult {
  page: string
  faults: string[]
}

export interface GuideRunOptions {
  /** The pages to run, as their paths from the root of the repository. Every page of `docs/guide/` when left out. */
  pages?: readonly string[]
}

/**
 * Runs the pages of the developer guide against the service with a database
 * of its own for each (FR-G5): every request is sent to the service, and every
 * command whose output is shown is run where the reader runs it, in the
 * repository. The pages are given in the order of their names.
 *
 * A command reaches what a command of a reader reaches (R1.D3): the database
 * and the object store of its page, with the settings of the service, and the
 * service itself at `BLUEPRINT_URL`, a real server on a port of its own in
 * front of the application, with the token of the page as `BLUEPRINT_TOKEN`.
 */
export async function runGuide(
  stores: GuideStores,
  options: GuideRunOptions = {},
): Promise<GuidePageResult[]> {
  const logger = pino({ level: 'silent' })
  const bucket = 'blueprint-guide'
  const blobs = new S3BlobStore({
    client: createS3Client({
      endpoint: stores.s3.endpoint,
      region: stores.s3.region,
      accessKeyId: stores.s3.accessKeyId,
      secretAccessKey: stores.s3.secretAccessKey,
      forcePathStyle: true,
      checksumMode: 'WHEN_SUPPORTED',
    }),
    bucket,
    region: stores.s3.region,
    logger,
  })
  await blobs.ensureBucket()
  // The connection that makes a database for each page.
  const admin = new pg.Client({ connectionString: stores.postgresUrl })
  await admin.connect()
  const opened: Database[] = []
  // The values the examples of a page share; emptied for each page, which stands on its own.
  const values = new Map<string, string>()
  // The page being checked, which the server reaches: its database, and the application with the services it was built with, which live as long as the page unless the page makes an account.
  let current:
    | {
        database: Database
        url: string
        app: ReturnType<typeof createApp> | undefined
        account: string | undefined
      }
    | undefined

  /**
   * The application of the page being checked, as the service builds it. The
   * account the guide makes is given to it as the configuration would give it.
   *
   * It is built once for a page, and not for each request: what a process of
   * the service keeps between requests is then kept between the requests of a
   * page, as the minute in which the `last_used_at` of a client is not written
   * again (review of R1.D3). When the page makes an account, it is built again,
   * as a service is started again with a new configuration.
   */
  const application = () => {
    if (current === undefined) throw new Error('No page is being checked')
    const salt = values.get('salt')
    const hash = values.get('hash')
    const account =
      salt !== undefined && hash !== undefined ? `scrypt$65536$8$1$${salt}$${hash}` : undefined
    if (current.app !== undefined && current.account === account) return current.app
    current.account = account
    current.app = createApp({
      role: 'all',
      logger,
      readiness: readinessWith(READY),
      auth: createAuthService({ database: current.database, logger }),
      collections: createCollectionService({ database: current.database }),
      documents: createDocumentService({
        database: current.database,
        blobs,
        documentBytes: DOCUMENT_BYTES,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        publicBaseUrl: PUBLIC_BASE_URL,
        logger,
      }),
      assets: createAssetService({
        database: current.database,
        blobs,
        assetBytes: ASSET_BYTES,
        retentionDeletedDays: RETENTION_DELETED_DAYS,
        logger,
      }),
      jobs: createJobService({ database: current.database }),
      search: createSearchService({ database: current.database }),
      audit: createAuditService({ database: current.database }),
      documentBytes: DOCUMENT_BYTES,
      assetBytes: ASSET_BYTES,
      // Until the page makes an account, nobody signs in with a password, as in a service configured with none.
      verifyPassword: createPasswordVerifier(
        account === undefined ? [] : [{ name: 'alice', password: parseStoredPassword(account) }],
      ),
      publicBaseUrl: PUBLIC_BASE_URL,
    })
    return current.app
  }

  // What a command of a page calls: the service on a real socket, over the same application its requests are sent to.
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    maxRequestBodySize: serverBodyLimit(DOCUMENT_BYTES, ASSET_BYTES),
    fetch: (request) => application().fetch(request),
  })
  const service = server.url.href.replace(/\/$/, '')

  const handlers: GuideHandlers = {
    // A command runs where the reader runs it, in the repository, and reaches the same stores as the service.
    command: async ({ command, stdin, cwd }) => {
      const token = values.get('token')
      // A page may run a command in a project of its own inside the repository, and nowhere else.
      const where = cwd === undefined ? REPOSITORY : resolve(REPOSITORY, cwd)
      if (!where.startsWith(REPOSITORY)) throw new Error(`"${cwd}" is not inside the repository`)
      const child = Bun.spawn(['sh', '-c', command], {
        cwd: where,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          DATABASE_URL: current?.url ?? '',
          // The script of the worker reads the files of the documents from the same store as the service.
          S3_ENDPOINT: stores.s3.endpoint,
          S3_REGION: stores.s3.region,
          S3_BUCKET: bucket,
          S3_ACCESS_KEY_ID: stores.s3.accessKeyId,
          S3_SECRET_ACCESS_KEY: stores.s3.secretAccessKey,
          BLUEPRINT_URL: service,
          ...(token === undefined ? {} : { BLUEPRINT_TOKEN: token }),
        },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      child.stdin.write(stdin ?? '')
      child.stdin.end()
      const [exitCode, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (exitCode === 0) {
        // A command that ends with 0 may write on its standard error only the line with which `bun run`
        // names the script it runs, as `$ bun scripts/worker.ts`. Anything else is for the check to see:
        // the worker said there that its pool did not close after every run from R1.9 to R1.D3, and the
        // check read the standard error of a command that fails alone (the second review of R1.D3).
        const said = errors
          .split('\n')
          .filter((line) => line !== '' && !line.startsWith('$ bun '))
          .join('\n')
        if (said !== '') return { output, exitCode, errors: said }
      }
      return { output: exitCode === 0 ? output : output + errors, exitCode }
    },
    request: async (request) => {
      const response = await application().request(request.path, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
      })
      return {
        status: response.status,
        headers: Object.fromEntries(
          [...response.headers].map(([name, value]) => [name.toLowerCase(), value]),
        ),
        body: await response.text(),
      }
    },
  }

  try {
    const pages = options.pages ?? [...new Bun.Glob('docs/guide/*.md').scanSync(REPOSITORY)].sort()
    const results: GuidePageResult[] = []
    for (const [index, path] of pages.entries()) {
      // A page is named from the root of the repository, wherever the process was started.
      const page = path.startsWith(REPOSITORY) ? path.slice(REPOSITORY.length) : path
      values.clear()
      // A database of its own for each page: what one page creates is never in the answer of another.
      const name = `guide_${process.pid}_${index}_${Math.random().toString(36).slice(2, 8)}`
      await admin.query(`create database ${name}`)
      const url = new URL(stores.postgresUrl)
      url.pathname = name
      const database = createDatabase(url.href, logger)
      opened.push(database)
      await runMigrations(database.pool)
      current = { database, url: url.href, app: undefined, account: undefined }

      const faults = await checkGuidePage(
        page,
        await Bun.file(`${REPOSITORY}${page}`).text(),
        handlers,
        values,
      )
      results.push({ page, faults })
      current = undefined
      await database.close()
      opened.splice(opened.indexOf(database), 1)
      await admin.query(`drop database ${name}`)
    }
    return results
  } finally {
    for (const database of opened) await database.close()
    await server.stop()
    await admin.end()
  }
}
