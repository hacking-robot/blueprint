/**
 * The cursor of a paged list (architecture.md, section 9: keyset pagination
 * with an opaque cursor). It is a small object written in base64url. A client
 * sends it back as it got it and reads nothing into it, so that what a cursor
 * names can change without a client noticing.
 */

/** What a cursor names. `null` is a value a field of a list may not have, such as the milestone of a document that has none. */
export type CursorValue = Record<string, string | number | null>

/** The cursor that names what a page ended with. */
export function cursorOf(value: CursorValue): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/** What a cursor names; `undefined` when it is no cursor of this service. */
export function valueInCursor(cursor: string): CursorValue | undefined {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as CursorValue
}
