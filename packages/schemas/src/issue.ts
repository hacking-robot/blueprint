/** A position in a file: a line and a column, both counted from 1. */
export interface Position {
  line: number
  column: number
}

/**
 * One thing wrong with, or worth a warning about, a header. It has the shape
 * of an issue of a problem details response (FR-H2): `path` names the field,
 * and `line` and `column` say where it is in the file. They are absent for the
 * header of a document that is not Markdown, which has no lines of its own.
 */
export interface HeaderIssue {
  /** The field, as a path from the header: `status`, `prd.applications.1`. `header` for the header as a whole. */
  path: string
  message: string
  line?: number
  column?: number
}

/** The path of an issue when the whole header is meant. */
export const HEADER_PATH = 'header'

/**
 * The most issues one refusal lists. A header can be wrong in thousands of
 * places at once, which would make an answer too large to read; the first ones
 * are listed and the rest are counted.
 */
export const MAX_ISSUES = 100

/** The issues as an answer lists them: all of them, or the first `MAX_ISSUES` and one more that says how many were left out. */
export function limitIssues(issues: readonly HeaderIssue[]): HeaderIssue[] {
  if (issues.length <= MAX_ISSUES) return [...issues]
  return [...issues.slice(0, MAX_ISSUES), notListed(issues.length - MAX_ISSUES)]
}

/**
 * The issue that ends a list of `MAX_ISSUES` issues, saying how many more the
 * header has. Until the third review of P1 one left out was "1 more issue that
 * are not listed".
 */
export function notListed(count: number): HeaderIssue {
  return {
    path: HEADER_PATH,
    message: `has ${count} more ${count === 1 ? 'issue that is' : 'issues that are'} not listed. Correct the ones above and write again`,
  }
}
