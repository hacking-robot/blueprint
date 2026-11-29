import { describe, expect, test } from 'bun:test'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { auditEvents, clients, collections } from '../../src/storage/db/schema'

/** The indexes a table defines, by name. What PostgreSQL makes of them is checked by the migration test. */
function indexesOf(table: typeof clients | typeof auditEvents | typeof collections) {
  return getTableConfig(table).indexes.map((index) => index.config)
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
      'audit_events_client_idx',
      'audit_events_document_idx',
      'audit_events_ts_idx',
    ])
    const byDocument = indexes.find((index) => index?.name === 'audit_events_document_idx')
    expect(byDocument?.columns.map((column) => (column as { name: string }).name)).toEqual([
      'document_id',
      'ts',
    ])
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
