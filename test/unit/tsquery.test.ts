import { describe, expect, test } from 'bun:test'
import {
  clauseText,
  countLexemes,
  eitherOf,
  type Lexeme,
  parseWebsearchTsquery,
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
  })
})
