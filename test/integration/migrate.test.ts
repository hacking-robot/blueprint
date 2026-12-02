import { describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

      // The second migration creates the tables of the principals, the third that of the collections, and the fourth those of the documents and of the queue. The fifth adds an index, the sixth gives a document its milestone as a column and the listing its indexes, and the seventh creates the tables of what the indexer derives.
      const tables = await pool.query(
        "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
      )
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'asset_versions',
        'assets',
        'audit_events',
        'clients',
        'collections',
        'document_aliases',
        'document_chunks',
        'document_links',
        'document_sections',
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

      // A path is unique among the documents that are not deleted: the index has a condition. The collection is indexed, and the listing (R1.7) reads through six indexes more, none partial: the listing of an administrator reads the documents that are deleted through the same indexes. Sorted here, not by the database.
      const documentIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'documents'",
      )
      expect(
        documentIndexes.rows
          .map((row) => [
            row.indexname,
            /create unique index/i.test(row.indexdef),
            / where /i.test(row.indexdef),
          ])
          .sort(),
      ).toEqual([
        ['documents_collection_idx', false, false],
        ['documents_collection_updated_idx', false, false],
        ['documents_labels_idx', false, false],
        ['documents_live_path_key', true, true],
        ['documents_owners_idx', false, false],
        ['documents_path_idx', false, false],
        ['documents_pkey', true, false],
        ['documents_tags_idx', false, false],
        ['documents_updated_idx', false, false],
      ])
      // A folder is a range of paths compared by bytes: the index on the path is under the collation "C", whatever the collation of the database.
      const pathIndex = documentIndexes.rows.find((row) => row.indexname === 'documents_path_idx')
      expect(pathIndex?.indexdef).toMatch(/collate "C"/i)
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
      // A worker asks for the pending jobs whose time has come, and the list of jobs asks for those of one document (R1.9).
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
        ['jobs_document_idx', false, false],
        ['jobs_pending_idx', false, true],
        ['jobs_pkey', true, false],
      ])
      expect(String(jobIndexes.rows[0]?.indexdef)).toMatch(
        /\(\(payload ->> 'document_id'::text\)\)/,
      )
      // A job says when it was put on the queue, and when it ended (R1.9).
      const jobTimes = await pool.query(
        "select column_name, is_nullable from information_schema.columns where table_name = 'jobs' and column_name in ('created_at', 'finished_at') order by column_name",
      )
      expect(jobTimes.rows).toEqual([
        { column_name: 'created_at', is_nullable: 'NO' },
        { column_name: 'finished_at', is_nullable: 'YES' },
      ])

      // The extensions are usable, not only installed.
      await pool.query('create table probe (id int primary key, embedding vector(3), name text)')
      await pool.query('insert into probe values (1, $1, $2)', ['[1, 0, 0]', 'Café'])
      const found = await pool.query(
        "select id from probe where embedding <-> $1 < 0.01 and unaccent(name) ilike unaccent('CAFE')",
        ['[1, 0, 0]'],
      )
      expect(found.rows).toEqual([{ id: 1 }])

      // The tables of what the indexer derives (R1.8): a chunk is found by the words of its search vector through a GIN index, and no other index serves them, since every other read is by the document, through the primary key. Their rows exist only because their document does, and a link stops naming a document that is gone.
      const derivedIndexes = await pool.query(
        "select tablename, indexname, indexdef from pg_indexes where tablename in ('document_chunks', 'document_links', 'document_sections') order by tablename, indexname",
      )
      expect(
        derivedIndexes.rows.map((row) => [
          row.tablename,
          row.indexname,
          /unique/i.test(row.indexdef),
          /using gin/i.test(row.indexdef),
          /\(search_vector\)/i.test(row.indexdef),
        ]),
      ).toEqual([
        ['document_chunks', 'document_chunks_document_id_ord_pk', true, false, false],
        ['document_chunks', 'document_chunks_id_key', true, false, false],
        ['document_chunks', 'document_chunks_search_idx', false, true, true],
        ['document_links', 'document_links_document_id_ord_pk', true, false, false],
        ['document_links', 'document_links_resolved_asset_idx', false, false, false],
        ['document_sections', 'document_sections_document_id_ord_pk', true, false, false],
      ])
      const derivedKeys = await pool.query(
        `select conrelid::regclass::text as on_table, conname, confdeltype from pg_constraint
         where contype = 'f' and conrelid::regclass::text in ('document_chunks', 'document_links', 'document_sections')
         order by conrelid::regclass::text, conname`,
      )
      expect(derivedKeys.rows).toEqual([
        {
          on_table: 'document_chunks',
          conname: 'document_chunks_document_id_documents_id_fk',
          confdeltype: 'c',
        },
        {
          on_table: 'document_links',
          conname: 'document_links_document_id_documents_id_fk',
          confdeltype: 'c',
        },
        {
          on_table: 'document_links',
          conname: 'document_links_resolved_asset_id_assets_id_fk',
          confdeltype: 'n',
        },
        {
          on_table: 'document_links',
          conname: 'document_links_resolved_document_id_documents_id_fk',
          confdeltype: 'n',
        },
        {
          on_table: 'document_sections',
          conname: 'document_sections_document_id_documents_id_fk',
          confdeltype: 'c',
        },
      ])

      // The ninth migration creates `assets` with a unique partial index on live names per document, and `asset_versions`.
      const assetIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'assets' order by indexname",
      )
      expect(
        assetIndexes.rows.map((row) => [
          row.indexname,
          /create unique index/i.test(row.indexdef),
          / where /i.test(row.indexdef),
        ]),
      ).toEqual([
        ['assets_document_idx', false, false],
        ['assets_live_name_key', true, true],
        ['assets_pkey', true, false],
      ])

      // The tenth migration gives the audit log an index for the actor and one for the action. Each index of the log leads with what a filter names and goes on with the time.
      const auditIndexes = await pool.query(
        "select indexname, indexdef from pg_indexes where tablename = 'audit_events' order by indexname",
      )
      expect(
        auditIndexes.rows.map((row) => [
          row.indexname,
          /\((actor|action|client_id|document_id), ts\)/i.exec(row.indexdef)?.[1]?.toLowerCase() ??
            null,
        ]),
      ).toEqual([
        ['audit_events_action_idx', 'action'],
        ['audit_events_actor_idx', 'actor'],
        ['audit_events_client_idx', 'client_id'],
        ['audit_events_document_idx', 'document_id'],
        ['audit_events_pkey', null],
        ['audit_events_ts_idx', null],
      ])

      const applied = () =>
        pool.query('select hash from drizzle.__drizzle_migrations order by id').then((r) => r.rows)
      expect(await applied()).toHaveLength(10)
      await runMigrations(pool)
      expect(await applied()).toHaveLength(10)
    } finally {
      await pool.end()
      await container.stop()
    }
  }, 120_000)

  test('the sixth migration gives the documents that exist their milestone from their header, and the listing its indexes', async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 })
    // The migrations as they were before the listing, in a folder of their own.
    const earlier = mkdtempSync(join(tmpdir(), 'blueprint-migrations-'))
    const migrations = new URL('../../drizzle/', import.meta.url)
    try {
      const journal = JSON.parse(
        readFileSync(new URL('meta/_journal.json', migrations)).toString(),
      ) as { entries: { tag: string; when: number }[] }
      // The migrations after the listing, from the derived tables on, are left out with it.
      const tags = journal.entries
        .map((entry) => entry.tag)
        .filter((tag) => Number(tag.slice(0, 4)) < 5)
      expect(tags).toHaveLength(5)
      mkdirSync(join(earlier, 'meta'))
      for (const tag of tags)
        copyFileSync(new URL(`${tag}.sql`, migrations), join(earlier, `${tag}.sql`))
      writeFileSync(
        join(earlier, 'meta', '_journal.json'),
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((entry) => tags.includes(entry.tag)),
        }),
      )
      await runMigrations(pool, earlier)

      // A collection and two documents, as the service wrote them before the listing: one header names a milestone, and one does not.
      await pool.query(
        `insert into collections (id, kind, slug, name, owners) values ('00000000-0000-0000-0000-0000000000c1', 'application', 'checkout', 'Checkout', '{a}')`,
      )
      const document = (id: string, path: string, header: string) =>
        pool.query(
          `insert into documents (id, collection_id, path, title, type, status, owners, tags, labels, classification, language, header, media_type, current_revision, current_sha256, current_size_bytes, created_at, updated_at)
           values ($1, '00000000-0000-0000-0000-0000000000c1', $2, 'A document', 'prd', 'draft', '{a}', '{}', '{}', 'internal', 'en', $3::jsonb, 'text/markdown', 1, $4, 0, now(), now())`,
          [id, path, header, '0'.repeat(64)],
        )
      await document(
        '00000000-0000-7000-8000-000000000001',
        'applications/checkout/prd/with.md',
        '{"title": "A document", "milestone": "v2.1"}',
      )
      await document(
        '00000000-0000-7000-8000-000000000002',
        'applications/checkout/prd/without.md',
        '{"title": "A document"}',
      )
      await expect(pool.query('select milestone from documents')).rejects.toThrow(/column/)
      const before = await pool.query(
        `select column_name from information_schema.columns where table_name = 'documents' and column_name = 'milestone'`,
      )
      expect(before.rows).toEqual([])

      await runMigrations(pool)

      // The column is there, and every document that exists took its value from its header.
      expect(
        (await pool.query('select path, milestone from documents order by path')).rows,
      ).toEqual([
        { path: 'applications/checkout/prd/with.md', milestone: 'v2.1' },
        { path: 'applications/checkout/prd/without.md', milestone: null },
      ])
      const indexes = await pool.query(
        "select indexname from pg_indexes where tablename = 'documents'",
      )
      expect(indexes.rows.map((row) => row.indexname).sort()).toEqual([
        'documents_collection_idx',
        'documents_collection_updated_idx',
        'documents_labels_idx',
        'documents_live_path_key',
        'documents_owners_idx',
        'documents_path_idx',
        'documents_pkey',
        'documents_tags_idx',
        'documents_updated_idx',
      ])
      // Once more, nothing happens.
      const applied = () =>
        pool.query('select hash from drizzle.__drizzle_migrations order by id').then((r) => r.rows)
      expect(await applied()).toHaveLength(10)
      await runMigrations(pool)
      expect(await applied()).toHaveLength(10)
    } finally {
      rmSync(earlier, { recursive: true, force: true })
      await pool.end()
      await container.stop()
    }
  }, 120_000)

  test('the eighth migration gives the jobs that exist the time they were queued, and the list of jobs its index', async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 })
    // The migrations as they were before the worker, in a folder of their own.
    const earlier = mkdtempSync(join(tmpdir(), 'blueprint-migrations-'))
    const migrations = new URL('../../drizzle/', import.meta.url)
    try {
      const journal = JSON.parse(
        readFileSync(new URL('meta/_journal.json', migrations)).toString(),
      ) as { entries: { tag: string; when: number }[] }
      const tags = journal.entries
        .map((entry) => entry.tag)
        .filter((tag) => Number(tag.slice(0, 4)) < 7)
      expect(tags).toHaveLength(7)
      mkdirSync(join(earlier, 'meta'))
      for (const tag of tags)
        copyFileSync(new URL(`${tag}.sql`, migrations), join(earlier, `${tag}.sql`))
      writeFileSync(
        join(earlier, 'meta', '_journal.json'),
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((entry) => tags.includes(entry.tag)),
        }),
      )
      await runMigrations(pool, earlier)

      // Two jobs as the service wrote them before the worker existed: never taken, each due when it was queued.
      const queued = '2026-11-30T12:00:00.000Z'
      await pool.query(
        `insert into jobs (id, type, payload, run_at) values
           ('00000000-0000-7000-8000-0000000000a1', 'index', '{"document_id":"00000000-0000-7000-8000-0000000000b1","revision":1}', $1),
           ('00000000-0000-7000-8000-0000000000a2', 'index', '{"document_id":"00000000-0000-7000-8000-0000000000b2","revision":3}', $1 + interval '5 minutes')`,
        [queued],
      )
      const before = await pool.query(
        "select column_name from information_schema.columns where table_name = 'jobs' and column_name in ('created_at', 'finished_at')",
      )
      expect(before.rows).toEqual([])

      await runMigrations(pool)

      // The moment each was queued is the moment it was due, since no worker had taken it; none has ended.
      expect(
        (await pool.query('select id, created_at, run_at, finished_at from jobs order by id')).rows,
      ).toEqual([
        {
          id: '00000000-0000-7000-8000-0000000000a1',
          created_at: new Date(queued),
          run_at: new Date(queued),
          finished_at: null,
        },
        {
          id: '00000000-0000-7000-8000-0000000000a2',
          created_at: new Date('2026-11-30T12:05:00.000Z'),
          run_at: new Date('2026-11-30T12:05:00.000Z'),
          finished_at: null,
        },
      ])
      const index = await pool.query(
        "select indexdef from pg_indexes where tablename = 'jobs' and indexname = 'jobs_document_idx'",
      )
      expect(String(index.rows[0]?.indexdef)).toMatch(/\(\(payload ->> 'document_id'::text\)\)/)
      // The index answers the question of the list, the jobs of one document. On a table of two rows the planner reads it whole, so sequential scans are out of the question here.
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('set local enable_seqscan = off')
        const plan = await client.query(
          `explain (format json) select id from jobs where payload->>'document_id' = $1`,
          ['00000000-0000-7000-8000-0000000000b1'],
        )
        expect(JSON.stringify(plan.rows[0])).toContain('jobs_document_idx')
        await client.query('rollback')
      } finally {
        client.release()
      }
      const applied = () =>
        pool.query('select hash from drizzle.__drizzle_migrations order by id').then((r) => r.rows)
      expect(await applied()).toHaveLength(10)
      await runMigrations(pool)
      expect(await applied()).toHaveLength(10)
    } finally {
      rmSync(earlier, { recursive: true, force: true })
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
