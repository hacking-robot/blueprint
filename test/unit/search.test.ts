import { describe, expect, test } from 'bun:test'
import { cursorOf } from '../../src/domain/cursor'
import {
  activeStatuses,
  DEFAULT_SEARCH_LIMIT,
  escapeHtml,
  fallbackSnippet,
  formatHeadline,
  MAX_FALLBACK_SNIPPET_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_LIMIT,
  MAX_SNIPPETS_PER_DOCUMENT,
  pickSnippets,
  type SnippetCandidate,
  searchCursorAfter,
  searchFilterIn,
  searchMayRepeat,
  searchPositionIn,
  searchQuery,
} from '../../src/domain/search'

const ID = '01a228c3-b808-7e41-9a6b-1f2d4c1e9b7a'
const TIME = '2026-11-29T19:24:05.000Z'
const SENTINELS = { start: 'BPHS123E', stop: 'BPHE123E' }

describe('search query schema', () => {
  test('accepts a minimal query and all supported filters', () => {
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
      cursor: searchCursorAfter('keyword', 'outbox', { score: 1.5, updatedAt: TIME, id: ID }),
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
  test('round-trips score, updatedAt and id for the matching query and mode', () => {
    const cursor = searchCursorAfter('keyword', 'payment ledger', {
      score: 1.600000023841858,
      updatedAt: TIME,
      id: ID.toUpperCase(),
    })
    expect(searchPositionIn(cursor, 'keyword', 'payment ledger')).toEqual({
      score: 1.600000023841858,
      updatedAt: TIME,
      id: ID,
    })
  })

  test('accepts score 0 (for negation-only queries) and normalizes -0', () => {
    const cursor = searchCursorAfter('keyword', '-refund', {
      score: -0,
      updatedAt: TIME,
      id: ID,
    })
    const decoded = searchPositionIn(cursor, 'keyword', '-refund')
    expect(decoded).toEqual({ score: 0, updatedAt: TIME, id: ID })
    expect(Object.is(decoded?.score, -0)).toBe(false)
  })

  test('rejects cursors from another query, another mode, or with invalid fields', () => {
    const good = searchCursorAfter('keyword', 'outbox', { score: 1, updatedAt: TIME, id: ID })
    expect(searchPositionIn(good, 'keyword', 'ledger')).toBeUndefined()
    expect(searchPositionIn('not-base64-json!!!', 'keyword', 'outbox')).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'hybrid', q: 'outbox', score: 1, updated_at: TIME, id: ID }),
        'keyword',
        'outbox',
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: 'outbox', score: -0.1, updated_at: TIME, id: ID }),
        'keyword',
        'outbox',
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: 'outbox', score: '1', updated_at: TIME, id: ID }),
        'keyword',
        'outbox',
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({
          mode: 'keyword',
          q: 'outbox',
          score: 1,
          updated_at: '0000-01-01T00:00:00.000Z',
          id: ID,
        }),
        'keyword',
        'outbox',
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({
          mode: 'keyword',
          q: 'outbox',
          score: 1,
          updated_at: '2026-11-29T19:24:05+02:00',
          id: ID,
        }),
        'keyword',
        'outbox',
      ),
    ).toBeUndefined()
    expect(
      searchPositionIn(
        cursorOf({ mode: 'keyword', q: 'outbox', score: 1, updated_at: TIME, id: 'not-a-uuid' }),
        'keyword',
        'outbox',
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
