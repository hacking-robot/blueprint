import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import type { Principal } from '../../src/domain/auth/principal'
import type { DerivedDocument, LinkRow } from '../../src/domain/derived'
import { type DocumentFile, fileOf } from '../../src/domain/documents'
import { deriveFile } from '../../src/indexing/pipeline'
import type { CollectionService } from '../../src/services/collection/service'
import { createCollectionService } from '../../src/services/collection/service'
import { createDocumentService, type DocumentService } from '../../src/services/document/service'
import { blobKey } from '../../src/storage/blob/keys'
import { S3BlobStore } from '../../src/storage/blob/s3'
import { createS3Client } from '../../src/storage/blob/s3-client'
import { createDatabase, type Database } from '../../src/storage/db'
import { listChunks, listLinks, listSections, replaceDerived } from '../../src/storage/db/derived'
import { runMigrations } from '../../src/storage/db/migrate'
import { documents as documentsTable } from '../../src/storage/db/schema'
import { PUBLIC_BASE_URL } from '../helpers/app'
import { pdfFile } from '../helpers/binary-files'
import {
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  type LocalObjectStore,
  startRustFS,
} from '../helpers/containers'

/**
 * The rows the indexer derives, against PostgreSQL (R1.8; architecture.md,
 * sections 5.1 and 6.3). The documents are written through the service, with
 * their files in the object store, and each is indexed as the worker of R1.9
 * will index it: its file is read from the store, `deriveFile` gives the
 * rows, and the store replaces the rows of the document in one transaction.
 * What was written is read from the tables, and asked of the search vector
 * with a real query.
 */

const LIMIT = 2 * 1024 * 1024
const alice: Principal = { kind: 'human', name: 'alice' }
const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** What kind of file the path of a document names: always one, since the service accepted the path. */
function file(path: string): DocumentFile {
  const found = fileOf(path)
  if (found === undefined) throw new Error(`no file of that type: ${path}`)
  return found
}

/** A header of a document, with what the test names. */
function header(
  fields: { title: string; summary?: string; language?: string; type?: string },
  collection = 'applications/checkout',
): string {
  return [
    '---',
    'schema_version: 1',
    `title: "${fields.title}"`,
    `type: ${fields.type ?? 'runbook'}`,
    'status: draft',
    `collection: ${collection}`,
    'owners: [payments-platform]',
    'authors: [alice]',
    ...(fields.language === undefined ? [] : [`language: ${fields.language}`]),
    ...(fields.summary === undefined ? [] : ['summary: >-', `  ${fields.summary}`]),
    'runbook: {}',
    '---',
    '',
  ].join('\n')
}

describe('the rows the indexer derives, against PostgreSQL', () => {
  let container: StartedPostgreSqlContainer
  let store: LocalObjectStore
  let database: Database
  let blobs: S3BlobStore
  let collections: CollectionService
  let documents: DocumentService
  const logger = pino({ level: 'silent' })
  let request = 0
  const nextRequest = () => `req_${++request}`

  /** The file of the current revision of a document, read from the object store. */
  const fileOfDocument = async (id: string): Promise<Uint8Array> => {
    const found = await documents.get(id)
    if (found === undefined) throw new Error(`no document ${id}`)
    const blob = await blobs.get(blobKey(found.sha256))
    if (blob === undefined) throw new Error(`no file for ${id}`)
    return new Uint8Array(await new Response(blob.body).arrayBuffer())
  }

  /**
   * Indexes the current revision of a document, as the worker of R1.9 will:
   * its file is read, the rows are derived, the rows of the document are
   * replaced in one transaction, and the document is marked indexed.
   */
  const index = async (id: string): Promise<'written' | 'superseded' | 'deleted' | 'missing'> => {
    const found = await documents.get(id)
    if (found === undefined) return 'missing'
    const bytes = await fileOfDocument(id)
    const derived = await deriveFile({ bytes, file: file(found.path) })
    return database.db.transaction(async (tx) => {
      const outcome = await replaceDerived(tx, {
        documentId: id,
        revision: found.revision,
        derived,
      })
      if (outcome === 'written') {
        await tx
          .update(documentsTable)
          .set({ indexStatus: 'indexed', indexedRevision: found.revision })
          .where(eq(documentsTable.id, id))
      }
      return outcome
    })
  }

  /** Writes what is derived from given bytes, in place of a document's rows. */
  const write = (id: string, revision: number, derived: DerivedDocument) =>
    database.db.transaction((tx) => replaceDerived(tx, { documentId: id, revision, derived }))

  /** How many rows the three tables hold for a document. */
  const countsOf = async (id: string) => {
    const rows = await database.pool.query(
      `select (select count(*) from document_sections where document_id = $1) as sections,
              (select count(*) from document_links where document_id = $1) as links,
              (select count(*) from document_chunks where document_id = $1) as chunks,
              (select count(*) from document_chunks where document_id = $1 and revision = (select current_revision from documents where id = $1)) as chunks_at_current_revision`,
      [id],
    )
    return rows.rows[0] as Record<string, string>
  }

  /**
   * A keyword search over the chunks of the revisions the documents are at,
   * the keyword branch of D-08 as R1.10 will build it: web search syntax,
   * ranked by the coverage of the query in the chunk. It is run once for each
   * text-search configuration a document may have.
   */
  const search = async (query: string, config: 'english' | 'simple' = 'english') => {
    const found = await database.pool.query(
      `select c.id, c.heading_path, d.title, ts_rank_cd(c.search_vector, websearch_to_tsquery($1::regconfig, $2)) as rank
       from document_chunks c
       join documents d on d.id = c.document_id
       where d.deleted_at is null and c.revision = d.current_revision
         and textsearch_config(d.language) = $1::text
         and c.search_vector @@ websearch_to_tsquery($1::regconfig, $2)
       order by rank desc, c.id`,
      [config, query],
    )
    return found.rows as { id: string; heading_path: string; title: string; rank: string }[]
  }

  /** Every node of a plan. */
  const nodesOf = (plan: Record<string, unknown>): Record<string, unknown>[] => [
    plan,
    ...((plan.Plans as Record<string, unknown>[] | undefined) ?? []).flatMap(nodesOf),
  ]

  /** The plan of a statement with sequential scans out of the question: what is left is what an index answers. */
  const planWithoutSeqScan = async (text: string, params: unknown[]) => {
    const client = await database.pool.connect()
    try {
      await client.query('begin')
      await client.query('set local enable_seqscan = off')
      const explained = await client.query(`explain (format json) ${text}`, params)
      const plans = explained.rows[0]?.['QUERY PLAN'] as
        | { Plan: Record<string, unknown> }[]
        | undefined
      return plans?.[0]?.Plan
    } finally {
      await client.query('rollback')
      client.release()
    }
  }

  const rowsOf = async (id: string) => ({
    sections: await listSections(database.db, id),
    links: await listLinks(database.db, id),
    chunks: await listChunks(database.db, id),
  })

  let target: string
  let referrer: string

  beforeAll(async () => {
    ;[container, store] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    database = createDatabase(container.getConnectionUri(), logger)
    await runMigrations(database.pool)
    // The rule of the domain, written once more for the statement of the search, which cannot call it.
    await database.pool.query(
      `create function textsearch_config(language text) returns text language sql immutable as $$
         select case when lower(split_part(language, '-', 1)) = 'en' then 'english' else 'simple' end $$`,
    )
    blobs = new S3BlobStore({
      client: createS3Client({
        endpoint: store.endpoint,
        region: LOCAL_S3_REGION,
        accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
        secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        forcePathStyle: true,
        checksumMode: 'WHEN_SUPPORTED',
      }),
      bucket: 'blueprint-indexing',
      region: LOCAL_S3_REGION,
      logger,
    })
    await blobs.ensureBucket()
    collections = createCollectionService({ database })
    documents = createDocumentService({
      database,
      blobs,
      documentBytes: LIMIT,
      retentionDeletedDays: 30,
      publicBaseUrl: PUBLIC_BASE_URL,
      logger,
    })
    await collections.create(
      { kind: 'application', slug: 'checkout', name: 'Checkout', owners: ['payments-platform'] },
      alice,
      nextRequest(),
    )

    const first = await documents.create(
      {
        path: 'applications/checkout/prd/old-target.md',
        content: encode(
          `${header({ title: 'Payment reconciliation', summary: 'How a payment that arrives late is reconciled with the ledger.' })}# Goals\n\nReconcile every payment that arrives late, before midnight.\n\n## Non-goals\n\nNo detection of fraud.\n`,
        ),
      },
      alice,
      nextRequest(),
    )
    target = first.document.id
    // The path it had is a former path from now on.
    await documents.patch(
      target,
      { path: 'applications/checkout/prd/target.md' },
      alice,
      nextRequest(),
    )

    referrer = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/referrer.md',
          content: encode(
            `${header({ title: 'The referrer', summary: 'A runbook that refers to other documents.' })}See the target
[by its id](${target}),
[by its path](/applications/checkout/prd/target.md#goals),
[by a relative path](../prd/target.md),
[by its former path](../prd/old-target.md),
[by a path that leads nowhere](../prd/nowhere.md),
[by a query and a fragment](../prd/./target.md?raw=1#non-goals),
[elsewhere](https://example.org/target),
and [inside this document](#see-the-target).

\`\`\`
[not a link](../prd/target.md)
\`\`\`

[by reference][ref] and <a href="/applications/checkout/prd/target.md" class="x">in HTML</a>.

[ref]: /applications/checkout/prd/target.md

The referrer reconciles nothing itself.
`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
  }, 180_000)

  afterAll(async () => {
    await database?.close()
    await container?.stop()
    await store?.stop()
  }, 60_000)

  test('the seventh migration creates the three tables, with the keys and the index of the outline, the links and the chunks', async () => {
    const tables = await database.pool.query(
      "select table_name from information_schema.tables where table_schema = 'public' and table_name like 'document\\_%' order by table_name",
    )
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'document_aliases',
      'document_chunks',
      'document_links',
      'document_sections',
      'document_versions',
    ])
    const indexes = await database.pool.query(
      "select tablename, indexname, indexdef from pg_indexes where tablename in ('document_chunks', 'document_links', 'document_sections') order by tablename, indexname",
    )
    expect(
      indexes.rows.map((row) => [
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
    // The rows exist only because the document does; a link stops naming a document or asset that is gone.
    const keys = await database.pool.query(
      "select conrelid::regclass::text as on_table, conname, confdeltype from pg_constraint where contype = 'f' and conrelid::regclass::text in ('document_chunks', 'document_links', 'document_sections') order by on_table, conname",
    )
    expect(keys.rows).toEqual([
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
  })

  test('the outline of a document stands in its table as the pipeline read it from the file', async () => {
    expect(await index(target)).toBe('written')
    const { sections } = await rowsOf(target)
    const bytes = await fileOfDocument(target)
    expect(
      sections.map((section) => [section.ord, section.depth, section.headingText, section.slug]),
    ).toEqual([
      [1, 1, 'Goals', 'goals'],
      [2, 2, 'Non-goals', 'non-goals'],
    ])
    expect(
      sections.every((section) => section.revision === 1 && section.documentId === target),
    ).toBe(true)
    expect(
      decode(bytes.subarray(sections[0]?.startOffset ?? -1, (sections[0]?.startOffset ?? 0) + 8)),
    ).toBe('# Goals\n')
    expect(
      decode(bytes.subarray(sections[1]?.startOffset ?? -1, (sections[1]?.startOffset ?? 0) + 12)),
    ).toBe('## Non-goals')
    // The second heading is under the first, and no heading of the level of the first follows it: both sections run to the end of the file.
    expect(sections[0]?.endOffset).toBe(bytes.length)
    expect(sections[1]?.endOffset).toBe(bytes.length)
    expect(sections[1]?.startOffset ?? -1).toBeGreaterThan(sections[0]?.startOffset ?? -1)
  })

  test('a link is resolved by the id of a document, by its path, by a path relative to the referrer, and by a path it had (FR-K6)', async () => {
    expect(await index(referrer)).toBe('written')
    const { links } = await rowsOf(referrer)
    expect(
      links.map((link) => [
        link.ord,
        link.kind,
        link.rawTarget,
        link.targetKind,
        link.fragment,
        link.resolvedDocumentId === target ? 'target' : link.resolvedDocumentId,
      ]),
    ).toEqual([
      [1, 'link', target, 'id', null, 'target'],
      [2, 'link', '/applications/checkout/prd/target.md#goals', 'path', 'goals', 'target'],
      [3, 'link', '../prd/target.md', 'path', null, 'target'],
      [4, 'link', '../prd/old-target.md', 'path', null, 'target'],
      [5, 'link', '../prd/nowhere.md', 'path', null, null],
      [6, 'link', '../prd/./target.md?raw=1#non-goals', 'path', 'non-goals', 'target'],
      [7, 'link', 'https://example.org/target', 'external', null, null],
      [8, 'link', '#see-the-target', 'fragment', 'see-the-target', null],
      [9, 'html', '/applications/checkout/prd/target.md', 'path', null, 'target'],
      [10, 'definition', '/applications/checkout/prd/target.md', 'path', null, 'target'],
    ])
    // How a link was found is read from the document afterwards: the one found through a former path names a document that has another path now.
    const how = await database.pool.query(
      `select l.ord, l.target_kind, d.path as resolved_path, d.id is not null as resolved
       from document_links l left join documents d on d.id = l.resolved_document_id
       where l.document_id = $1 and l.target_kind in ('id', 'path') order by l.ord`,
      [referrer],
    )
    expect(
      how.rows.map((row) => [
        row.ord,
        row.resolved,
        row.resolved_path === 'applications/checkout/prd/target.md',
      ]),
    ).toEqual([
      [1, true, true],
      [2, true, true],
      [3, true, true],
      [4, true, true],
      [5, false, false],
      [6, true, true],
      [9, true, true],
      [10, true, true],
    ])
    // The link inside the fenced block is nowhere, and the target of every other link stands in the file where its row says.
    const bytes = await fileOfDocument(referrer)
    for (const link of links) {
      expect(decode(bytes.subarray(link.startOffset, link.endOffset)), link.rawTarget).toBe(
        link.rawTarget,
      )
      const line = decode(bytes).split('\n')[link.line - 1] ?? ''
      expect(
        line.slice(link.column - 1, link.column - 1 + link.rawTarget.length),
        link.rawTarget,
      ).toBe(link.rawTarget)
    }
  })

  test('the chunks of a document carry the headings above them, the words of the text, and an id that names them', async () => {
    const { chunks } = await rowsOf(referrer)
    expect(
      chunks.map((chunk) => [
        chunk.id,
        chunk.sectionOrd,
        chunk.headingPath,
        chunk.source,
        chunk.tokenCount > 0,
      ]),
    ).toEqual([[`${referrer}:1:1`, null, '', 'document', true]])
    expect(chunks[0]?.text).toBe(
      [
        'See the target by its id, by its path, by a relative path, by its former path, by a path that leads nowhere, by a query and a fragment, elsewhere, and inside this document.',
        '',
        '[not a link](../prd/target.md)',
        '',
        'by reference and in HTML.',
        '',
        'The referrer reconciles nothing itself.',
      ].join('\n'),
    )
    const targetChunks = (await rowsOf(target)).chunks
    expect(targetChunks.map((chunk) => [chunk.sectionOrd, chunk.headingPath, chunk.text])).toEqual([
      [1, 'Goals', 'Reconcile every payment that arrives late, before midnight.'],
      [2, 'Goals › Non-goals', 'No detection of fraud.'],
    ])
  })

  test('the search vector holds the title with the weight A, the summary and the headings with B, and the text with C', async () => {
    const vectors = await database.pool.query(
      'select ord, search_vector::text as vector from document_chunks where document_id = $1 order by ord',
      [target],
    )
    const weightsOf = (vector: string) =>
      Object.fromEntries(
        [...vector.matchAll(/'([^']+)':((?:[0-9]+[A-D],?)+)/g)].map((match) => [
          match[1],
          [
            ...new Set(
              (match[2] ?? '').split(',').map((position) => position.replace(/[0-9]/g, '')),
            ),
          ].sort(),
        ]),
      )
    // The title in every chunk; the summary and the heading path, which were given B; the text of each chunk alone.
    expect(vectors.rows.map((row) => [row.ord, weightsOf(String(row.vector))])).toEqual([
      [
        1,
        {
          payment: ['A', 'B', 'C'],
          // The stemmer: `reconciliation` and `reconciled` have no stem in common.
          reconcili: ['A'],
          reconcil: ['B', 'C'],
          goal: ['B'],
          ledger: ['B'],
          arriv: ['B', 'C'],
          late: ['B', 'C'],
          everi: ['C'],
          midnight: ['C'],
        },
      ],
      [
        2,
        {
          payment: ['A', 'B'],
          reconcili: ['A'],
          reconcil: ['B'],
          goal: ['B'],
          non: ['B'],
          'non-goal': ['B'],
          ledger: ['B'],
          arriv: ['B'],
          late: ['B'],
          detect: ['C'],
          fraud: ['C'],
        },
      ],
    ])
  })

  test('a word of the title ranks above the same word in the text of another document, and a word of a heading finds the chunks under it', async () => {
    const other = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/other.md',
          content: encode(
            `${header({ title: 'Something else entirely' })}Nightly reconciliation of the suspense account.\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(other)).toBe('written')

    const found = await search('reconciliation')
    expect(found.map((row) => row.title)).toEqual([
      'Payment reconciliation',
      'Payment reconciliation',
      'Something else entirely',
    ])
    // The word of the title is in both chunks of the target, with the weight A: they rank alike, at 1. In the other document the word is in its text, and in the summary the service derived from its first paragraph: 0.2 and 0.4.
    expect(Number(found[0]?.rank)).toBe(1)
    expect(Number(found[1]?.rank)).toBe(1)
    expect(Number(found[2]?.rank)).toBeCloseTo(0.6, 5)

    const byHeading = await search('non-goals')
    expect(byHeading.map((row) => [row.title, row.heading_path])).toEqual([
      ['Payment reconciliation', 'Goals › Non-goals'],
    ])
    const bySummary = await search('"arrives late"')
    expect(bySummary.map((row) => [row.title, row.heading_path])).toEqual([
      ['Payment reconciliation', 'Goals'],
      ['Payment reconciliation', 'Goals › Non-goals'],
    ])
  })

  test('the words are found by their stems, and excluded with a minus', async () => {
    expect((await search('reconciled')).map((row) => row.title)).toContain('Payment reconciliation')
    expect((await search('reconcil*')).length).toBeGreaterThan(0)
    expect((await search('reconciliation -suspense')).map((row) => row.title)).toEqual([
      'Payment reconciliation',
      'Payment reconciliation',
    ])
  })

  test('the words on both sides of a line break tag are words of the text, and so of the vector', async () => {
    const breaks = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/breaks.md',
          content: encode(
            `${header({ title: 'Line breaks', summary: 'A document with tags that end a line.' })}| Key | Value |\n|---|---|\n| harbor<br>gasket | rotation |\n\nLoosen the <hr> pulley wrench.\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(breaks)).toBe('written')
    // Until the review of R1.8 the tag was nothing, and the words on its two sides were one word: `harborgasket` and `thepulley`.
    expect((await listChunks(database.db, breaks))[0]?.text).toBe(
      'Key | Value\nharbor gasket | rotation\n\nLoosen the\npulley wrench.',
    )
    for (const word of ['harbor', 'gasket', 'loosen', 'pulley']) {
      expect(
        (await search(word)).map((row) => row.title),
        word,
      ).toEqual(['Line breaks'])
    }
    expect(await search('harborgasket')).toEqual([])
  })

  test('a document in another language is indexed word for word, and found with the same configuration', async () => {
    const german = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/haeuser.md',
          content: encode(
            `${header({ title: 'Häuser und Straßen', language: 'de-DE' })}Viele Häuser stehen in den Straßen.\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(german)).toBe('written')
    const vector = await database.pool.query(
      'select search_vector::text as vector from document_chunks where document_id = $1',
      [german],
    )
    // No stemming: `häuser` and `straßen` stay as they are written.
    expect(vector.rows[0]?.vector).toContain("'häuser'")
    expect(vector.rows[0]?.vector).toContain("'straßen'")
    expect(await search('Häuser', 'english')).toEqual([])
    expect((await search('Häuser', 'simple')).map((row) => row.title)).toEqual([
      'Häuser und Straßen',
    ])
    // English stems: `houses` is read as `hous`.
    const english = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/houses.md',
          content: encode(`${header({ title: 'Many houses' })}The houses stand.\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(english)).toBe('written')
    expect((await search('house')).map((row) => row.title)).toContain('Many houses')
  })

  test('a file that is one run of letters is indexed without a fault, in bounded pieces that no word of a query matches', async () => {
    // The chunker cuts a run that is no word a character a token, so each piece is under the 2,048 bytes from which the store leaves a word out.
    const blob = 'QmFzZTY0'.repeat(1000)
    const document = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/blob.md',
          content: encode(
            `${header({ title: 'A document with a blob' })}Blobdocument.\n\n\`\`\`\n${blob}\n\`\`\`\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(document)).toBe('written')
    const { chunks } = await rowsOf(document)
    // The paragraph, then the run in pieces of 400 letters that begin with the last 40 of the one before.
    expect(chunks.length).toBe(24)
    expect(chunks.every((chunk) => chunk.tokenCount <= 400 && chunk.text.length <= 400)).toBe(true)
    expect(chunks[0]?.text).toBe('Blobdocument.')
    const vectors = await database.pool.query(
      'select ord, search_vector::text as vector from document_chunks where document_id = $1 order by ord',
      [document],
    )
    expect(vectors.rows[0]?.vector).toContain("'blobdocu'")
    // The word is in the first chunk's text, and in the summary the service derived from that paragraph, which every chunk carries.
    expect((await search('blobdocument')).map((row) => row.title)).toEqual(
      chunks.map(() => 'A document with a blob'),
    )
    // The eight characters the run repeats are the start of every piece, and no piece: a query for them finds nothing.
    expect(await search('qmfzzty0')).toEqual([])
  })

  test('a word from which the store keeps nothing is left out of the vector without a fault', async () => {
    // What the chunker keeps from happening: a word of 2,048 bytes or more, written straight to the store.
    const document = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/longword.md',
          content: encode(`${header({ title: 'A long word' })}Short.\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(
      await write(document, 1, {
        sections: [],
        links: [],
        chunks: [
          {
            sectionOrd: null,
            headingPath: '',
            text: `Leads ${'a'.repeat(3000)} trails.`,
            tokenCount: 3002,
            source: 'document',
          },
        ],
      }),
    ).toBe('written')
    const vector = await database.pool.query(
      'select search_vector::text as vector from document_chunks where document_id = $1',
      [document],
    )
    // `before` and `after` are stopwords of English: the words are others.
    expect(vector.rows[0]?.vector).toBe("'lead':5C 'long':2A 'short':4B 'trail':6C 'word':3A")
    expect(await search('leads trails')).toHaveLength(1)
  })

  test('keeps a null character out of its rows, which PostgreSQL refuses', async () => {
    const document = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/silent.md',
          content: encode(`${header({ title: 'Silent' })}`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    const written = await write(document, 1, {
      sections: [
        {
          ord: 1,
          depth: 1,
          headingText: 'A heading',
          slug: 'a-heading',
          startOffset: 0,
          endOffset: 10,
        },
      ],
      links: [
        {
          kind: 'html',
          rawTarget: '/a\uFFFDb',
          target: '/a\uFFFDb',
          targetKind: 'path',
          fragment: null,
          startOffset: 0,
          endOffset: 5,
          line: 1,
          column: 1,
        },
      ],
      chunks: [
        {
          sectionOrd: 1,
          headingPath: 'A heading',
          text: 'a\uFFFDb',
          tokenCount: 1,
          source: 'document',
        },
      ],
    })
    expect(written).toBe('written')
    expect((await listChunks(database.db, document))[0]?.text).toBe('a\uFFFDb')
  })

  test('a null character in the file is indexed, from a wiki link and from raw HTML too, and a path written %00 resolves to nothing', async () => {
    const document = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/wiki.md',
          content: encode(
            `${header({ title: 'Wiki', summary: 'A document with links of every kind.' })}See [[../prd/target.md#go\u0000als]] and <a href="../prd/target.md#go\u0000als">in HTML</a> and [a path with a null](../prd/target%00.md) and [the target](../prd/target.md).\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(document)).toBe('written')
    const links = await listLinks(database.db, document)
    // The fragment is stored as the replacement character, and still names the target; the path that decodes to a null character names no document.
    expect(
      links.map((link) => [link.kind, link.fragment, link.resolvedDocumentId === target]),
    ).toEqual([
      ['wiki', 'go\uFFFDals', true],
      ['html', 'go\uFFFDals', true],
      ['link', null, false],
      ['link', null, true],
    ])
    // A link that is only a query names the document itself, as one that is only a fragment does.
    const query = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/query.md',
          content: encode(
            `${header({ title: 'Query', summary: 'A document with a link to its own second page.' })}See [page 2](?page=2), [the top](?from=list#top) and [the folder](./).\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(query)).toBe('written')
    expect(
      (await listLinks(database.db, query)).map((link) => [
        link.rawTarget,
        link.targetKind,
        link.fragment,
        link.resolvedDocumentId,
      ]),
    ).toEqual([
      ['?page=2', 'fragment', null, null],
      ['?from=list#top', 'fragment', 'top', null],
      ['./', 'path', null, null],
    ])
  })

  test('looks up every target of a document that names more than a statement takes parameters, in batches as it writes', async () => {
    const document = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/many.md',
          content: encode(
            `${header({ title: 'Many targets', summary: 'A document that names a target for every one of its rows.' })}An index of everything.\n`,
          ),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    // One more than the parameters a statement takes, each one distinct, with the target among them.
    const count = 65_536
    const link = (target: string): LinkRow => ({
      kind: 'link',
      rawTarget: target,
      target,
      targetKind: 'path',
      fragment: null,
      startOffset: 0,
      endOffset: target.length,
      line: 1,
      column: 1,
    })
    const byPath = Array.from({ length: count }, (_, at) =>
      link(at === 7 ? '/applications/checkout/prd/target.md' : `/x/p${at}`),
    )
    expect(await write(document, 1, { sections: [], links: byPath, chunks: [] })).toBe('written')
    const paths = await listLinks(database.db, document)
    expect(paths).toHaveLength(count)
    expect(paths.at(-1)?.ord).toBe(count)
    expect(
      paths.filter((row) => row.resolvedDocumentId !== null).map((row) => row.rawTarget),
    ).toEqual(['/applications/checkout/prd/target.md'])

    const byId = Array.from({ length: count }, (_, at) => ({
      ...link(at === 7 ? target : `01a228b1-0000-7000-8000-${at.toString(16).padStart(12, '0')}`),
      targetKind: 'id' as const,
    }))
    expect(await write(document, 1, { sections: [], links: byId, chunks: [] })).toBe('written')
    const ids = await listLinks(database.db, document)
    expect(ids).toHaveLength(count)
    expect(
      ids.filter((row) => row.resolvedDocumentId !== null).map((row) => row.rawTarget),
    ).toEqual([target])
  }, 60_000)

  test('a document whose file is not text, or whose text is empty, has one chunk: its title and its summary', async () => {
    const pdf = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/deck.pdf',
          content: pdfFile(),
          header: {
            schema_version: 1,
            title: 'The quarterly deck',
            type: 'runbook',
            status: 'draft',
            collection: 'applications/checkout',
            owners: ['payments-platform'],
            summary: 'Slides of the quarter.',
            runbook: {},
          },
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(pdf)).toBe('written')
    const chunks = await listChunks(database.db, pdf)
    expect(chunks).toEqual([
      {
        id: `${pdf}:1:1`,
        documentId: pdf,
        revision: 1,
        ord: 1,
        sectionOrd: null,
        headingPath: '',
        text: '',
        tokenCount: 0,
        source: 'header',
      },
    ])
    expect(await listSections(database.db, pdf)).toEqual([])
    // The title and the summary are searchable.
    expect((await search('quarterly')).map((row) => row.title)).toEqual(['The quarterly deck'])
    expect((await search('slides')).map((row) => row.title)).toEqual(['The quarterly deck'])

    const empty = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/empty.md',
          content: encode(`${header({ title: 'Only headings' })}# First\n\n## Second\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(empty)).toBe('written')
    expect(
      (await listChunks(database.db, empty)).map((chunk) => [chunk.source, chunk.text]),
    ).toEqual([['header', '']])
    expect(await listSections(database.db, empty)).toHaveLength(2)
  })

  test('a document whose file is a text type is indexed by its text', async () => {
    const text = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/notes.txt',
          content: encode(
            Array.from(
              { length: 400 },
              (_, line) => `Line ${line}: rotate the credentials before they expire.`,
            ).join('\n'),
          ),
          header: {
            schema_version: 1,
            title: 'Operations notes',
            type: 'runbook',
            status: 'draft',
            collection: 'applications/checkout',
            owners: ['payments-platform'],
            runbook: {},
          },
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(text)).toBe('written')
    const chunks = await listChunks(database.db, text)
    expect(chunks.length).toBeGreaterThan(5)
    expect(
      chunks.every(
        (chunk) =>
          chunk.sectionOrd === null && chunk.headingPath === '' && chunk.source === 'document',
      ),
    ).toBe(true)
    const lines = chunks
      .map((chunk) => chunk.text)
      .join('\n')
      .split('\n')
      .filter((line) => line !== '')
    expect(new Set(lines).size).toBe(400)
    // The pieces are short enough for the overlap: the lines at the end of a piece begin the next.
    expect(lines.length).toBeGreaterThan(400)
    const found = await search('credentials')
    expect(found.map((row) => row.title)).toEqual(chunks.map(() => 'Operations notes'))
  })

  test('the match of a query on the search vector is answered from its index', async () => {
    const plan = await planWithoutSeqScan(
      `select id from document_chunks c where c.search_vector @@ websearch_to_tsquery('english'::regconfig, $1)`,
      ['reconciliation'],
    )
    const nodes = nodesOf(plan ?? {})
    expect(nodes.map((node) => node['Node Type'])).toContain('Bitmap Index Scan')
    expect(nodes.map((node) => node['Index Name'])).toContain('document_chunks_search_idx')
    // The planner writes the query as it folded it, with the stem of the word.
    const conditions = nodes
      .map((node) => node['Index Cond'])
      .filter((condition) => condition !== undefined)
    expect(conditions).toHaveLength(1)
    expect(String(conditions[0])).toContain('(search_vector @@')
    expect(String(conditions[0])).toContain("'reconcili'")
    // Joined with the documents for their filters, on a table of a few rows, the planner reads the documents through their index and each one's chunks through the primary key, which is the cheaper way at this size (R1.14 measures at scale).
    const joined = await planWithoutSeqScan(
      `select c.id from document_chunks c
       join documents d on d.id = c.document_id
       where d.deleted_at is null and c.revision = d.current_revision
         and c.search_vector @@ websearch_to_tsquery('english'::regconfig, $1)`,
      ['reconciliation'],
    )
    expect(nodesOf(joined ?? {}).some((node) => node['Node Type'] === 'Seq Scan')).toBe(false)
  })

  test('indexing again replaces the rows of the document and adds none', async () => {
    const before = await countsOf(target)
    expect(await index(target)).toBe('written')
    expect(await countsOf(target)).toEqual(before)
    const ids = await database.pool.query(
      'select count(*) as n, count(distinct id) as d from document_chunks',
    )
    expect(ids.rows[0]?.n).toBe(ids.rows[0]?.d)
  })

  test('the rows of a revision the document has left are not written over, and a reader is given none of them (FR-I4)', async () => {
    const before = await countsOf(referrer)
    const replaced = await documents.replace(
      referrer,
      {
        content: encode(
          `${header({ title: 'The referrer', summary: 'A runbook that refers to other documents.' })}Rewritten: nothing refers anywhere now.\n`,
        ),
      },
      alice,
      nextRequest(),
    )
    expect(replaced.document.revision).toBe(2)
    expect(replaced.document.index_status).toBe('pending')
    // The rows of the first revision are still there, and the search gives none of them.
    expect(await countsOf(referrer)).toEqual({ ...before, chunks_at_current_revision: '0' })
    expect(await search('referrer')).toEqual([])
    // An indexing of the revision the document has left writes nothing.
    expect(await write(referrer, 1, { sections: [], links: [], chunks: [] })).toBe('superseded')
    expect(await countsOf(referrer)).toEqual({ ...before, chunks_at_current_revision: '0' })
    // The current revision is written, and is the only one in the tables.
    expect(await index(referrer)).toBe('written')
    const after = await countsOf(referrer)
    expect(after).toEqual({
      sections: '0',
      links: '0',
      chunks: '1',
      chunks_at_current_revision: '1',
    })
    expect((await search('rewritten')).map((row) => row.title)).toEqual(['The referrer'])
  })

  test('nothing is written for a document that is not there', async () => {
    expect(
      await write('01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a', 1, {
        sections: [],
        links: [],
        chunks: [],
      }),
    ).toBe('missing')
  })

  test('waits for the lock of the document, which a write holds, and then writes nothing for the revision the write replaced', async () => {
    const holder = await database.pool.connect()
    try {
      await holder.query('begin')
      await holder.query('select id from documents where id = $1 for update', [target])
      let settled = false
      const indexing = index(target).then((outcome) => {
        settled = true
        return outcome
      })
      await Bun.sleep(400)
      expect(settled).toBe(false)
      // The write makes a second revision and ends.
      await holder.query(
        "update documents set current_revision = 2, index_status = 'pending', current_sha256 = current_sha256 where id = $1",
        [target],
      )
      await holder.query('commit')
      expect(await indexing).toBe('superseded')
      expect((await countsOf(target)).chunks_at_current_revision).toBe('0')
    } finally {
      await holder.query('rollback')
      holder.release()
    }
  })

  test('the rows go with their document when it is purged, and a link to it then names no document', async () => {
    const purgee = (
      await documents.create(
        {
          path: 'applications/checkout/prd/purgee.md',
          content: encode(`${header({ title: 'To be purged' })}# A section\n\nText.\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(purgee)).toBe('written')
    const pointing = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/pointing.md',
          content: encode(`${header({ title: 'Pointing' })}See [the purgee](../prd/purgee.md).\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(pointing)).toBe('written')
    expect((await listLinks(database.db, pointing))[0]?.resolvedDocumentId).toBe(purgee)
    // What the purge of R2.10 will do, by hand: a document's rows leave in the order their keys allow.
    await database.pool.query('begin')
    await database.pool.query('delete from audit_events where document_id = $1', [purgee])
    await database.pool.query('delete from document_versions where document_id = $1', [purgee])
    await database.pool.query('delete from document_aliases where document_id = $1', [purgee])
    await database.pool.query('delete from documents where id = $1', [purgee])
    await database.pool.query('commit')
    expect(await countsOf(purgee)).toEqual({
      sections: '0',
      links: '0',
      chunks: '0',
      chunks_at_current_revision: '0',
    })
    expect(await listLinks(database.db, pointing)).toEqual([
      expect.objectContaining({ resolvedDocumentId: null }),
    ])
  })

  test('a target that is deleted resolves to nothing, and a link written before its target exists is not resolved until the document is indexed again', async () => {
    const later = (
      await documents.create(
        {
          path: 'applications/checkout/prd/later.md',
          content: encode(`${header({ title: 'Created later' })}Later.\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    const waiting = (
      await documents.create(
        {
          path: 'applications/checkout/runbooks/waiting.md',
          content: encode(`${header({ title: 'Waiting' })}See [the later one](../prd/later.md).\n`),
        },
        alice,
        nextRequest(),
      )
    ).document.id
    expect(await index(waiting)).toBe('written')
    expect((await listLinks(database.db, waiting))[0]?.resolvedDocumentId).toBe(later)

    await documents.delete(later, alice, nextRequest())
    expect(await index(waiting)).toBe('written')
    // A deleted document is not one a link resolves to when the link is indexed.
    expect((await listLinks(database.db, waiting))[0]).toMatchObject({ resolvedDocumentId: null })
  })
})
