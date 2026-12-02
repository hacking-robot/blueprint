import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import type { Principal } from '../../src/domain/auth/principal'
import { generateToken, hasTokenShape, tokenHash } from '../../src/domain/auth/tokens'
import { Problem } from '../../src/domain/problems'
import { type AuthService, createAuthService } from '../../src/services/auth/service'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'

const alice: Principal = { kind: 'human', name: 'alice' }

describe('the authentication service against PostgreSQL', () => {
  let container: StartedPostgreSqlContainer
  let database: Database
  let auth: AuthService
  const logger = pino({ level: 'silent' })
  // A service principal is built from a real client: an audit event may only name a client that exists.
  let pipeline: Principal

  const stored = (id: string) =>
    database.pool
      .query(
        'select name, scopes, token_hash, revoked_at, last_used_at from clients where id = $1',
        [id],
      )
      .then((result) => result.rows[0])
  const audit = () =>
    database.pool.query(
      'select actor, client_id, action, request_id, detail from audit_events order by ts, id',
    )

  beforeAll(async () => {
    container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    database = createDatabase(container.getConnectionUri(), logger)
    await runMigrations(database.pool)
    auth = createAuthService({ database, logger })
    const operator = await auth.createClient(
      { name: 'pipeline', scopes: ['admin'] },
      alice,
      'req_0',
    )
    pipeline = {
      kind: 'service',
      clientId: operator.client.id,
      name: 'pipeline',
      scopes: ['admin'],
    }
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await container.stop()
  }, 60_000)

  let token = ''
  let clientId = ''

  test('creates a client, whose token then identifies it', async () => {
    const created = await auth.createClient(
      { name: 'ci', scopes: ['docs:read', 'search'] },
      alice,
      'req_1',
    )
    token = created.token
    clientId = created.client.id
    expect(hasTokenShape(token)).toBe(true)
    expect(created.client).toMatchObject({
      id: expect.stringMatching(/^[\da-f-]{36}$/),
      name: 'ci',
      scopes: ['docs:read', 'search'],
      revoked_at: null,
      last_used_at: null,
    })
    expect(await auth.authenticateToken(token)).toEqual({
      kind: 'service',
      clientId,
      name: 'ci',
      scopes: ['docs:read', 'search'],
    })
  })

  test('stores a hash of the token, never the token', async () => {
    const row = await stored(clientId)
    expect(row.token_hash).toBe(tokenHash(token))
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.token_hash).not.toBe(token)
    const everywhere = await database.pool.query(
      "select count(*)::int as n from clients where token_hash like '%bp_%' or name like '%bp_%'",
    )
    expect(everywhere.rows[0].n).toBe(0)
  })

  test('records that the token was used, at most once per interval', async () => {
    const first = await stored(clientId)
    expect(first.last_used_at).not.toBeNull()
    // Moved back on purpose: a second request within the interval must not write again.
    await database.pool.query(
      "update clients set last_used_at = '2000-01-01T00:00:00Z' where id = $1",
      [clientId],
    )
    await auth.authenticateToken(token)
    expect((await stored(clientId)).last_used_at).toEqual(new Date('2000-01-01T00:00:00.000Z'))
    // A process that has not seen the client yet writes again.
    const other = createAuthService({ database, logger })
    await other.authenticateToken(token)
    expect((await stored(clientId)).last_used_at.getTime()).toBeGreaterThan(Date.now() - 60_000)
  })

  test('refuses a second live client of the same name with a 409 problem', async () => {
    let thrown: unknown
    try {
      await auth.createClient({ name: 'ci', scopes: ['docs:read'] }, alice, 'req_2')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Problem)
    expect(thrown).toMatchObject({ status: 409 })
    expect((await auth.listClients()).map((client) => client.name)).toEqual(['ci', 'pipeline'])
    // Nothing was written, not even an audit event.
    expect((await audit()).rows).toHaveLength(2)
  })

  test('does not authenticate a token that was never issued, or a revoked one', async () => {
    expect(await auth.authenticateToken(generateToken())).toBeUndefined()
    expect(await auth.authenticateToken(`bp_${'x'.repeat(43)}`)).toBeUndefined()
  })

  test('lets a service client with the admin scope create and revoke clients, and records both', async () => {
    const created = await auth.createClient(
      { name: 'batch', scopes: ['docs:write'] },
      pipeline,
      'req_3',
    )
    expect(await auth.authenticateToken(created.token)).toMatchObject({ name: 'batch' })
    expect(await auth.revokeClient(created.client.id, pipeline, 'req_4')).toBe('revoked')
    expect(await auth.authenticateToken(created.token)).toBeUndefined()
  })

  test('revokes a client on request, after which its token is refused', async () => {
    expect(await auth.revokeClient(clientId, alice, 'req_5')).toBe('revoked')
    expect(await auth.authenticateToken(token)).toBeUndefined()
    expect((await stored(clientId)).revoked_at).not.toBeNull()
  })

  test('answers for a client revoked already, and for a client that does not exist', async () => {
    expect(await auth.revokeClient(clientId, alice, 'req_6')).toBe('already-revoked')
    expect(await auth.revokeClient('22222222-2222-7222-8222-222222222222', alice, 'req_7')).toBe(
      'missing',
    )
  })

  test('lets the name of a revoked client be used again', async () => {
    const again = await auth.createClient({ name: 'ci', scopes: ['docs:read'] }, alice, 'req_8')
    expect(again.client.id).not.toBe(clientId)
    const both = (await auth.listClients()).filter((client) => client.name === 'ci')
    expect(both.map((client) => client.revoked_at === null).sort()).toEqual([false, true])
  })

  test('lists clients without their token hashes, the newest first', async () => {
    const clients = await auth.listClients()
    expect(clients.map((client) => client.name)).toEqual(['ci', 'batch', 'ci', 'pipeline'])
    for (const client of clients) {
      expect(Object.keys(client).sort()).toEqual([
        'created_at',
        'id',
        'last_used_at',
        'name',
        'revoked_at',
        'scopes',
      ])
    }
  })

  test('has an audit event for every creation and revocation, attributed to who acted', async () => {
    const rows = (await audit()).rows
    expect(
      rows.map((row) => [
        row.action,
        row.actor,
        row.client_id === null ? null : 'set',
        row.request_id,
      ]),
    ).toEqual([
      ['client.created', 'alice', null, 'req_0'],
      ['client.created', 'alice', null, 'req_1'],
      ['client.created', 'pipeline', 'set', 'req_3'],
      ['client.revoked', 'pipeline', 'set', 'req_4'],
      ['client.revoked', 'alice', null, 'req_5'],
      ['client.created', 'alice', null, 'req_8'],
    ])
    expect(rows[1].detail).toEqual({
      client: { id: clientId, name: 'ci' },
      scopes: ['docs:read', 'search'],
    })
    expect(rows[2].client_id).toBe(pipeline.kind === 'service' ? pipeline.clientId : null)
  })
})
