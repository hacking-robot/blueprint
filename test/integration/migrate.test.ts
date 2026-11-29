import { describe, expect, test } from 'bun:test'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import pg from 'pg'
import { runMigrations } from '../../src/storage/db/migrate'

const EXTENSIONS = ['pg_trgm', 'unaccent', 'vector']

describe('database migrations', () => {
  test('apply to a fresh database, install the extensions, and can be run again', async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 })
    try {
      await runMigrations(pool)

      const extensions = await pool.query(
        'select extname, extversion from pg_extension where extname = any($1::text[]) order by extname',
        [EXTENSIONS],
      )
      expect(extensions.rows).toEqual([
        { extname: 'pg_trgm', extversion: expect.any(String) },
        { extname: 'unaccent', extversion: expect.any(String) },
        { extname: 'vector', extversion: '0.8.7' },
      ])

      // The second migration creates the tables of the principals, and the third that of the collections.
      const tables = await pool.query(
        "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
      )
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'audit_events',
        'clients',
        'collections',
      ])

      // A token hash is unique. A name is unique only among clients that are not revoked.
      const clientIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'clients' order by indexname",
      )
      expect(
        clientIndexes.rows.map((row) => [
          row.indexname,
          /create unique index/i.test(row.indexdef),
          / where /i.test(row.indexdef),
        ]),
      ).toEqual([
        ['clients_live_name_key', true, true],
        ['clients_pkey', true, false],
        ['clients_token_hash_key', true, false],
      ])

      // A collection is unique by kind and slug for good: the index has no condition, so an archived collection keeps its slug.
      const collectionIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'collections' order by indexname",
      )
      expect(
        collectionIndexes.rows.map((row) => [
          row.indexname,
          /create unique index/i.test(row.indexdef),
          /\(kind, slug\)/i.test(row.indexdef),
          / where /i.test(row.indexdef),
        ]),
      ).toEqual([
        ['collections_kind_slug_key', true, true, false],
        ['collections_pkey', true, false, false],
      ])
      const collectionColumns = await pool.query(
        "select column_name, data_type, is_nullable from information_schema.columns where table_name = 'collections' order by ordinal_position",
      )
      expect(collectionColumns.rows).toEqual([
        { column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
        { column_name: 'kind', data_type: 'text', is_nullable: 'NO' },
        { column_name: 'slug', data_type: 'text', is_nullable: 'NO' },
        { column_name: 'name', data_type: 'text', is_nullable: 'NO' },
        { column_name: 'description', data_type: 'text', is_nullable: 'YES' },
        { column_name: 'owners', data_type: 'ARRAY', is_nullable: 'NO' },
        { column_name: 'archived_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
        { column_name: 'default_classification', data_type: 'text', is_nullable: 'YES' },
        { column_name: 'labels', data_type: 'jsonb', is_nullable: 'NO' },
        { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
        { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      ])

      // An audit event can only name a client that exists.
      const constraints = await pool.query(
        "select contype, conname from pg_constraint where conrelid = 'audit_events'::regclass order by conname",
      )
      expect(constraints.rows).toContainEqual({
        contype: 'f',
        conname: 'audit_events_client_id_clients_id_fk',
      })

      // The extensions are usable, not only installed.
      await pool.query('create table probe (id int primary key, embedding vector(3), name text)')
      await pool.query('insert into probe values (1, $1, $2)', ['[1, 0, 0]', 'Café'])
      const found = await pool.query(
        "select id from probe where embedding <-> $1 < 0.01 and unaccent(name) ilike unaccent('CAFE')",
        ['[1, 0, 0]'],
      )
      expect(found.rows).toEqual([{ id: 1 }])

      const applied = () =>
        pool.query('select hash from drizzle.__drizzle_migrations order by id').then((r) => r.rows)
      expect(await applied()).toHaveLength(3)
      await runMigrations(pool)
      expect(await applied()).toHaveLength(3)
    } finally {
      await pool.end()
      await container.stop()
    }
  }, 120_000)

  test('the migrate script runs against a fresh database and exits cleanly', async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    try {
      const run = () =>
        Bun.spawn(['bun', 'scripts/migrate.ts'], {
          env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: container.getConnectionUri() },
          stdout: 'pipe',
          stderr: 'pipe',
        }).exited
      expect(await run()).toBe(0)
      expect(await run()).toBe(0)
    } finally {
      await container.stop()
    }
  }, 120_000)
})
