/**
 * How the portal reads and writes what an address holds after its path.
 *
 * Every value is plain text, as ui.md writes its addresses: `?active=false`,
 * `?path=applications%2Fcheckout%2Fprd`. The default of TanStack Router reads a
 * value as JSON (measured on 2026-12-06 with router-core 1.171.39): `false`
 * came as a boolean and `123` as a number, which no filter reads, and what a
 * page wrote came out quoted, `?active=%22false%22`.
 */

/** What an address holds, read as text whatever it looks like. A key written twice keeps its last value. */
export function readAddress(search: string): Record<string, string> {
  const values: Record<string, string> = {}
  new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).forEach((value, key) => {
    values[key] = value
  })
  return values
}

/** The part of an address for what it is to hold: nothing for what is empty. */
export function writeAddress(search: Record<string, unknown>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined)
      query.set(key, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const text = query.toString()
  return text === '' ? '' : `?${text}`
}
