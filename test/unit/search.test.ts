import { describe, expect, test } from 'bun:test'
import { cursorOf } from '../../src/domain/cursor'
import { MAX_CURSOR_LENGTH } from '../../src/domain/listing'
import {
  activeStatuses,
  DEFAULT_SEARCH_LIMIT,
  escapeHtml,
  fallbackSnippet,
  formatHeadline,
  MARK_AFTER_LT,
  MARK_FOR_CONTROL,
  MAX_FALLBACK_SNIPPET_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_LIMIT,
  MAX_SNIPPETS_PER_DOCUMENT,
  pickSnippets,
  type SnippetCandidate,
  searchBindingOf,
  searchCursorAfter,
  searchFilterIn,
  searchMayRepeat,
  searchPositionIn,
  searchQuery,
  unshield,
} from '../../src/domain/search'

const ID = '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a'
const TIME = '2026-11-29T19:24:05.000Z'
const SENTINELS = { start: 'BPHS123E', stop: 'BPHE123E' }

describe('search query schema', () => {
  test('accepts a minimal query and all supported filters', async () => {
    expect(searchQuery.safeParse({ q: 'outbox' }).success).toBe(true)
    const full = searchQuery.safeParse({
      q: '"payment reconciliation" or ledger -refund',
      mode: 'keyword',
      lifecycle: 'all',
      collection: ['applications/checkout', 'applications/ledger'],
      path: 'applications/checkout/prd',
      type: ['prd', 'adr'],
      status: ['draft', 'approved'],
      stage: 'in-progress',
      owner: ['payments-platform', 'core'],
      tag: ['checkout', 'async'],
      label: ['team=payments', 'tier=1'],
      classification: 'confidential',
      milestone: 'v2.1',
      updated_after: '2026-11-01',
      updated_before: '2026-12-01T00:00:00Z',
      limit: '25',
      cursor: searchCursorAfter(await searchBindingOf('keyword', 'outbox'), {
        score: 1.5,
        updatedAt: TIME,
        id: ID,
      }),
      count: 'true',
    })
    expect(full.success).toBe(true)
    if (full.success) expect(full.data.limit).toBe(25)
  })

  test('refuses missing, blank, overlong, or unstorable q', () => {
    expect(searchQuery.safeParse({}).success).toBe(false)
    expect(searchQuery.safeParse({ q: '' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: '   \t\n  ' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'a'.repeat(MAX_QUERY_LENGTH) }).success).toBe(true)
    expect(searchQuery.safeParse({ q: 'a'.repeat(MAX_QUERY_LENGTH + 1) }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'hello\u0000world' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'bad\ud800surrogate' }).success).toBe(false)
    // Whole emoji (surrogate pair) is accepted.
    expect(searchQuery.safeParse({ q: '🚀 launch' }).success).toBe(true)
  })

  test('refuses unsupported mode, invalid lifecycle, out-of-range limit, and unknown parameters', () => {
    const semantic = searchQuery.safeParse({ q: 'outbox', mode: 'semantic' })
    expect(semantic.success).toBe(false)
    const hybrid = searchQuery.safeParse({ q: 'outbox', mode: 'hybrid' })
    expect(hybrid.success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', lifecycle: 'archived' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', limit: '0' }).success).toBe(false)
    expect(
      searchQuery.safeParse({ q: 'outbox', limit: String(MAX_SEARCH_LIMIT + 1) }).success,
    ).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', limit: '1.5' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', include_deleted: 'true' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', only_deleted: 'true' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', sort: 'updated:desc' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', unknown: '1' }).success).toBe(false)
  })

  test('refuses updated_before that is not after updated_after and year 0000', () => {
    const same = searchQuery.safeParse({
      q: 'outbox',
      updated_after: '2026-11-10',
      updated_before: '2026-11-10',
    })
    expect(same.success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', updated_after: '0000-01-01' }).success).toBe(false)
    expect(searchQuery.safeParse({ q: 'outbox', updated_before: '0000-12-31' }).success).toBe(false)
  })

  test('lists exactly the repeatable filter parameters', () => {
    expect([...searchMayRepeat].sort()).toEqual([
      'classification',
      'collection',
      'label',
      'milestone',
      'owner',
      'stage',
      'status',
      'tag',
      'type',
    ])
    expect(DEFAULT_SEARCH_LIMIT).toBe(20)
  })
})

describe('searchFilterIn and lifecycle rules', () => {
  test('defaults to active statuses when neither lifecycle nor status is sent', () => {
    const filter = searchFilterIn(searchQuery.parse({ q: 'outbox' }))
    expect(filter.deleted).toBe('exclude')
    expect(filter.text).toBeUndefined()
    expect(filter.statuses).toEqual([...activeStatuses])
  })

  test('searches all statuses when lifecycle=all is sent without status', () => {
    const filter = searchFilterIn(searchQuery.parse({ q: 'outbox', lifecycle: 'all' }))
    expect(filter.statuses).toBeUndefined()
    expect(filter.deleted).toBe('exclude')
  })

  test('honours explicit status without requiring lifecycle=all', () => {
    const filter = searchFilterIn(searchQuery.parse({ q: 'outbox', status: 'deprecated' }))
    expect(filter.statuses).toEqual(['deprecated'])
  })

  test('intersects lifecycle=active with explicit status', () => {
    const overlap = searchFilterIn(
      searchQuery.parse({ q: 'outbox', lifecycle: 'active', status: ['approved', 'deprecated'] }),
    )
    expect(overlap.statuses).toEqual(['approved'])

    const disjoint = searchFilterIn(
      searchQuery.parse({ q: 'outbox', lifecycle: 'active', status: 'deprecated' }),
    )
    expect(disjoint.statuses).toEqual([])
  })

  test('keeps lifecycle=all with explicit status', () => {
    const filter = searchFilterIn(
      searchQuery.parse({ q: 'outbox', lifecycle: 'all', status: ['superseded', 'deprecated'] }),
    )
    expect(filter.statuses).toEqual(['superseded', 'deprecated'])
  })
})

describe('search cursor', () => {
  const binding = async (query: string) => await searchBindingOf('keyword', query)

  test('round-trips score, updatedAt and id for the matching query and mode', async () => {
    const cursor = searchCursorAfter(await binding('payment ledger'), {
      score: 1.600000023841858,
      updatedAt: TIME,
      id: ID.toUpperCase(),
    })
    expect(searchPositionIn(cursor, await binding('payment ledger'))).toEqual({
      score: 1.600000023841858,
      updatedAt: TIME,
      id: ID,
    })
  })

  test('accepts score 0 (for negation-only queries) and normalizes -0', async () => {
    const cursor = searchCursorAfter(await binding('-refund'), {
      score: -0,
      updatedAt: TIME,
      id: ID,
    })
    const decoded = searchPositionIn(cursor, await binding('-refund'))
    expect(decoded).toEqual({ score: 0, updatedAt: TIME, id: ID })
    expect(Object.is(decoded?.score, -0)).toBe(false)
  })

  test('binds a cursor to a digest of the query, so no cursor grows with the query or shows it', async () => {
    // A query of the most characters the route reads, made of characters JSON writes with six characters each: its cursor was 4,126 characters, over the 4,096 the route reads, and the page after it was refused (the review of R1.10).
    const query = `${'\u0001'.repeat(495)} fake`
    expect(query).toHaveLength(MAX_QUERY_LENGTH)
    const cursor = searchCursorAfter(await binding(query), { score: 1, updatedAt: TIME, id: ID })
    // 216 characters, whatever the query: the digest is 43.
    expect(cursor.length).toBe(216)
    expect(cursor.length).toBeLessThan(MAX_CURSOR_LENGTH / 10)
    // The cursor shows neither the query nor its digest's preimage.
    expect(cursor).not.toContain('fake')
    const read = searchPositionIn(cursor, await binding(query))
    expect(read).toEqual({ score: 1, updatedAt: TIME, id: ID })
    // The same digest whatever the case of a letter that is not a letter of the query: a digest is of the bytes, so two queries that differ by one character do not share a cursor.
    expect(searchPositionIn(cursor, await binding(`${query}x`))).toBeUndefined()
    // The digest is of the query as searched: the service trims it first.
    expect(searchPositionIn(cursor, await binding(`  ${query}  `))).toBeUndefined()
  })

  test('rejects cursors from another query, another mode, or with invalid fields', async () => {
    const outbox = await binding('outbox')
    const good = searchCursorAfter(outbox, { score: 1, updatedAt: TIME, id: ID })
    expect(searchPositionIn(good, await binding('ledger'))).toBeUndefined()
    expect(searchPositionIn('not-base64-json!!!', outbox)).toBeUndefined()
    // A cursor of the review before, which named the query as it was written: no cursor of the service says `q` as text any more.
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: 'outbox', score: 1, updated_at: TIME, id: ID }),
        outbox,
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'hybrid', q: outbox.q, score: 1, updated_at: TIME, id: ID }),
        outbox,
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: outbox.q, score: -0.1, updated_at: TIME, id: ID }),
        outbox,
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: outbox.q, score: '1', updated_at: TIME, id: ID }),
        outbox,
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({
          mode: 'keyword',
          q: outbox.q,
          score: 1,
          updated_at: '0000-01-01T00:00:00.000Z',
          id: ID,
        }),
        outbox,
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({
          mode: 'keyword',
          q: outbox.q,
          score: 1,
          updated_at: '2026-11-29T19:24:05+02:00',
          id: ID,
        }),
        outbox,
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: outbox.q, score: 1, updated_at: TIME, id: 'not-a-uuid' }),
        outbox,
      ),
    ).toBeUndefined()
  })
})

describe('headline formatting and snippet selection', () => {
  const candidate = (overrides: Partial<SnippetCandidate> = {}): SnippetCandidate => ({
    ord: 1,
    sectionOrd: 1,
    headingPath: 'Goals',
    text: 'Reconcile payments daily.',
    source: 'document',
    title: 'Checkout reconciliation',
    summary: 'Async daily ledger check.',
    textHl: '',
    headingHl: '',
    summaryHl: '',
    titleHl: '',
    ...overrides,
  })

  test('escapes HTML characters while turning only per-request sentinels into <mark>', () => {
    expect(escapeHtml('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d')
    const formatted = formatHeadline(
      `Use <mark>fake</mark> & <script>x</script> for ${SENTINELS.start}payment${SENTINELS.stop}\n\nnow.`,
      SENTINELS,
    )
    expect(formatted).toEqual({
      matched: true,
      text: 'Use &lt;mark&gt;fake&lt;/mark&gt; &amp; &lt;script&gt;x&lt;/script&gt; for <mark>payment</mark> now.',
    })
    expect(formatHeadline('plain text without hit', SENTINELS)).toEqual({
      matched: false,
      text: 'plain text without hit',
    })
  })

  test('takes the markers of the shield off a headline before its whitespace is collapsed', () => {
    // What the store gives back for `Promise<Document>` once shielded: each `<` of the file followed by a marker (the store writes `'<' || chr(1) || chr(3)`).
    const shielded = `Promise<${MARK_AFTER_LT}Document> and Bearer <${MARK_AFTER_LT}token>`
    expect(formatHeadline(shielded, SENTINELS)).toEqual({
      matched: false,
      text: 'Promise&lt;Document&gt; and Bearer &lt;token&gt;',
    })
    // Without the markers being taken off, they are left in the text: JavaScript does not read a control character as whitespace, so the collapse leaves them, and the answer would carry them to the client.
    expect(shielded.replaceAll(/\s+/g, ' ').trim()).toContain(MARK_AFTER_LT)
    expect(unshield(shielded)).toBe('Promise<Document> and Bearer <token>')
    // A control character the file itself holds is given back as it was, and takes no `<` of the file with it.
    const own = `a<${MARK_AFTER_LT}b c${MARK_FOR_CONTROL}d`
    expect(unshield(own)).toBe('a<b c\u0001d')
    // The store shields a control character of the file before it shields a `<`, so the two markers never run into each other, and each is undone as itself.
    expect(unshield(`x${MARK_FOR_CONTROL}<${MARK_AFTER_LT}y`)).toBe('x\u0001<y')
    expect(unshield(`a<${MARK_AFTER_LT}${MARK_FOR_CONTROL}b`)).toBe('a<\u0001b')
    // The sentinels are honoured around a shielded tag.
    expect(formatHeadline(`${SENTINELS.start}${shielded}${SENTINELS.stop}`, SENTINELS)).toEqual({
      matched: true,
      text: '<mark>Promise&lt;Document&gt; and Bearer &lt;token&gt;</mark>',
    })
  })

  test('bounds fallback snippets cleanly without splitting surrogate pairs', () => {
    expect(fallbackSnippet('  short   <text> & more  ')).toBe('short &lt;text&gt; &amp; more')
    const longText = `${'word '.repeat(60)}end`
    const cut = fallbackSnippet(longText)
    expect(cut.length).toBeLessThanOrEqual(MAX_FALLBACK_SNIPPET_LENGTH)
    expect(cut.endsWith('…')).toBe(true)

    // Place a 2-unit emoji right across the cutoff boundary.
    const prefix = 'a'.repeat(MAX_FALLBACK_SNIPPET_LENGTH - 2)
    const withEmoji = `${prefix}🚀tail`
    const emojiCut = fallbackSnippet(withEmoji)
    expect(emojiCut).toBe(`${prefix}…`)
  })

  test('picks snippets along the body -> heading -> summary -> title -> fallback cascade', () => {
    expect(pickSnippets([], SENTINELS)).toEqual([])

    // Body match wins over everything else.
    expect(
      pickSnippets(
        [
          candidate({
            textHl: `Reconcile ${SENTINELS.start}payments${SENTINELS.stop} daily.`,
            summaryHl: `Async ${SENTINELS.start}payments${SENTINELS.stop}.`,
          }),
        ],
        SENTINELS,
      ),
    ).toEqual([
      {
        heading_path: 'Goals',
        text: 'Reconcile <mark>payments</mark> daily.',
        source: 'document',
        section_ord: 1,
        chunk_ord: 1,
      },
    ])

    // Heading match when body did not match.
    expect(
      pickSnippets(
        [
          candidate({
            textHl: 'No match here.',
            headingPath: 'Goals › Non-goals',
            headingHl: `Goals › ${SENTINELS.start}Non-goals${SENTINELS.stop}`,
          }),
        ],
        SENTINELS,
      ),
    ).toEqual([
      {
        heading_path: 'Goals › Non-goals',
        text: 'Goals › <mark>Non-goals</mark>',
        source: 'document',
        section_ord: 1,
        chunk_ord: 1,
      },
    ])

    // Summary match when neither body nor heading matched.
    expect(
      pickSnippets(
        [
          candidate({
            textHl: 'No match here.',
            summaryHl: `Async daily ${SENTINELS.start}ledger${SENTINELS.stop} check.`,
          }),
        ],
        SENTINELS,
      ),
    ).toEqual([
      {
        heading_path: '',
        text: 'Async daily <mark>ledger</mark> check.',
        source: 'header',
        section_ord: null,
        chunk_ord: 1,
      },
    ])

    // Title match when only title matched; extra chunks without body/heading matches are dropped.
    expect(
      pickSnippets(
        [
          candidate({
            ord: 1,
            textHl: 'Unmatched body 1',
            titleHl: `Checkout ${SENTINELS.start}reconciliation${SENTINELS.stop}`,
          }),
          candidate({
            ord: 2,
            headingPath: 'Appendix',
            textHl: 'Unmatched body 2',
          }),
        ],
        SENTINELS,
      ),
    ).toEqual([
      {
        heading_path: '',
        text: 'Checkout <mark>reconciliation</mark>',
        source: 'header',
        section_ord: null,
        chunk_ord: 1,
      },
    ])

    // Fallbacks when nothing highlighted (negation-only query): body -> summary -> title.
    expect(pickSnippets([candidate({ text: 'Body fallback' })], SENTINELS)[0]?.text).toBe(
      'Body fallback',
    )
    expect(
      pickSnippets([candidate({ text: '', summary: 'Summary fallback' })], SENTINELS)[0],
    ).toEqual({
      heading_path: '',
      text: 'Summary fallback',
      source: 'header',
      section_ord: null,
      chunk_ord: 1,
    })
    expect(
      pickSnippets([candidate({ text: '', summary: null, title: 'Title fallback' })], SENTINELS)[0],
    ).toEqual({
      heading_path: '',
      text: 'Title fallback',
      source: 'header',
      section_ord: null,
      chunk_ord: 1,
    })
  })

  test('keeps up to three distinct body/heading snippets and deduplicates identical excerpts', () => {
    const snippets = pickSnippets(
      [
        candidate({
          ord: 1,
          sectionOrd: 1,
          headingPath: 'Problem',
          textHl: `Slow ${SENTINELS.start}ledger${SENTINELS.stop}.`,
        }),
        candidate({
          ord: 2,
          sectionOrd: 1,
          headingPath: 'Problem',
          textHl: `Slow ${SENTINELS.start}ledger${SENTINELS.stop}.`,
        }),
        candidate({
          ord: 3,
          sectionOrd: 2,
          headingPath: 'Design',
          textHl: `Async ${SENTINELS.start}ledger${SENTINELS.stop} sync.`,
        }),
        candidate({
          ord: 4,
          sectionOrd: 3,
          headingPath: 'Ledger Rollback',
          headingHl: `${SENTINELS.start}Ledger${SENTINELS.stop} Rollback`,
        }),
        candidate({
          ord: 5,
          sectionOrd: 4,
          headingPath: 'Metrics',
          textHl: `Track ${SENTINELS.start}ledger${SENTINELS.stop} lag.`,
        }),
      ],
      SENTINELS,
    )
    expect(snippets).toHaveLength(MAX_SNIPPETS_PER_DOCUMENT)
    expect(snippets.map((s) => s.chunk_ord)).toEqual([1, 3, 4])
  })
})
