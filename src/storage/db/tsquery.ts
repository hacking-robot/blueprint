/**
 * The terms of a web search query as PostgreSQL reads them
 * (`websearch_to_tsquery`; architecture.md, D-08 and section 9.4).
 *
 * PostgreSQL prints a `tsquery` as a sum of products: clauses joined by `or`,
 * each made of terms joined by `and`, a term being a lexeme, a phrase of
 * lexemes in order, or the negation of either. The service reads what the
 * store prints, so the grammar is PostgreSQL's and not a second one of its own.
 *
 * A negated term cannot be matched against one chunk: a document is excluded
 * when any of its chunks holds the term. So the positive terms of a clause are
 * matched chunk by chunk, and the negated ones are asked of the document
 * (search.ts). An exclusion is the clause's own: `a -x or b -y` asks for `a`
 * without `x`, or for `b` without `y`, as PostgreSQL reads it.
 */

/**
 * One term: a lexeme, as the store names it, or a phrase of them in order.
 *
 * A phrase carries the distance between each word and the next, as the store
 * prints it: `<->` is 1, and `<N>` is N, which is what a stopword of English
 * leaves between two words (`"detection of fraud"` is `'detect' <2> 'fraud'`:
 * `of` is dropped and keeps its place). The distance is kept and written back,
 * since a phrase matches by it: read as 1, the phrase never matched.
 */
export interface Lexeme {
  readonly words: readonly string[]
  /** Between each word and the next: one shorter than `words`. 1 for adjacent words. */
  readonly gaps: readonly number[]
  readonly negated: boolean
}

/** One clause of the sum: its terms must all hold, in any order. */
export interface Clause {
  readonly terms: readonly Lexeme[]
}

/** A query as the store reads it. */
export interface ParsedTerms {
  readonly clauses: readonly Clause[]
  /** Every positive term of every clause, each once. Empty for a query of exclusions alone. */
  readonly positive: readonly Lexeme[]
  /** Every negated term of every clause, each once, with its negation taken off. Empty when the query excludes nothing. */
  readonly forbidden: readonly Lexeme[]
}

/** Whether two terms are the same: the same words, in the same order. */
const sameTerm = (a: Lexeme, b: Lexeme): boolean =>
  a.words.length === b.words.length &&
  a.words.every((word, index) => word === b.words[index]) &&
  a.gaps.every((gap, index) => gap === b.gaps[index])

/** Removes the terms that repeat: the store is asked for each once. */
function once<T extends Lexeme>(terms: readonly T[]): T[] {
  return terms.filter((term, index) => terms.findIndex((other) => sameTerm(term, other)) === index)
}

/** The positive terms of a clause, each once: what a chunk is asked for. */
const positiveOf = (clause: Clause): Lexeme[] => once(clause.terms.filter((term) => !term.negated))

/** The negated terms of a clause, each once and with the negation taken off: what the document may not hold for the clause to hold. */
const forbiddenOf = (clause: Clause): Lexeme[] =>
  once(
    clause.terms
      .filter((term) => term.negated)
      .map(({ words, gaps }) => ({ words, gaps, negated: false })),
  )

/**
 * Reads one term as the store prints it: `'word'`, a phrase as `'a' <-> 'b'`
 * or, when negated, `!( 'a' <-> 'b' )`, or the negation of either, one or more
 * times. The negations are read by parity, as PostgreSQL matches them:
 * `!'a'` holds of a chunk without the word, and `!!'a'`, which `--foo` makes,
 * holds of a chunk with it. Returns `undefined` for anything else, since only
 * the forms PostgreSQL prints are read.
 */
function readTerm(raw: string): Lexeme | undefined {
  let text = raw.trim()
  let negated = false
  // The negation prefix as the store prints it: `!` before a word, `!( ... )` around a phrase.
  // Whether the store wrote a `!` before the term at all, whatever their number.
  const carriedNegation = text.startsWith('!')
  while (text.startsWith('!')) {
    negated = !negated
    text = text.slice(1).trim()
  }
  // A phrase that carries a negation stands in parentheses, whatever the number of `!` before it: the store prints `!!( 'a' <-> 'b' )` for `--"a b"`, whose two negations cancel (the second review of R1.10: the reader took such a query for a fault of the service, and the route was a 500). A phrase that carries none stands bare at the top of a clause. The parentheses are read as both or neither: the store prints no term with one of them alone (the unit test of the reader found a lone one read). The operator between the words is `<->`, or `<N>` when the stemmer dropped a word between them (`"foo the bar"` under `english`).
  const bare = /^((?:'[^']*(?:''[^']*)*'\s*(?:<->|<\d+>)\s*)*'[^']*(?:''[^']*)*')$/.exec(text)
  const parenthesised =
    /^\(\s*((?:'[^']*(?:''[^']*)*'\s*(?:<->|<\d+>)\s*)*'[^']*(?:''[^']*)*')\s*\)$/.exec(text)
  const inner = (carriedNegation ? parenthesised?.[1] : undefined) ?? bare?.[1]
  if (inner === undefined) return undefined
  const words: string[] = []
  const gaps: number[] = []
  // The words and, between each two, the operator as the store prints it: `<->` or `<N>`. The split keeps the separators, since the pattern has a group.
  for (const part of inner.split(/\s*(<->|<\d+>)\s*/)) {
    if (part === '' || part === undefined) continue
    if (part === '<->') {
      gaps.push(1)
      continue
    }
    const distance = /^<(\d+)>$/.exec(part)
    if (distance !== null) {
      gaps.push(Number(distance[1]))
      continue
    }
    const quoted = /^('(?:[^']|'')*')$/.exec(part.trim())
    const word = quoted?.[1]?.slice(1, -1).replaceAll("''", "'")
    // A lexeme holds at least one character: the store prints no empty one, and `''` after a dangling operator is not a term.
    if (word === undefined || word === '') return undefined
    words.push(word)
  }
  // A phrase of N words has N-1 distances, and a word alone has none.
  if (gaps.length !== words.length - 1) return undefined
  return { words, gaps, negated }
}

/**
 * Reads what `websearch_to_tsquery` prints. Returns `undefined` for what this
 * reader does not read, which is a fault of the service and not of the
 * request, since only the store writes these forms.
 */
export function parseWebsearchTsquery(text: string): ParsedTerms | undefined {
  const input = text.trim()
  if (input === '') return { clauses: [], positive: [], forbidden: [] }
  const clauses: Clause[] = []
  for (const clause of input.split(' | ')) {
    const terms: Lexeme[] = []
    for (const raw of clause.split(' & ')) {
      const term = readTerm(raw)
      if (term === undefined) return undefined
      terms.push(term)
    }
    clauses.push({ terms })
  }
  return {
    clauses,
    positive: once(clauses.flatMap(positiveOf)),
    forbidden: once(clauses.flatMap(forbiddenOf)),
  }
}

/**
 * The tsquery text of one term, as PostgreSQL writes a tsquery: the lexemes
 * in single quotes, joined by the distance the store printed between them. It
 * is meant to be sent as one parameter and cast `::tsquery` as a whole, which
 * is the only way the store composes it: `tsquery & tsquery` is not an
 * operator of PostgreSQL (18.7), and untyped literals leave `&` with no type
 * to resolve.
 */
function textOf(term: Lexeme): string {
  return term.words
    .map((word) => `'${word.replaceAll("'", "''")}'`)
    .reduce((text, word, index) => {
      const gap = term.gaps[index - 1]
      return index === 0 || gap === undefined
        ? word
        : `${text} ${gap === 1 ? '<->' : `<${gap}>`} ${word}`
    }, '')
}

/** The tsquery text of a list of terms as a disjunction, each term in parentheses: empty for none. */
export function eitherOf(terms: readonly Lexeme[]): string {
  return terms.map((term) => `(${textOf(term)})`).join(' | ')
}

/**
 * The tsquery text of a clause: its positive terms joined by `and`, each once. Empty when
 * the clause has none, as a clause of exclusions alone asks for nothing.
 */
export function clauseText(clause: Clause): string {
  return positiveOf(clause)
    .map((term) => `(${textOf(term)})`)
    .join(' & ')
}

/**
 * The tsquery text of the negated terms of a clause as a disjunction, the
 * negation taken off: what the document may not hold for the clause to hold.
 * Empty when the clause excludes nothing.
 */
export function forbiddenText(clause: Clause): string {
  return eitherOf(forbiddenOf(clause))
}

/**
 * How many lexemes the terms of a query hold, phrases counted by their words
 * and a term that repeats once (`MAX_QUERY_TERMS`).
 */
export function countLexemes(parsed: ParsedTerms): number {
  return [...parsed.positive, ...parsed.forbidden].reduce((sum, term) => sum + term.words.length, 0)
}

/**
 * The clauses that ask for something, each once: two that ask for the same
 * terms are one, whatever the order they ask in or how many times they repeat
 * in the query. A chunk is scored by one `ts_rank_cd` for each.
 */
function scoredClauses(parsed: ParsedTerms): Clause[] {
  const seen = new Set<string>()
  return parsed.clauses.filter((clause) => {
    const text = clauseText(clause)
    if (text === '' || seen.has(text)) return false
    seen.add(text)
    return true
  })
}

/** The tsquery texts of the clauses a chunk is scored by (`scoredClauses`). */
export function clauseTexts(parsed: ParsedTerms): string[] {
  return scoredClauses(parsed).map(clauseText)
}

/**
 * How many terms the store is asked to rank: the positive terms of each
 * clause it is scored by, a phrase counted by its words. `ts_rank_cd` runs
 * once per clause, and its time grows with the square of the width of its
 * tsquery, so this is what bounds the work of a page.
 */
export function countRankedLexemes(parsed: ParsedTerms): number {
  return scoredClauses(parsed).reduce(
    (sum, clause) => sum + positiveOf(clause).reduce((n, term) => n + term.words.length, 0),
    0,
  )
}
