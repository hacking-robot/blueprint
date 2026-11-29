import { describe, expect, test } from 'bun:test'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { createApp } from '../../src/app'
import { createPasswordVerifier } from '../../src/domain/auth/accounts'
import { parseStoredPassword } from '../../src/domain/auth/passwords'
import { createAuthService } from '../../src/services/auth/service'
import { createDatabase } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { PUBLIC_BASE_URL, READY } from '../helpers/app'
import { checkGuidePage, type GuideHandlers } from '../helpers/guide'

const REPOSITORY = new URL('../../', import.meta.url).pathname

describe('the developer guide', () => {
  test('every page gets the answers it shows, from the service and from its scripts', async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    const databaseUrl = container.getConnectionUri()
    const logger = pino({ level: 'silent' })
    const database = createDatabase(databaseUrl, logger)
    try {
      await runMigrations(database.pool)
      const auth = createAuthService({ database, logger })
      // The values the examples of a page share; emptied for each page, which stands on its own.
      const values = new Map<string, string>()

      const handlers: GuideHandlers = {
        // A command runs where the reader runs it, in the repository, and reaches the same database as the service.
        command: async ({ command, stdin }) => {
          const child = Bun.spawn(['sh', '-c', command], {
            cwd: REPOSITORY,
            env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: databaseUrl },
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
            auth,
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
      for (const page of pages) {
        values.clear()
        const faults = await checkGuidePage(page, await Bun.file(page).text(), handlers, values)
        expect(faults, page).toEqual([])
      }
    } finally {
      await database.close()
      await container.stop()
    }
  }, 120_000)
})
