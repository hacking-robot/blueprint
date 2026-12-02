import { describe, expect, test } from 'bun:test'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import pg from 'pg'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import { createPasswordVerifier } from '../../src/domain/auth/accounts'
import { parseStoredPassword } from '../../src/domain/auth/passwords'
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
} from '../helpers/app'
import { LOCAL_S3_CREDENTIALS, LOCAL_S3_REGION, startRustFS } from '../helpers/containers'
import { checkGuidePage, type GuideHandlers } from '../helpers/guide'

const REPOSITORY = new URL('../../', import.meta.url).pathname

/** A page of the guide and the database it runs against. */
interface PageDatabase {
  database: Database
  /** Where the scripts of the repository reach the same database. */
  url: string
}

describe('the developer guide', () => {
  test('every page gets the answers it shows, from the service and from its scripts', async () => {
    // A page about documents stores files, so the pages have an object store too.
    const [container, store] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    const logger = pino({ level: 'silent' })
    const blobs = new S3BlobStore({
      client: createS3Client({
        endpoint: store.endpoint,
        region: LOCAL_S3_REGION,
        accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
        secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        forcePathStyle: true,
        checksumMode: 'WHEN_SUPPORTED',
      }),
      bucket: 'blueprint-guide',
      region: LOCAL_S3_REGION,
      logger,
    })
    await blobs.ensureBucket()
    // The connection that makes a database for each page.
    const admin = new pg.Client({ connectionString: container.getConnectionUri() })
    await admin.connect()
    const opened: Database[] = []
    try {
      // The values the examples of a page share; emptied for each page, which stands on its own.
      const values = new Map<string, string>()
      // The page being checked, which the handlers reach.
      let current: PageDatabase | undefined

      const handlers: GuideHandlers = {
        // A command runs where the reader runs it, in the repository, and reaches the same database as the service.
        command: async ({ command, stdin }) => {
          const child = Bun.spawn(['sh', '-c', command], {
            cwd: REPOSITORY,
            env: {
              ...process.env,
              NODE_ENV: 'test',
              DATABASE_URL: current?.url ?? '',
              // The script of the worker reads the files of the documents from the same store as the service.
              S3_ENDPOINT: store.endpoint,
              S3_REGION: LOCAL_S3_REGION,
              S3_BUCKET: 'blueprint-guide',
              S3_ACCESS_KEY_ID: LOCAL_S3_CREDENTIALS.accessKeyId,
              S3_SECRET_ACCESS_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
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
          return { output: exitCode === 0 ? output : output + errors, exitCode }
        },
        request: async (request) => {
          if (current === undefined) throw new Error('No page is being checked')
          // The account the guide makes in its pages is given to the service as the configuration would give it.
          const salt = values.get('salt')
          const hash = values.get('hash')
          const account =
            salt !== undefined && hash !== undefined
              ? `scrypt$65536$8$1$${salt}$${hash}`
              : undefined
          const app = createApp({
            role: 'all',
            logger,
            readiness: { check: async () => READY },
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
            verifyPassword: account
              ? createPasswordVerifier([{ name: 'alice', password: parseStoredPassword(account) }])
              : () => false,
            publicBaseUrl: PUBLIC_BASE_URL,
          })
          const response = await app.request(request.path, {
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

      const pages = [...new Bun.Glob('docs/guide/*.md').scanSync('.')].sort()
      expect(pages).toContain('docs/guide/quick-start.md')
      expect(pages).toContain('docs/guide/collections.md')
      expect(pages).toContain('docs/guide/documents.md')
      expect(pages).toContain('docs/guide/versions.md')
      expect(pages).toContain('docs/guide/lifecycle.md')
      expect(pages).toContain('docs/guide/listing.md')
      expect(pages).toContain('docs/guide/search.md')
      expect(pages).toContain('docs/guide/links.md')
      expect(pages).toContain('docs/guide/assets.md')
      expect(pages).toContain('docs/guide/jobs.md')
      expect(pages).toContain('docs/guide/templates.md')
      expect(pages).toContain('docs/guide/audit.md')
      for (const [index, page] of pages.entries()) {
        values.clear()
        // A database of its own for each page: what one page creates is never in the answer of another.
        const name = `guide_page_${index}`
        await admin.query(`create database ${name}`)
        const url = new URL(container.getConnectionUri())
        url.pathname = name
        const database = createDatabase(url.href, logger)
        opened.push(database)
        await runMigrations(database.pool)
        current = { database, url: url.href }

        const faults = await checkGuidePage(page, await Bun.file(page).text(), handlers, values)
        expect(faults, page).toEqual([])
        current = undefined
      }
    } finally {
      for (const database of opened) await database.close()
      await admin.end()
      await container.stop()
      await store.stop()
    }
  }, 120_000)
})
