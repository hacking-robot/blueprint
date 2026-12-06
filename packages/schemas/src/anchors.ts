/**
 * The anchor GitHub gives a heading, which a fragment of a link names
 * (prd.md, FR-K4). GitHub's rule, as `github-slugger` writes it: the text of
 * the heading in lower case, every character that is not a letter, a number,
 * a combining mark, `_` or `-` dropped, and each space a hyphen; a heading
 * that repeats an earlier one gets a number after it.
 *
 * Nothing is trimmed and no two spaces are made one, because GitHub trims
 * nothing either (seen on GitHub itself on 2026-11-30, on headings of four
 * public READMEs): a character dropped at the start or at the end of a
 * heading leaves the hyphen of the space beside it, so `🚀 Project Structure`
 * is `-project-structure` and `Installation 🚀` is `installation-` there.
 *
 * The service names the headings of the outline it indexes by this rule
 * (src/markdown/outline.ts), and the portal the headings it draws by the same,
 * so that a link with a fragment meets a heading. It was in the service alone
 * until P4 moved it here, where both read it.
 */

/** The anchor of a heading's text, before repeats are numbered. */
export function anchorOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^ \p{L}\p{N}\p{M}_-]/gu, '')
    .replace(/ /g, '-')
}

/**
 * Numbers the anchors of one document: each heading is given its anchor in
 * the order of the document, and the second `Goals` becomes `goals-1`.
 */
export function headingSlugger(): (text: string) => string {
  const counts = new Map<string, number>()
  return (text) => {
    const base = anchorOf(text)
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    return seen === 0 ? base : `${base}-${seen}`
  }
}
