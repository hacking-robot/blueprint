import { describe, expect, test } from 'bun:test'
import { getTableName } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import {
  assets,
  assetVersions,
  auditEvents,
  clients,
  collections,
  documentAliases,
  documentChunks,
  documentLinks,
  documentSections,
  documents,
  documentVersions,
  jobs,
} from '../../src/storage/db/schema'

/** The indexes a table defines, by name. What PostgreSQL makes of them is checked by the migration test. */
function indexesOf(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table).indexes.map((index) => index.config)
}

/** The columns of a table, in their order. */
const columnsOf = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).columns.map((column) => column.name)

const names = (columns: readonly { name: string }[]) => columns.map((column) => column.name)

/** The foreign keys of a table: its column, and the table and column they name. */
const foreignKeysOf = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).foreignKeys.map((key) => {
    const reference = key.reference()
    return [
      names(reference.columns).join(', '),
      getTableName(reference.foreignTable),
      names(reference.foreignColumns).join(', '),
    ]
  })

/** The columns of the primary key of a table, declared on the table or on one column. */
const primaryKeyOf = (table: Parameters<typeof getTableConfig>[0]) => {
  const config = getTableConfig(table)
  const declared = config.primaryKeys.flatMap((key) => names(key.columns))
  return declared.length > 0
    ? declared
    : config.columns.filter((column) => column.primary).map((column) => column.name)
}

describe('the clients table', () => {
  const indexes = indexesOf(clients)

  test('has the columns of architecture.md section 5.1', () => {
    expect(getTableConfig(clients).columns.map((column) => column.name)).toEqual([
      'id',
      'name',
      'scopes',
      'token_hash',
      'created_at',
      'revoked_at',
      'last_used_at',
    ])
  })

  test('makes the token hash unique, and the name unique among live clients only', () => {
    expect(
      indexes
        .filter((index) => index?.unique)
        .map((index) => index?.name)
        .sort(),
    ).toEqual(['clients_live_name_key', 'clients_token_hash_key'])
    // The index on the name has a condition: a revoked client is left out, which frees its name.
    expect(indexes.find((index) => index?.name === 'clients_live_name_key')?.where).toBeDefined()
    expect(indexes.find((index) => index?.name === 'clients_token_hash_key')?.where).toBeUndefined()
  })
})

describe('the audit_events table', () => {
  const indexes = indexesOf(auditEvents)

  test('records who acted, how, when and about what', () => {
    expect(getTableConfig(auditEvents).columns.map((column) => column.name)).toEqual([
      'id',
      'ts',
      'client_id',
      'actor',
      'action',
      'document_id',
      'revision',
      'request_id',
      'detail',
    ])
  })

  test('is indexed for the queries the audit log answers', () => {
    expect(indexes.map((index) => index?.name).sort()).toEqual([
      'audit_events_action_idx',
      'audit_events_actor_idx',
      'audit_events_client_idx',
      'audit_events_document_idx',
      'audit_events_ts_idx',
    ])
    const columnsOf = (name: string): string[] | undefined =>
      indexes
        .find((index) => index?.name === name)
        ?.columns.map((column) => (column as { name: string }).name)
    // Each filter of the log leads an index, and the time follows it: a page is read from the index in the order of the list.
    expect(columnsOf('audit_events_document_idx')).toEqual(['document_id', 'ts'])
    expect(columnsOf('audit_events_client_idx')).toEqual(['client_id', 'ts'])
    expect(columnsOf('audit_events_actor_idx')).toEqual(['actor', 'ts'])
    expect(columnsOf('audit_events_action_idx')).toEqual(['action', 'ts'])
    expect(columnsOf('audit_events_ts_idx')).toEqual(['ts'])
    for (const index of indexes) expect(index?.unique).toBe(false)
  })
})

describe('the collections table', () => {
  const indexes = indexesOf(collections)

  test('has the columns of architecture.md, section 5.1, and no column of status', () => {
    expect(getTableConfig(collections).columns.map((column) => column.name)).toEqual([
      'id',
      'kind',
      'slug',
      'name',
      'description',
      'owners',
      'archived_at',
      'default_classification',
      'labels',
      'created_at',
      'updated_at',
    ])
    // A collection is active or archived by `archived_at` alone, so nothing can say two things about it.
    expect(getTableConfig(collections).columns.map((column) => column.name)).not.toContain('status')
  })

  test('makes a collection unique by kind and slug for good', () => {
    expect(indexes).toHaveLength(1)
    expect(indexes[0]?.name).toBe('collections_kind_slug_key')
    expect(indexes[0]?.unique).toBe(true)
    // No condition: an archived collection keeps its row, so its slug is never given to another.
    expect(indexes[0]?.where).toBeUndefined()
    expect(indexes[0]?.columns.map((column) => (column as { name: string }).name)).toEqual([
      'kind',
      'slug',
    ])
  })

  test('takes the three kinds and the four classifications the header knows, and no other', () => {
    const kinds = getTableConfig(collections).columns.find((column) => column.name === 'kind')
    const classifications = getTableConfig(collections).columns.find(
      (column) => column.name === 'default_classification',
    )
    expect(kinds?.enumValues).toEqual(['initiative', 'application', 'infrastructure'])
    expect(classifications?.enumValues).toEqual([
      'public',
      'internal',
      'confidential',
      'restricted',
    ])
  })
})

describe('the documents table', () => {
  const indexes = indexesOf(documents)

  test('has the columns of architecture.md, section 5.1, except the index profile, which comes with R2.1', () => {
    expect(columnsOf(documents)).toEqual([
      'id',
      'collection_id',
      'path',
      'title',
      'type',
      'status',
      'stage',
      'summary',
      'milestone',
      'owners',
      'tags',
      'labels',
      'classification',
      'language',
      'approved_by',
      'approved_at',
      'header',
      'media_type',
      'current_revision',
      'current_sha256',
      'current_size_bytes',
      'index_status',
      'indexed_revision',
      'deleted_at',
      'created_at',
      'updated_at',
    ])
  })

  test('makes the path unique among the documents that are not deleted, and indexes the collection', () => {
    const path = indexes.find((index) => index?.name === 'documents_live_path_key')
    expect(path?.unique).toBe(true)
    expect(path?.columns.map((column) => (column as { name: string }).name)).toEqual(['path'])
    // The index has a condition: a deleted document is left out, so its path can be taken by a new document.
    expect(path?.where).toBeDefined()
    const collection = indexes.find((index) => index?.name === 'documents_collection_idx')
    expect(collection?.unique).toBe(false)
    expect(collection?.columns.map((column) => (column as { name: string }).name)).toEqual([
      'collection_id',
    ])
    expect(indexes).toHaveLength(8)
  })

  test('indexes what the listing reads: a range of paths by bytes, the newest first everywhere and in one collection, and the three lists a filter names', () => {
    const byName: Record<string, (typeof indexes)[number] | undefined> = Object.fromEntries(
      indexes.map((index) => [index?.name, index]),
    )
    const columns = (name: string) =>
      (byName[name]?.columns ?? []).map((column) => (column as { name?: string }).name)
    // The path is indexed under the collation "C", as an expression, since a folder is a range of paths compared by bytes. The migration test reads what PostgreSQL made of it.
    expect(byName.documents_path_idx?.columns[0]).toHaveProperty('queryChunks')
    expect(columns('documents_path_idx')).toEqual([undefined, 'id'])
    // The id behind each field makes the order stable, and the cursor of a page a condition of the index.
    expect(columns('documents_updated_idx')).toEqual(['updated_at', 'id'])
    expect(columns('documents_collection_updated_idx')).toEqual([
      'collection_id',
      'updated_at',
      'id',
    ])
    expect(columns('documents_tags_idx')).toEqual(['tags'])
    expect(columns('documents_owners_idx')).toEqual(['owners'])
    // The labels are indexed for containment alone, as an expression.
    expect(byName.documents_labels_idx?.columns[0]).toHaveProperty('queryChunks')
    // None is unique, and none is partial: the listing of an administrator reads the documents that are deleted through the same indexes.
    expect(
      indexes.map((index) => [index?.unique, index?.where === undefined, index?.name]),
    ).toEqual([
      [true, false, 'documents_live_path_key'],
      ...[
        'documents_collection_idx',
        'documents_path_idx',
        'documents_updated_idx',
        'documents_collection_updated_idx',
        'documents_tags_idx',
        'documents_owners_idx',
        'documents_labels_idx',
      ].map((name) => [false, true, name]),
    ])
  })

  test(`takes the vocabularies of its header from the header module, and its index states from the domain`, () => {
    const column = (name: string) =>
      getTableConfig(documents).columns.find((it) => it.name === name)
    expect(column('type')?.enumValues).toEqual([
      'prd',
      'architecture',
      'adr',
      'rfc',
      'runbook',
      'guide',
    ])
    expect(column('status')?.enumValues).toHaveLength(7)
    expect(column('stage')?.enumValues).toEqual([
      'not-started',
      'in-progress',
      'implemented',
      'deferred',
      'abandoned',
    ])
    expect(column('classification')?.enumValues).toEqual([
      'public',
      'internal',
      'confidential',
      'restricted',
    ])
    expect(column('index_status')?.enumValues).toEqual(['pending', 'indexing', 'indexed', 'failed'])
    // A new document waits for the indexer.
    expect(column('index_status')?.default).toBe('pending')
  })

  test('places every document in a collection that exists', () => {
    expect(foreignKeysOf(documents)).toEqual([['collection_id', 'collections', 'id']])
  })

  test('takes the time of no column from the clock of the database, on any table of a document', () => {
    // Every time of a document is a Date of JavaScript that the service set, to the millisecond, and the cursor of the listing names one as `toISOString()` writes it (R1.7). A row whose time has more precision than that, which only the clock of the database writes, made a walk skip the rows that share its millisecond, and in the order of the oldest first repeat one for ever: tried in the review of R1.7 by writing such a time into a row by hand. A default of `now()` on a column would write one on every write.
    for (const table of [documents, documentVersions, documentAliases]) {
      const withDefault = getTableConfig(table).columns.filter(
        (column) => column.dataType === 'date' && column.default !== undefined,
      )
      expect(names(withDefault), getTableName(table)).toEqual([])
    }
  })
})

describe('the document_versions table', () => {
  test('has one row per revision, numbered from the primary key, and names the client that wrote it', () => {
    expect(columnsOf(documentVersions)).toEqual([
      'document_id',
      'revision',
      'sha256',
      'size_bytes',
      'header',
      'change_note',
      'author',
      'author_client_id',
      'created_at',
    ])
    expect(primaryKeyOf(documentVersions)).toEqual(['document_id', 'revision'])
    expect(indexesOf(documentVersions)).toEqual([])
    expect(foreignKeysOf(documentVersions)).toEqual([
      ['document_id', 'documents', 'id'],
      ['author_client_id', 'clients', 'id'],
    ])
  })
})

describe('the document_aliases table', () => {
  test('gives each former path to one document', () => {
    expect(columnsOf(documentAliases)).toEqual(['alias', 'document_id', 'created_at'])
    expect(primaryKeyOf(documentAliases)).toEqual(['alias'])
    expect(foreignKeysOf(documentAliases)).toEqual([['document_id', 'documents', 'id']])
  })

  test('is indexed by its document, which every read of a document asks by', () => {
    // Found in the review of R1.4: the table had only the key of the alias, so the read scanned the whole table, however few aliases a document had.
    const indexes = indexesOf(documentAliases)
    expect(indexes).toHaveLength(1)
    expect(indexes[0]?.name).toBe('document_aliases_document_idx')
    expect(indexes[0]?.unique).toBe(false)
    expect(indexes[0]?.columns.map((column) => (column as { name: string }).name)).toEqual([
      'document_id',
    ])
  })
})

describe('the jobs table', () => {
  test('is the queue of architecture.md, section 5.1, indexed by state and time for a worker that claims a job', () => {
    expect(columnsOf(jobs)).toEqual([
      'id',
      'type',
      'payload',
      'status',
      'attempts',
      'run_at',
      'locked_at',
      'locked_by',
      'last_error',
      'created_at',
      'finished_at',
    ])
    const indexes = indexesOf(jobs)
    const pending = indexes.find((index) => index?.name === 'jobs_pending_idx')
    expect(pending?.unique).toBe(false)
    expect(pending?.columns.map((column) => (column as { name: string }).name)).toEqual([
      'status',
      'run_at',
    ])
    // The jobs of one document, as an expression on the payload: what the list of jobs can be asked for (R1.9). The migration test reads what PostgreSQL made of it.
    const byName: Record<string, (typeof indexes)[number] | undefined> = Object.fromEntries(
      indexes.map((index) => [index?.name, index]),
    )
    expect(byName.jobs_document_idx?.columns[0]).toHaveProperty('queryChunks')
    expect(byName.jobs_document_idx?.unique).toBe(false)
    expect(indexes.map((index) => index?.name)).toEqual(['jobs_pending_idx', 'jobs_document_idx'])
    expect(
      getTableConfig(jobs).columns.find((column) => column.name === 'created_at')?.notNull,
    ).toBe(true)
    expect(
      getTableConfig(jobs).columns.find((column) => column.name === 'finished_at')?.notNull,
    ).toBe(false)
    const status = getTableConfig(jobs).columns.find((column) => column.name === 'status')
    expect(status?.enumValues).toEqual(['pending', 'running', 'done', 'dead'])
    expect(status?.default).toBe('pending')
  })
})

describe('the tables of what the indexer derives', () => {
  test('the outline has one row a heading, in the order of the file, with byte offsets into it', () => {
    expect(columnsOf(documentSections)).toEqual([
      'document_id',
      'revision',
      'ord',
      'depth',
      'heading_text',
      'slug',
      'start_offset',
      'end_offset',
    ])
    expect(primaryKeyOf(documentSections)).toEqual(['document_id', 'ord'])
    expect(indexesOf(documentSections)).toEqual([])
  })

  test('the chunks are found by their document and their place, by their id, and by the words of their search vector', () => {
    expect(columnsOf(documentChunks)).toEqual([
      'id',
      'document_id',
      'revision',
      'ord',
      'section_ord',
      'heading_path',
      'text',
      'token_count',
      'source',
      'search_vector',
    ])
    expect(primaryKeyOf(documentChunks)).toEqual(['document_id', 'ord'])
    const search = indexesOf(documentChunks).find(
      (index) => index?.name === 'document_chunks_search_idx',
    )
    expect(search?.unique).toBe(false)
    expect(search?.columns.map((column) => (column as { name: string }).name)).toEqual([
      'search_vector',
    ])
    expect(
      indexesOf(documentChunks).find((index) => index?.name === 'document_chunks_id_key')?.unique,
    ).toBe(true)
    const source = getTableConfig(documentChunks).columns.find((column) => column.name === 'source')
    expect(source?.enumValues).toEqual(['document', 'header'])
  })

  test('the links name their kind, their target as written and as read, what it names, its fragment, and the document it resolved to', () => {
    expect(columnsOf(documentLinks)).toEqual([
      'document_id',
      'revision',
      'ord',
      'kind',
      'raw_target',
      'target',
      'target_kind',
      'fragment',
      'resolved_document_id',
      'resolved_asset_id',
      'start_offset',
      'end_offset',
      'line',
      'column',
    ])
    expect(primaryKeyOf(documentLinks)).toEqual(['document_id', 'ord'])
    expect(indexesOf(documentLinks).map((index) => index?.name)).toEqual([
      'document_links_resolved_asset_idx',
    ])
    const of = (name: string) =>
      getTableConfig(documentLinks).columns.find((column) => column.name === name)?.enumValues
    expect(of('kind')).toEqual(['link', 'image', 'definition', 'autolink', 'wiki', 'html'])
    expect(of('target_kind')).toEqual(['external', 'fragment', 'id', 'path'])
  })

  test('exist only because their document does: their rows go with it when it is purged, and a link stops naming a document or asset that is gone', () => {
    const onDelete = (table: Parameters<typeof getTableConfig>[0]) =>
      getTableConfig(table).foreignKeys.map((key) => {
        const reference = key.reference()
        return [
          names(reference.columns).join(', '),
          getTableName(reference.foreignTable),
          key.onDelete,
        ]
      })
    expect(onDelete(documentSections)).toEqual([['document_id', 'documents', 'cascade']])
    expect(onDelete(documentChunks)).toEqual([['document_id', 'documents', 'cascade']])
    expect(onDelete(documentLinks)).toEqual([
      ['document_id', 'documents', 'cascade'],
      ['resolved_document_id', 'documents', 'set null'],
      ['resolved_asset_id', 'assets', 'set null'],
    ])
  })
})

describe('the assets and asset_versions tables', () => {
  test('have the columns, unique partial live-name index and primary key of architecture.md section 5.1', () => {
    expect(columnsOf(assets)).toEqual([
      'id',
      'document_id',
      'name',
      'content_type',
      'current_version',
      'sha256',
      'size_bytes',
      'deleted_at',
      'created_at',
      'updated_at',
    ])
    expect(foreignKeysOf(assets)).toEqual([['document_id', 'documents', 'id']])
    const assetIndexes = indexesOf(assets)
    expect(assetIndexes.map((index) => index?.name)).toEqual([
      'assets_live_name_key',
      'assets_document_idx',
    ])
    expect(assetIndexes.find((i) => i?.name === 'assets_live_name_key')?.unique).toBe(true)

    expect(columnsOf(assetVersions)).toEqual([
      'asset_id',
      'version',
      'sha256',
      'size_bytes',
      'content_type',
      'author',
      'author_client_id',
      'created_at',
    ])
    expect(primaryKeyOf(assetVersions)).toEqual(['asset_id', 'version'])
    expect(foreignKeysOf(assetVersions)).toEqual([
      ['asset_id', 'assets', 'id'],
      ['author_client_id', 'clients', 'id'],
    ])
  })
})

describe('the audit_events table and documents', () => {
  test('names a document that exists, as it names a client that exists', () => {
    expect(foreignKeysOf(auditEvents)).toEqual([
      ['client_id', 'clients', 'id'],
      ['document_id', 'documents', 'id'],
    ])
  })
})
