/**
 * How a time is written on the screens (ui.md, sections 6.1 and 6.3): "2 days
 * ago" for what is recent, and the day for the rest; "20 November 2026" where
 * the day is asked for by name.
 */

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
/** After this many days a time is written as its day. */
const RECENT_DAYS = 30

/** The formatter of a day, made once. The portal is written in English. */
let formatter: Intl.DateTimeFormat | undefined

/** Whether a time is one the browser can read. */
function timeOf(iso: string): number | undefined {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? undefined : at
}

/** `5 minutes ago`. */
const passed = (count: number, unit: string): string =>
  `${count} ${unit}${count === 1 ? '' : 's'} ago`

/** `20 November 2026`: the day of a time, in the zone of the browser. A time that cannot be read is written as it is. */
export function dayOf(iso: string): string {
  const at = timeOf(iso)
  if (at === undefined) return iso
  formatter ??= new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
  return formatter.format(at)
}

/**
 * `just now`, `5 minutes ago`, `3 hours ago`, `2 days ago`; and the day for
 * what is older, and for what lies ahead of the clock of the browser, which
 * says nothing yet of how long ago it was.
 */
export function ago(iso: string, now: number = Date.now()): string {
  const at = timeOf(iso)
  if (at === undefined) return iso
  const since = now - at
  if (since < 0) return dayOf(iso)
  if (since < MINUTE) return 'just now'
  if (since < HOUR) return passed(Math.floor(since / MINUTE), 'minute')
  if (since < DAY) return passed(Math.floor(since / HOUR), 'hour')
  const days = Math.floor(since / DAY)
  return days < RECENT_DAYS ? passed(days, 'day') : dayOf(iso)
}
