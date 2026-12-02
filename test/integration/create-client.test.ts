import { describe, expect, test } from 'bun:test'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import { hasTokenShape } from '../../src/domain/auth/tokens'
import { createAuthService } from '../../src/services/auth/service'
import { createDatabase } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'

/** Runs the script against the given database. */
function runScript(databaseUrl: string, name: string, scopes: string) {
  const child = Bun.spawn(['bun', 'scripts/create-client.ts', '--name', name, '--scopes', scopes], {
    env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: databaseUrl },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exited: child.exited,
    stdout: new Response(child.stdout).text(),
    stderr: new Response(child.stderr).text(),
  }
}

describe('create-client', () => {
  test('creates the first client straight in the database, and refuses a second of the same name', async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    const logger = pino({ level: 'silent' })
    const database = createDatabase(container.getConnectionUri(), logger)
    try {
      await runMigrations(database.pool)

      const first = runScript(container.getConnectionUri(), 'ci', 'docs:read,search')
      const output = await first.stdout
      expect(await first.exited).toBe(0)
      expect(await first.stderr).toBe('')
      const created = JSON.parse(output) as {
        client: { name: string; scopes: string[] }
        token: string
      }
      expect(created.client.name).toBe('ci')
      expect(created.client.scopes).toEqual(['docs:read', 'search'])
      expect(hasTokenShape(created.token)).toBe(true)

      // The token works, although nobody had a token before.
      const auth = createAuthService({ database, logger })
      expect(await auth.authenticateToken(created.token)).toMatchObject({ name: 'ci' })

      const second = runScript(container.getConnectionUri(), 'ci', 'docs:read')
      expect(await second.stderr).toContain('already exists')
      expect(await second.exited).toBe(1)

      const badScope = runScript(container.getConnectionUri(), 'x', 'docs:admin')
      expect(await badScope.stderr).toContain('docs:admin')
      expect(await badScope.exited).toBe(1)

      for (const badName of ['', 'MyBot', 'docs_bot', 'a'.repeat(64)]) {
        const invalid = runScript(container.getConnectionUri(), badName, 'docs:read')
        expect(await invalid.stderr, JSON.stringify(badName)).toContain('Invalid client name')
        expect(await invalid.exited, JSON.stringify(badName)).toBe(1)
      }
      // None of the invalid names created a client row.
      expect((await auth.listClients()).map((client) => client.name)).toEqual(['ci'])
    } finally {
      await database.close()
      await container.stop()
    }
  }, 120_000)
})
