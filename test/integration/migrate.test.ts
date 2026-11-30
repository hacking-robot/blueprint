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

      // The second migration creates the tables of the principals, the third that of the collections, and the fourth those of the documents and of the queue. The fifth adds an index.
      const tables = await pool.query(
        "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
      )
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'audit_events',
        'clients',
        'collections',
        'document_aliases',
        'document_versions',
        'documents',
        'jobs',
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

      // An audit event can only name a client or a document that exists.
      const auditConstraints = await pool.query(
        "select contype, conname from pg_constraint where conrelid = 'audit_events'::regclass and contype = 'f' order by conname",
      )
      expect(auditConstraints.rows).toEqual([
        { contype: 'f', conname: 'audit_events_client_id_clients_id_fk' },
        { contype: 'f', conname: 'audit_events_document_id_documents_id_fk' },
      ])

      // A path is unique among the documents that are not deleted: the index has a condition. The collection is indexed for listing.
      const documentIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'documents' order by indexname",
      )
      expect(
        documentIndexes.rows.map((row) => [
          row.indexname,
          /create unique index/i.test(row.indexdef),
          / where /i.test(row.indexdef),
        ]),
      ).toEqual([
        ['documents_collection_idx', false, false],
        ['documents_live_path_key', true, true],
        ['documents_pkey', true, false],
      ])
      // Every document is in a collection, every version is of a document, every alias is of a document, and a version names a client that exists.
      const documentConstraints = await pool.query(
        `select conrelid::regclass::text as table, conname from pg_constraint
         where contype = 'f' and conrelid::regclass::text in ('documents', 'document_versions', 'document_aliases')
         order by conrelid::regclass::text, conname`,
      )
      // Sorted here and not by the database, whose collation puts `documents` before `document_versions`.
      expect(documentConstraints.rows.map((row) => `${row.table}.${row.conname}`).sort()).toEqual(
        [
          'document_aliases.document_aliases_document_id_documents_id_fk',
          'document_versions.document_versions_author_client_id_clients_id_fk',
          'document_versions.document_versions_document_id_documents_id_fk',
          'documents.documents_collection_id_collections_id_fk',
        ].sort(),
      )
      const versionKey = await pool.query(
        "select conname from pg_constraint where conrelid = 'document_versions'::regclass and contype = 'p'",
      )
      expect(versionKey.rows).toEqual([{ conname: 'document_versions_document_id_revision_pk' }])
      // The former paths of a document are found by its id without scanning the table. The fifth migration adds the index.
      const aliasIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'document_aliases' order by indexname",
      )
      expect(
        aliasIndexes.rows.map((row) => [row.indexname, /\(document_id\)/i.test(row.indexdef)]),
      ).toEqual([
        ['document_aliases_document_idx', true],
        ['document_aliases_pkey', false],
      ])
      // A worker asks for the pending jobs whose time has come.
      const jobIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'jobs' order by indexname",
      )
      expect(
        jobIndexes.rows.map((row) => [
          row.indexname,
          /create unique index/i.test(row.indexdef),
          /\(status, run_at\)/i.test(row.indexdef),
        ]),
      ).toEqual([
        ['jobs_pending_idx', false, true],
        ['jobs_pkey', true, false],
      ])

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
      expect(await applied()).toHaveLength(5)
      await runMigrations(pool)
      expect(await applied()).toHaveLength(5)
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
