import { describe, expect, test } from 'bun:test'
import {
  clauseText,
  clauseTexts,
  countLexemes,
  countRankedLexemes,
  eitherOf,
  forbiddenText,
  highlightTermGuards,
  type Lexeme,
  parseWebsearchTsquery,
  sameParsedTerms,
  scoredClauseGroups,
  uniqueClauses,
} from '../../src/storage/db/tsquery'

/**
 * The reader of what PostgreSQL prints for a web search query. Each case is
 * what the store printed for the query in its comment, under `english` unless
 * the comment says `simple` (the integration test of R1.10 reads the same
 * queries from the store itself).
 */
describe('the reader of a tsquery', () => {
  /** A word: one lexeme, no distance. */
  const word = (...words: string[]): Lexeme => ({ words, gaps: [], negated: false })
  /** A phrase: its words, and the distance between each two as the store prints it. */
  const phrase = (words: readonly string[], ...gaps: number[]): Lexeme => ({
    words,
    gaps,
    negated: false,
  })
  const not = (term: Lexeme): Lexeme => ({ ...term, negated: true })

  /** What a reading asks for and forbids, as plain data. */
  const read = (text: string) => {
    const parsed = parseWebsearchTsquery(text)
    return {
      clauses: parsed?.clauses.map((clause) => clause.terms),
      positive: parsed?.positive,
      forbidden: parsed?.forbidden,
    }
  }

  test('reads a word, and a word with an exclusion', () => {
    // reconciliation
    expect(read("'reconcili'")).toEqual({
      clauses: [[word('reconcili')]],
      positive: [word('reconcili')],
      forbidden: [],
    })
    // reconciliation -fraud
    expect(read("'reconcili' & !'fraud'")).toEqual({
      clauses: [[word('reconcili'), not(word('fraud'))]],
      positive: [word('reconcili')],
      forbidden: [word('fraud')],
    })
  })

  test('reads a query of exclusions alone as one that asks for nothing', () => {
    // -fraud
    const parsed = parseWebsearchTsquery("!'fraud'")
    expect(read("!'fraud'")).toEqual({
      clauses: [[not(word('fraud'))]],
      positive: [],
      forbidden: [word('fraud')],
    })
    // Every clause asks for nothing, so the text of each is empty.
    expect(parsed?.clauses.map((clause) => clauseText(clause))).toEqual([''])
    expect(eitherOf(parsed?.forbidden ?? [])).toBe("('fraud')")
  })

  test('reads a bare phrase and a negated phrase', () => {
    // "arrives late"
    expect(read("'arriv' <-> 'late'")).toEqual({
      clauses: [[phrase(['arriv', 'late'], 1)]],
      positive: [phrase(['arriv', 'late'], 1)],
      forbidden: [],
    })
    // -"foo bar"
    expect(read("!( 'foo' <-> 'bar' )")).toEqual({
      clauses: [[not(phrase(['foo', 'bar'], 1))]],
      positive: [],
      forbidden: [phrase(['foo', 'bar'], 1)],
    })
    expect(clauseText({ terms: [phrase(['foo', 'bar'], 1)] })).toBe("('foo' <-> 'bar')")
  })

  test('keeps the distance of a phrase, which is what a stopword leaves between two words', () => {
    // "foo the bar" under english: `the` is dropped and keeps its place, so the distance is 2.
    expect(read("'foo' <2> 'bar'")).toEqual({
      clauses: [[phrase(['foo', 'bar'], 2)]],
      positive: [phrase(['foo', 'bar'], 2)],
      forbidden: [],
    })
    // The same under simple, where nothing is dropped: three adjacent words.
    expect(read("'foo' <-> 'the' <-> 'bar'")).toEqual({
      clauses: [[phrase(['foo', 'the', 'bar'], 1, 1)]],
      positive: [phrase(['foo', 'the', 'bar'], 1, 1)],
      forbidden: [],
    })
    // Written back as the store printed it: read as 1, the phrase never matched a document that says it (the review of R1.10).
    expect(clauseText({ terms: [phrase(['foo', 'bar'], 2)] })).toBe("('foo' <2> 'bar')")
    expect(clauseText({ terms: [phrase(['a', 'b', 'c'], 1, 3)] })).toBe("('a' <-> 'b' <3> 'c')")
    // An excluded phrase keeps its distance too.
    expect(eitherOf(read("!( 'detect' <2> 'fraud' )").forbidden ?? [])).toBe(
      "('detect' <2> 'fraud')",
    )
  })

  test('reads a sum of products, keeping each clause on its own', () => {
    // foo bar or baz qux
    const parsed = parseWebsearchTsquery("'foo' & 'bar' | 'baz' & 'qux'")
    expect(parsed?.clauses.map((clause) => clauseText(clause))).toEqual([
      "('foo') & ('bar')",
      "('baz') & ('qux')",
    ])
    // foo -bar or baz -qux: the exclusion is the clause's own
    expect(read("'foo' & !'bar' | 'baz' & !'qux'")).toEqual({
      clauses: [
        [word('foo'), not(word('bar'))],
        [word('baz'), not(word('qux'))],
      ],
      positive: [word('foo'), word('baz')],
      forbidden: [word('bar'), word('qux')],
    })
  })

  test('reads negations by parity, as PostgreSQL matches them', () => {
    // --foo: !!'foo' holds of a chunk with the word
    expect(read("!!'foo'")).toEqual({
      clauses: [[word('foo')]],
      positive: [word('foo')],
      forbidden: [],
    })
    // ---foo: !!!'foo' holds of a chunk without it
    expect(read("!!!'foo'")).toEqual({
      clauses: [[not(word('foo'))]],
      positive: [],
      forbidden: [word('foo')],
    })
  })

  test('reads a phrase in parentheses behind any number of negations (the second review of R1.10)', () => {
    // The store sets a phrase in parentheses whenever a `!` stands before it, whatever their number, and not only when one remains. The reader took the parentheses for a negated phrase alone, so `--"a b"` was a fault of the service and the route a 500.
    // --"a b" under simple: two negations cancel
    expect(read("!!( 'a' <-> 'b' )")).toEqual({
      clauses: [[phrase(['a', 'b'], 1)]],
      positive: [phrase(['a', 'b'], 1)],
      forbidden: [],
    })
    // ----"a b": four cancel too
    expect(read("!!!!( 'a' <-> 'b' )").positive).toEqual([phrase(['a', 'b'], 1)])
    // --foo-bar under english and simple: the word is a phrase of three lexemes
    expect(read("!!( 'foo-bar' <-> 'foo' <-> 'bar' )").positive).toEqual([
      phrase(['foo-bar', 'foo', 'bar'], 1, 1),
    ])
    // - - "a b": minuses apart make the same two negations
    expect(read("!!( 'a' <-> 'b' )").clauses).toEqual([[phrase(['a', 'b'], 1)]])
    // An odd number still reads as a negation, in parentheses as before.
    expect(read("!!!( 'a' <-> 'b' )")).toEqual({
      clauses: [[not(phrase(['a', 'b'], 1))]],
      positive: [],
      forbidden: [phrase(['a', 'b'], 1)],
    })
    // Written back as the store prints a positive phrase: bare.
    expect(clauseText({ terms: [phrase(['a', 'b'], 1)] })).toBe("('a' <-> 'b')")
    // Parentheses are still refused around a term that carries no negation: the store prints none there.
    expect(parseWebsearchTsquery("('foo' <-> 'bar')")).toBeUndefined()
  })

  test('reads a lexeme that holds a quote, doubled as the store prints it', () => {
    // it's under simple
    expect(read("'it' <-> 's'")).toEqual({
      clauses: [[phrase(['it', 's'], 1)]],
      positive: [phrase(['it', 's'], 1)],
      forbidden: [],
    })
    expect(read("'a''b'")).toEqual({
      clauses: [[word("a'b")]],
      positive: [word("a'b")],
      forbidden: [],
    })
    // And writes it back doubled.
    expect(clauseText({ terms: [word("a'b")] })).toBe("('a''b')")
  })

  test('reads an empty query, and refuses what the store does not print', () => {
    expect(read('')).toEqual({ clauses: [], positive: [], forbidden: [] })
    // Blank as the store prints nothing for a stopword of English alone.
    expect(read('   ')).toEqual({ clauses: [], positive: [], forbidden: [] })
    for (const notPrinted of [
      "'foo' &", // a dangling operator
      'foo', // a lexeme not quoted
      "!'foo' & (!'bar'", // a parenthesis the store does not write
      "'foo' <2> 'bar' &", // an operator with nothing after it
      "('foo')", // parentheses around a positive word: only a negated phrase stands in them
      "'foo' && 'bar'", // the operator of a tsquery is `&`
      "''", // a lexeme with no character
      '!( )', // parentheses with nothing in them
      '!', // a negation with nothing after it
      "'foo' <-> ", // an operator with no word after it
    ]) {
      expect(parseWebsearchTsquery(notPrinted), notPrinted).toBeUndefined()
    }
    // Three words, two distances, each read as printed.
    expect(read("'foo' <2> 'bar' <-> 'baz'").positive).toEqual([
      phrase(['foo', 'bar', 'baz'], 2, 1),
    ])
  })

  test('takes a term that repeats out, so the store is asked for it once', () => {
    // foo foo -foo -foo
    expect(read("'foo' & 'foo' & !'foo' & !'foo'")).toEqual({
      clauses: [[word('foo'), word('foo'), not(word('foo')), not(word('foo'))]],
      positive: [word('foo')],
      forbidden: [word('foo')],
    })
    // Across clauses too: foo or foo
    expect(read("'foo' | 'foo'").positive).toEqual([word('foo')])
    // Two phrases with the same words at other distances are two terms.
    expect(read("'foo' <2> 'bar' & 'foo' <-> 'bar'").positive).toEqual([
      phrase(['foo', 'bar'], 2),
      phrase(['foo', 'bar'], 1),
    ])
  })

  test('counts the lexemes of a query, a phrase by its words', () => {
    const of = (text: string) =>
      countLexemes(parseWebsearchTsquery(text) ?? { clauses: [], positive: [], forbidden: [] })
    expect(of("'a' & 'b'")).toBe(2)
    expect(of("'a' <-> 'b' <-> 'c'")).toBe(3)
    expect(of("'a' <2> 'b'")).toBe(2)
    expect(of("'a' & !( 'b' <-> 'c' )")).toBe(3)
    expect(of("'a' & 'a'")).toBe(1)
  })

  test('writes the forbidden terms as a disjunction, each term on its own', () => {
    expect(eitherOf([word('a'), phrase(['b', 'c'], 3)])).toBe("('a') | ('b' <3> 'c')")
    expect(eitherOf([])).toBe('')
    // The forbidden terms are the clause's own: what the clause excludes, with the negation taken off.
    expect(forbiddenText({ terms: [word('a'), not(word('x'))] })).toBe("('x')")
    expect(
      forbiddenText({ terms: [not(phrase(['c', 'd'], 2)), not(word('e')), not(word('e'))] }),
    ).toBe("('c' <2> 'd') | ('e')")
    expect(forbiddenText({ terms: [word('a')] })).toBe('')
  })

  test('gives the clauses to score, each once, and counts the terms they rank (the second review of R1.10)', () => {
    /** The query as read, refusing the test if the reader does not read it. */
    const parsed = (text: string) => {
      const query = parseWebsearchTsquery(text)
      if (query === undefined) throw new Error(`the reader did not read ${text}`)
      return query
    }
    // b OR b OR b: a clause that repeats is scored once, whatever the number of times.
    expect(clauseTexts(parsed("'b' | 'b' | 'b'"))).toEqual(["('b')"])
    // a b OR a b: the same for a clause of two words.
    expect(clauseTexts(parsed("'a' & 'b' | 'a' & 'b'"))).toEqual(["('a') & ('b')"])
    // Two clauses that ask for different things are two.
    expect(clauseTexts(parsed("'a' & 'b' | 'c' & 'd'"))).toEqual(["('a') & ('b')", "('c') & ('d')"])
    // A clause of exclusions alone asks for nothing, and is left out.
    expect(clauseTexts(parsed("!'x' | 'a' & 'b'"))).toEqual(["('a') & ('b')"])
    expect(clauseTexts(parsed("!'x'"))).toEqual([])
    // A term that repeats inside a clause is asked for once: `b c b c b c` is `b & c`.
    const repeatedTerms = parsed("'b' & 'c' & 'b' & 'c'").clauses[0]
    expect(repeatedTerms === undefined ? 'no clause' : clauseText(repeatedTerms)).toBe(
      "('b') & ('c')",
    )
    // What is ranked: the positive terms of every clause that asks for something, a clause that repeats once. 66 clauses of two words made of 12 words are 132 to rank, where the query has 12 terms over all.
    const ranked = (text: string) => countRankedLexemes(parsed(text))
    expect(ranked("'a' & 'b' | 'c' & 'd'")).toBe(4)
    expect(ranked("'b' | 'b' | 'b'")).toBe(1)
    expect(ranked("'a' & 'b' & 'a'")).toBe(2)
    expect(ranked("!'x' | 'a' & 'b'")).toBe(2)
    expect(ranked("!'x'")).toBe(0)
    expect(ranked('')).toBe(0)
    // A phrase counts by its words, and its exclusion by none.
    expect(ranked("'a' <-> 'b' <-> 'c' | 'd' & !'e'")).toBe(4)
  })

  test('deduplicates order-swapped, repeated and subsumed clauses (the third review of R1.10)', () => {
    const parsed = (text: string) => {
      const query = parseWebsearchTsquery(text)
      if (query === undefined) throw new Error(`the reader did not read ${text}`)
      return query
    }

    // Order-swapped positive terms are one clause to rank and one clause to match.
    const swapped = parsed("'alpha' & 'beta' | 'beta' & 'alpha'")
    expect(clauseTexts(swapped)).toEqual(["('alpha') & ('beta')"])
    expect(countRankedLexemes(swapped)).toBe(2)
    expect(uniqueClauses(swapped)).toHaveLength(1)

    // Repeated pure exclusions and order-swapped exclusions collapse to one clause.
    expect(uniqueClauses(parsed("!'x' | !'x' | !'x'"))).toHaveLength(1)
    expect(uniqueClauses(parsed("'a' & !'x' & !'y' | 'a' & !'y' & !'x'"))).toHaveLength(1)

    // A clause `(P, F)` is dropped when an unguarded clause `(P, '')` with the same positive terms is present.
    const subsumed = parsed("'a' & !'x' | 'a'")
    expect(uniqueClauses(subsumed).map((c) => [clauseText(c), forbiddenText(c)])).toEqual([
      ["('a')", ''],
    ])

    // Empty clauses are skipped cleanly.
    expect(uniqueClauses({ clauses: [{ terms: [] }], positive: [], forbidden: [] })).toEqual([])
  })

  test('guards scoring and highlighting only when a positive term belongs solely to excluded clauses (the third review of R1.10)', () => {
    const parsed = (text: string) => {
      const query = parseWebsearchTsquery(text)
      if (query === undefined) throw new Error(`the reader did not read ${text}`)
      return query
    }

    // Single clause with exclusion: matchesOf already proved the exclusion held -> no extra guard.
    expect(scoredClauseGroups(parsed("'a' & !'x'"))).toEqual([
      { text: "('a')", forbidden: undefined },
    ])
    expect(highlightTermGuards(parsed("'a' & !'x'"))).toEqual([
      { text: "('a')", forbidden: undefined },
    ])

    // Multiple clauses sharing the same positive term with different exclusions -> no extra guard.
    expect(scoredClauseGroups(parsed("'a' & !'x' | 'a' & !'y'"))).toEqual([
      { text: "('a')", forbidden: undefined },
    ])
    expect(highlightTermGuards(parsed("'a' & !'x' | 'a' & !'y'"))).toEqual([
      { text: "('a')", forbidden: undefined },
    ])

    // Excluded clause alongside another positive clause: only the excluded clause is guarded.
    expect(scoredClauseGroups(parsed("'a' & !'x' | 'b'"))).toEqual([
      { text: "('a')", forbidden: ["('x')"] },
      { text: "('b')", forbidden: undefined },
    ])
    expect(highlightTermGuards(parsed("'a' & !'x' | 'b'"))).toEqual([
      { text: "('a')", forbidden: ["('x')"] },
      { text: "('b')", forbidden: undefined },
    ])

    // Excluded clause alongside a pure negation clause: positive clause is guarded.
    expect(scoredClauseGroups(parsed("'a' & !'x' | !'y'"))).toEqual([
      { text: "('a')", forbidden: ["('x')"] },
    ])
    expect(highlightTermGuards(parsed("'a' & !'x' | !'y'"))).toEqual([
      { text: "('a')", forbidden: ["('x')"] },
    ])

    // Two excluded clauses with the same positive alongside a third clause: guarded by OR of their exclusions.
    expect(scoredClauseGroups(parsed("'a' & !'x' | 'a' & !'y' | 'b'"))).toEqual([
      { text: "('a')", forbidden: ["('x')", "('y')"] },
      { text: "('b')", forbidden: undefined },
    ])
    expect(highlightTermGuards(parsed("'a' & !'x' | 'a' & !'y' | 'b'"))).toEqual([
      { text: "('a')", forbidden: ["('x')", "('y')"] },
      { text: "('b')", forbidden: undefined },
    ])

    // Shared term across every clause is unguarded while a term only in one excluded clause stays guarded.
    expect(highlightTermGuards(parsed("'a' & !'x' | 'a' & 'b' & !'y'"))).toEqual([
      { text: "('a')", forbidden: undefined },
      { text: "('b')", forbidden: ["('y')"] },
    ])
  })

  test('sameParsedTerms recognizes canonically identical queries regardless of clause or term order', () => {
    const parsed = (text: string) => {
      const result = parseWebsearchTsquery(text)
      expect(result).toBeDefined()
      return result as NonNullable<typeof result>
    }
    expect(
      sameParsedTerms(parsed("'postgresql' & !'rollback'"), parsed("'postgresql' & !'rollback'")),
    ).toBe(true)
    expect(sameParsedTerms(parsed("'a' & 'b' | 'c'"), parsed("'c' | 'b' & 'a'"))).toBe(true)
    expect(sameParsedTerms(parsed("'a' & !'x' | 'a'"), parsed("'a'"))).toBe(true)
    expect(
      sameParsedTerms(parsed("'reconcili' & !'fraud'"), parsed("'reconciliation' & !'fraud'")),
    ).toBe(false)
    expect(sameParsedTerms(parsed("'postgresql' & !'rollback'"), parsed("'postgresql'"))).toBe(
      false,
    )
    expect(sameParsedTerms(parsed(''), parsed(''))).toBe(true)
  })
})
