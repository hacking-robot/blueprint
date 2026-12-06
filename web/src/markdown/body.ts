/**
 * The body of a Markdown document, which is what the Read screen draws: the
 * file without its header (prd.md, section 7.6). The API answers the whole
 * file, the header included, with the fields the service owns stamped in; the
 * screen shows those in the band above the article, and drawing them again
 * would make a second heading of them (`title: …` over `---` is a heading of
 * the second level to CommonMark; measured on 2026-12-05).
 *
 * The header is found by the scan the service uses, on the bytes
 * (`@blueprint/schemas/frontmatter`), so that the body begins at the same byte
 * for both.
 */
import { findHeader } from '@blueprint/schemas/frontmatter'

/** The Markdown after the closing line of the header. The whole file when it has no header. */
export function bodyOf(file: string): string {
  const bytes = new TextEncoder().encode(file)
  const found = findHeader(bytes)
  // A file that starts like one with a header and has none the service would keep is not a Markdown document of
  // Blueprint: it is drawn as it is, as every other file is.
  if ('problem' in found) return file
  return new TextDecoder().decode(bytes.subarray(found.block.bodyStart))
}
