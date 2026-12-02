import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { pino } from 'pino'
import type { Principal } from '../../src/domain/auth/principal'
import { addressOf, type CollectionView } from '../../src/domain/collections'
import { Problem } from '../../src/domain/problems'
import { type HeaderContext, processMarkdownHeader } from '../../src/markdown/header'
import type { CollectionKind } from '../../src/markdown/header/schema'
import { type AuthService, createAuthService } from '../../src/services/auth/service'
import {
  type CollectionService,
  createCollectionService,
} from '../../src/services/collection/service'
import { createDatabase, type Database } from '../../src/storage/db'
import { runMigrations } from '../../src/storage/db/migrate'
import { encode, MINIMAL_DOCUMENT, NEW_ID, NOW } from '../helpers/header'

const alice: Principal = { kind: 'human', name: 'alice' }

describe('the service of collections against PostgreSQL', () => {
  let container: StartedPostgreSqlContainer
  let database: Database
  let collections: CollectionService
  const logger = pino({ level: 'silent' })
  // A service principal is built from a real client: an audit event may only name a client that exists.
  let catalog: Principal
  let request = 0
  const nextRequest = () => `req_${++request}`

  const stored = (id: string) =>
    database.pool
      .query(
        'select kind, slug, name, description, owners, archived_at, default_classification, labels, created_at, updated_at from collections where id = $1',
        [id],
      )
      .then((result) => result.rows[0])
  /** The audit events about collections, oldest first. */
  const audit = () =>
    database.pool
      .query(
        "select actor, client_id, action, request_id, detail from audit_events where action like 'collection.%' order by ts, id",
      )
      .then((result) => result.rows)

  beforeAll(async () => {
    container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start()
    database = createDatabase(container.getConnectionUri(), logger)
    await runMigrations(database.pool)
    collections = createCollectionService({ database })
    const auth: AuthService = createAuthService({ database, logger })
    const created = await auth.createClient(
      { name: 'catalog', scopes: ['collections:admin'] },
      alice,
      'req_0',
    )
    catalog = {
      kind: 'service',
      clientId: created.client.id,
      name: 'catalog',
      scopes: ['collections:admin'],
    }
  }, 120_000)

  afterAll(async () => {
    await database.close()
    await container.stop()
  }, 60_000)

  /** Where a piece of text stands in a file: its line and its first column, both counted from 1. */
  function place(text: string, needle: string): { line: number; column: number } {
    const offset = text.indexOf(needle)
    if (offset === -1) throw new Error(`"${needle}" is not in the text`)
    const before = text.slice(0, offset)
    return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') }
  }

  /** The header module, asked about collections through the real index. */
  function headerOf(text: string, context: Partial<HeaderContext> = {}) {
    return processMarkdownHeader(encode(text), {
      actor: 'david',
      path: 'applications/checkout/prd/checkout-v2.md',
      now: NOW,
      newId: () => NEW_ID,
      references: {
        collection: (address) => collections.stateOf(address),
        document: async () => true,
      },
      ...context,
    })
  }

  let checkout: CollectionView
  let ledger: CollectionView
  let kafka: CollectionView
  /** The identifiers of requests that wrote nothing. */
  const wroteNothing: string[] = []

  test('knows no collection before one is created, and reads a text that is not an address as missing', async () => {
    expect(await collections.stateOf('applications/checkout')).toBe('missing')
    expect(await collections.list()).toEqual([])
    for (const notAnAddress of [
      'applications',
      '/applications/checkout',
      'Applications/checkout',
      'application/checkout',
      'applications/Checkout',
      'applications/checkout/x',
      '',
    ]) {
      expect(await collections.stateOf(notAnAddress), notAnAddress).toBe('missing')
    }
  })

  test('creates a collection, which the index then knows, and the store holds as the API said', async () => {
    checkout = await collections.create(
      {
        kind: 'application',
        slug: 'checkout',
        name: 'Checkout',
        description: 'The checkout service',
        owners: ['payments-platform', 'david'],
        default_classification: 'confidential',
        labels: { team: 'payments', 'app.kubernetes.io/name': 'checkout' },
      },
      alice,
      nextRequest(),
    )
    expect(checkout).toEqual({
      id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/),
      kind: 'application',
      slug: 'checkout',
      address: 'applications/checkout',
      name: 'Checkout',
      description: 'The checkout service',
      owners: ['payments-platform', 'david'],
      default_classification: 'confidential',
      labels: { team: 'payments', 'app.kubernetes.io/name': 'checkout' },
      status: 'active',
      created_at: expect.any(String),
      updated_at: checkout.created_at,
      archived_at: null,
    })
    expect(await collections.stateOf('applications/checkout')).toBe('active')
    expect(await collections.get('application', 'checkout')).toEqual(checkout)

    const row = await stored(checkout.id)
    expect(row).toMatchObject({
      kind: 'application',
      slug: 'checkout',
      name: 'Checkout',
      description: 'The checkout service',
      owners: ['payments-platform', 'david'],
      default_classification: 'confidential',
      labels: { team: 'payments', 'app.kubernetes.io/name': 'checkout' },
      archived_at: null,
    })
    // A collection is active or archived by its `archived_at` alone: there is no column of status to disagree with it.
    expect(Object.keys(row).sort()).toEqual([
      'archived_at',
      'created_at',
      'default_classification',
      'description',
      'kind',
      'labels',
      'name',
      'owners',
      'slug',
      'updated_at',
    ])
  })

  test('stores what was left out as nothing', async () => {
    ledger = await collections.create(
      { kind: 'application', slug: 'ledger', name: 'Ledger', owners: ['finance'] },
      alice,
      nextRequest(),
    )
    expect(ledger).toMatchObject({
      description: null,
      default_classification: null,
      labels: {},
      address: addressOf('application', 'ledger'),
    })
    expect((await stored(ledger.id)).labels).toEqual({})
  })

  test('refuses a collection of a kind and slug that exist with a 409, and writes nothing', async () => {
    let thrown: unknown
    const before = (await audit()).length
    try {
      await collections.create(
        { kind: 'application', slug: 'checkout', name: 'Another checkout', owners: ['david'] },
        alice,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Problem)
    expect(thrown).toMatchObject({ status: 409 })
    expect((thrown as Problem).detail).toContain('applications/checkout')
    expect(await audit()).toHaveLength(before)
    expect((await collections.list()).map((collection) => collection.address)).toEqual([
      'applications/checkout',
      'applications/ledger',
    ])
  })

  test('lets the same slug be used in another kind, since a slug is unique per kind only', async () => {
    const initiative = await collections.create(
      { kind: 'initiative', slug: 'checkout', name: 'Checkout renewal', owners: ['david'] },
      alice,
      nextRequest(),
    )
    expect(initiative.address).toBe('initiatives/checkout')
    expect(await collections.stateOf('initiatives/checkout')).toBe('active')
    expect(await collections.stateOf('applications/checkout')).toBe('active')
    expect(await collections.archive('initiative', 'checkout', alice, nextRequest())).toBe(
      'archived',
    )
  })

  test('archives a collection, which keeps its row, its slug and its place in the list', async () => {
    kafka = await collections.create(
      { kind: 'infrastructure', slug: 'kafka', name: 'Kafka', owners: ['platform'] },
      alice,
      nextRequest(),
    )
    expect(await collections.archive('infrastructure', 'kafka', alice, nextRequest())).toBe(
      'archived',
    )
    expect(await collections.stateOf('infrastructure/kafka')).toBe('archived')

    const every = await collections.list()
    expect(
      every.map((collection) => [collection.kind, collection.slug, collection.status]),
    ).toEqual([
      ['application', 'checkout', 'active'],
      ['application', 'ledger', 'active'],
      ['infrastructure', 'kafka', 'archived'],
      ['initiative', 'checkout', 'archived'],
    ])
    // The time of the archive is the time of the last change, and it is the same in the store.
    const archived = every.find((collection) => collection.id === kafka.id)
    expect(archived?.archived_at).toBe(archived?.updated_at)
    expect((await stored(kafka.id)).archived_at?.toISOString()).toBe(archived?.archived_at)
    expect(
      (await collections.list({ kind: 'application' })).map((collection) => collection.slug),
    ).toEqual(['checkout', 'ledger'])
    expect(await collections.get('infrastructure', 'kafka')).toEqual(archived)
  })

  test('changes what a patch names, leaves the rest, and records what changed', async () => {
    const updated = await collections.update(
      'application',
      'ledger',
      { description: 'The ledger service', owners: ['finance', 'payments-platform'] },
      alice,
      nextRequest(),
    )
    expect(updated).toMatchObject({
      name: 'Ledger',
      description: 'The ledger service',
      owners: ['finance', 'payments-platform'],
      default_classification: null,
      labels: {},
      status: 'active',
    })
    expect((await audit()).at(-1)).toEqual({
      action: 'collection.updated',
      actor: 'alice',
      client_id: null,
      request_id: `req_${request}`,
      detail: {
        collection: {
          id: ledger.id,
          kind: 'application',
          slug: 'ledger',
          address: 'applications/ledger',
        },
        changes: {
          description: { from: null, to: 'The ledger service' },
          owners: { from: ['finance'], to: ['finance', 'payments-platform'] },
        },
      },
    })
  })

  test('a patch that changes nothing writes nothing: no row, no event', async () => {
    const before = await stored(ledger.id)
    const events = (await audit()).length
    const requestId = nextRequest()
    wroteNothing.push(requestId)
    const same = await collections.update(
      'application',
      'ledger',
      // The values the collection has.
      {
        name: 'Ledger',
        description: 'The ledger service',
        owners: ['finance', 'payments-platform'],
        labels: {},
      },
      alice,
      requestId,
    )
    expect(same).toEqual(await collections.get('application', 'ledger'))
    expect(same?.updated_at).toBe(before.updated_at.toISOString())
    expect(await stored(ledger.id)).toEqual(before)
    expect(await audit()).toHaveLength(events)
  })

  test('a field set to null is cleared, and one left out stays', async () => {
    const cleared = await collections.update(
      'application',
      'checkout',
      { description: null, default_classification: null, labels: null },
      alice,
      nextRequest(),
    )
    expect(cleared).toMatchObject({
      name: 'Checkout',
      owners: ['payments-platform', 'david'],
      description: null,
      default_classification: null,
      labels: {},
    })
    const labelled = await collections.update(
      'application',
      'checkout',
      { labels: { team: 'payments' }, default_classification: 'restricted' },
      alice,
      nextRequest(),
    )
    expect(labelled).toMatchObject({
      labels: { team: 'payments' },
      default_classification: 'restricted',
      description: null,
    })
    expect((await audit()).at(-1)?.detail.changes).toEqual({
      default_classification: { from: null, to: 'restricted' },
      labels: { from: {}, to: { team: 'payments' } },
    })
  })

  test('answers undefined, or missing, for a collection that does not exist, on every operation', async () => {
    expect(
      await collections.update('application', 'ghost', { name: 'Ghost' }, alice, nextRequest()),
    ).toBeUndefined()
    expect(await collections.get('application', 'ghost')).toBeUndefined()
    expect(await collections.archive('application', 'ghost', alice, nextRequest())).toBe('missing')
  })

  test('lets the fields of an archived collection be changed, and leaves it archived', async () => {
    // initiatives/checkout was archived above. Archiving says that a collection takes no new document; its fields can still be set right.
    const changed = await collections.update(
      'initiative',
      'checkout',
      { description: 'The renewal of checkout, closed in 2026' },
      alice,
      nextRequest(),
    )
    expect(changed).toMatchObject({
      status: 'archived',
      description: 'The renewal of checkout, closed in 2026',
      archived_at: expect.any(String),
    })
    expect(await collections.stateOf('initiatives/checkout')).toBe('archived')
  })

  test('archiving a collection that was archived already changes nothing and writes no event', async () => {
    expect(await collections.archive('application', 'ledger', alice, nextRequest())).toBe(
      'archived',
    )
    const archived = await stored(ledger.id)
    const events = (await audit()).length
    const again = nextRequest()
    wroteNothing.push(again)
    expect(await collections.archive('application', 'ledger', alice, again)).toBe(
      'already-archived',
    )
    expect(await stored(ledger.id)).toEqual(archived)
    expect(await audit()).toHaveLength(events)
    expect((await audit()).at(-1)).toMatchObject({
      action: 'collection.archived',
      actor: 'alice',
      client_id: null,
      request_id: `req_${request - 1}`,
      detail: { collection: { address: 'applications/ledger' } },
    })
  })

  test('never gives the slug of an archived collection to another, and says so', async () => {
    let thrown: unknown
    try {
      await collections.create(
        { kind: 'infrastructure', slug: 'kafka', name: 'Kafka again', owners: ['platform'] },
        alice,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Problem)
    expect(thrown).toMatchObject({ status: 409 })
    expect((thrown as Problem).detail).toBe(
      'The collection infrastructure/kafka is archived, and the slug of a collection is never reused. Choose another slug',
    )
    expect((thrown as Problem).detail).toContain('never reused')
    expect(
      (await collections.list({ kind: 'infrastructure' })).map((collection) => collection.name),
    ).toEqual(['Kafka'])
  })

  test('passes on an error of the store that is not a conflict, and writes no event', async () => {
    // The route validates the body before the service sees it, so no client can send this. A column that is needed and missing is what a fault of the store looks like from the service.
    const events = (await audit()).length
    let thrown: unknown
    try {
      await collections.create(
        {
          kind: 'application',
          slug: 'faulty',
          name: undefined as unknown as string,
          owners: ['david'],
        },
        alice,
        nextRequest(),
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).not.toBeInstanceOf(Problem)
    expect(thrown).toBeInstanceOf(Error)
    expect(await audit()).toHaveLength(events)
    expect(await collections.get('application', 'faulty')).toBeUndefined()
  })

  test('lets one of several concurrent writers take a slug, and answers the others with a 409', async () => {
    const kinds: CollectionKind[] = ['application', 'initiative', 'infrastructure']
    const attempts = kinds.flatMap((kind) =>
      Array.from({ length: 4 }, async (_, index) => {
        try {
          await collections.create(
            { kind, slug: 'race', name: `Race ${index}`, owners: ['david'] },
            alice,
            nextRequest(),
          )
          return 'created'
        } catch (error) {
          return error instanceof Problem && error.status === 409 ? 'conflict' : 'other'
        }
      }),
    )
    const outcomes = await Promise.all(attempts)
    expect(outcomes.filter((outcome) => outcome === 'created')).toHaveLength(3)
    expect(outcomes.filter((outcome) => outcome === 'conflict')).toHaveLength(9)
    expect(outcomes).not.toContain('other')
    for (const kind of kinds) {
      expect(
        (await collections.list({ kind })).filter((collection) => collection.slug === 'race'),
      ).toHaveLength(1)
    }
  })

  test('attributes a change made by a service client to that client', async () => {
    const created = await collections.create(
      { kind: 'application', slug: 'pricing', name: 'Pricing', owners: ['catalog'] },
      catalog,
      'req_catalog',
    )
    expect(created.address).toBe('applications/pricing')
    expect((await audit()).at(-1)).toMatchObject({
      action: 'collection.created',
      actor: 'catalog',
      client_id: catalog.kind === 'service' ? catalog.clientId : null,
      request_id: 'req_catalog',
    })
  })

  test('keeps a name and a description with a character outside the Basic Multilingual Plane as they were sent', async () => {
    // The API refused every such character until the review of R1.3, taking a whole pair for half of one.
    const name = 'Payments 💶'
    const description = 'Ledger, pricing and 𝕏'
    const view = await collections.create(
      { kind: 'initiative', slug: 'unicode', name, description, owners: ['david'] },
      alice,
      nextRequest(),
    )
    expect(view).toMatchObject({ name, description })
    expect(await collections.get('initiative', 'unicode')).toEqual(view)
    expect(await stored(view.id)).toMatchObject({ name, description })
  })

  test('reads a collection under a lock, so that what its event says was there is what was there right before the write', async () => {
    // Found in the review of R1.3. The patch read the row without a lock, so a write that landed between its reading and its writing left the event naming the value from before that write.
    const created = await collections.create(
      { kind: 'application', slug: 'locked', name: 'Before', owners: ['david'] },
      alice,
      nextRequest(),
    )
    // Another writer holds the row while it changes the name, as a patch of its own does from its reading to its commit.
    const other = await database.pool.connect()
    try {
      await other.query('begin')
      await other.query('select id from collections where id = $1 for update', [created.id])
      let written = false
      const patching = collections
        .update('application', 'locked', { name: 'After' }, alice, nextRequest())
        .then((view) => {
          written = true
          return view
        })
      await Bun.sleep(300)
      // The patch has not written: it waits for the row.
      expect(written).toBe(false)
      await other.query("update collections set name = 'Interim' where id = $1", [created.id])
      await other.query('commit')
      expect((await patching)?.name).toBe('After')
    } finally {
      other.release()
    }
    expect((await audit()).at(-1)?.detail.changes).toEqual({
      name: { from: 'Interim', to: 'After' },
    })
  })

  test('lists slugs in one order under every collation of the database: by their bytes', async () => {
    // Found in the review of R1.3. The database of these tests sorts under en_US.utf8, where a hyphen counts for nothing at first, so awseu came before aws-eu-west-1: the other way round from the bytes.
    for (const slug of ['awseu', 'aws-eu-west-1', 'aws', 'a-b', 'ab', 'a1']) {
      await collections.create(
        { kind: 'infrastructure', slug, name: slug, owners: ['platform'] },
        alice,
        nextRequest(),
      )
    }
    const slugs = (await collections.list({ kind: 'infrastructure' })).map(
      (collection) => collection.slug,
    )
    // By their bytes: a hyphen comes before a digit and before a letter, and `aws` before `aws-eu-west-1` before `awseu`.
    expect(slugs).toEqual(['a-b', 'a1', 'ab', 'aws', 'aws-eu-west-1', 'awseu', 'kafka', 'race'])
  })

  test('has an audit event for every write, and none for a write that wrote nothing', async () => {
    const rows = await audit()
    const count = (action: string) => rows.filter((row) => row.action === action).length
    // Created: checkout, ledger, the initiative, kafka, three of the race, pricing, unicode, locked, and six of the list order.
    expect(count('collection.created')).toBe(16)
    // Archived: the initiative, kafka, ledger. The second archiving of ledger wrote nothing.
    expect(count('collection.archived')).toBe(3)
    // Updated: ledger once, checkout twice, and locked once, read under a lock. The patch that changed nothing wrote nothing.
    // ... and the description of the archived initiative.
    expect(count('collection.updated')).toBe(5)
    for (const requestId of wroteNothing) {
      expect(
        rows.some((row) => row.request_id === requestId),
        requestId,
      ).toBe(false)
    }
    const created = rows.find(
      (row) =>
        row.action === 'collection.created' &&
        row.detail.collection.address === 'applications/checkout',
    )
    expect(created?.detail).toEqual({
      collection: {
        id: checkout.id,
        kind: 'application',
        slug: 'checkout',
        address: 'applications/checkout',
      },
      name: 'Checkout',
      description: 'The checkout service',
      owners: ['payments-platform', 'david'],
      default_classification: 'confidential',
      labels: { team: 'payments', 'app.kubernetes.io/name': 'checkout' },
    })
  })

  describe('what a header may name, through the real index', () => {
    const PRD = [
      '---',
      'title: "Reconcile payments"',
      'type: prd',
      'collection: applications/checkout',
      'owners: [payments-platform]',
      'prd:',
      '  priority: P1',
      '  infrastructure: [infrastructure/kafka]',
      '---',
      '',
      'Reconcile the payments of the day.',
    ].join('\n')

    test('a header naming a collection that does not exist is refused, at the field that names it', async () => {
      // In its own collection field. The header and the path agree on the collection, so what refuses the file is the index.
      const inGhost = MINIMAL_DOCUMENT.replaceAll('applications/checkout', 'applications/ghost')
      const own = await headerOf(inGhost, { path: 'applications/ghost/prd/reconcile.md' })
      expect(own).toEqual({
        ok: false,
        issues: [
          {
            path: 'collection',
            message: 'names a collection that does not exist: applications/ghost',
            line: 5,
            column: 1,
          },
        ],
      })
      // ... and in a field of its block.
      const naming = PRD.replace('infrastructure/kafka', 'infrastructure/nomq')
      const block = await headerOf(naming)
      expect(block).toEqual({
        ok: false,
        issues: [
          {
            path: 'prd.infrastructure.0',
            message: 'names a collection that does not exist: infrastructure/nomq',
            ...place(naming, 'infrastructure/nomq'),
          },
        ],
      })
    })

    test('the same header is accepted once the collection exists', async () => {
      const naming = PRD.replace('infrastructure/kafka', 'infrastructure/nomq')
      expect((await headerOf(naming)).ok).toBe(false)
      await collections.create(
        { kind: 'infrastructure', slug: 'nomq', name: 'No message queue', owners: ['platform'] },
        alice,
        nextRequest(),
      )
      const accepted = await headerOf(naming)
      expect(accepted.ok).toBe(true)
      expect(accepted.ok ? accepted.warnings : ['refused']).toEqual([])
    })

    test('an archived collection rejects a new document, at the line of its collection', async () => {
      // infrastructure/kafka was archived above, and has no document.
      const inKafka = MINIMAL_DOCUMENT.replaceAll('applications/checkout', 'infrastructure/kafka')
      expect(
        await headerOf(inKafka, { path: 'infrastructure/kafka/runbooks/reconcile.md' }),
      ).toEqual({
        ok: false,
        issues: [
          {
            path: 'collection',
            message:
              'is archived, and an archived collection takes no new documents. Create the document in a collection that is active',
            line: 5,
            column: 1,
          },
        ],
      })
    })

    test('and does not reject a document that exists already, which the archive leaves where it is', async () => {
      const inLedger = MINIMAL_DOCUMENT.replaceAll('applications/checkout', 'applications/ledger')
      // applications/ledger was archived above.
      const existing = {
        id: NEW_ID,
        created: '2026-11-20',
        updated: '2026-11-29T10:15:30Z',
        revision: 3,
        status: 'draft' as const,
        aliases: [],
      }
      const updated = await headerOf(inLedger, {
        path: 'applications/ledger/runbooks/reconcile.md',
        stored: existing,
      })
      expect(updated.ok).toBe(true)
      expect(updated.ok ? updated.warnings : ['refused']).toEqual([])
    })

    test('a header in an active collection may name an archived collection in its block', async () => {
      const result = await headerOf(PRD)
      expect(result.ok).toBe(true)
      expect(result.ok ? result.warnings : ['refused']).toEqual([])
    })

    test('asks the index about each collection once', async () => {
      const asked: string[] = []
      const result = await processMarkdownHeader(encode(PRD), {
        actor: 'david',
        path: 'applications/checkout/prd/checkout-v2.md',
        now: NOW,
        newId: () => NEW_ID,
        references: {
          collection: async (address) => {
            asked.push(address)
            return collections.stateOf(address)
          },
          document: async () => true,
        },
      })
      expect(result.ok).toBe(true)
      expect(asked).toEqual(['applications/checkout', 'infrastructure/kafka'])
    })
  })

  test('the store itself refuses a null character in text, which is why the API refuses it first', async () => {
    let code: unknown
    try {
      await database.pool.query(
        "insert into collections (id, kind, slug, name, owners) values ($1, 'application', 'nul', $2, '{david}')",
        [NEW_ID, 'a\u0000b'],
      )
    } catch (error) {
      code = (error as { code?: unknown }).code
    }
    expect(code).toBe('22021')
  })
})
