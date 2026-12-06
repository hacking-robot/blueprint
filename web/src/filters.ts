/**
 * The filters of a listing on the page of a collection (ui.md, section 6.3):
 * kept in the address, that a folder and a set of filters can be linked to,
 * and read back into what the API is asked.
 *
 * A filter with many values is written in the address as one value, its parts
 * divided by commas: `?type=prd,adr&sort=title:asc`. What is empty is left
 * out of the address.
 */
import type { ListQuery } from './api/client'
import { STAGES, STATUSES, TYPES } from './api/client'
import { ACTIVE_STATUSES } from './documents'

/** A type, a status and a stage as the API names them. */
export type Type = (typeof TYPES)[number]
export type Status = (typeof STATUSES)[number]
export type Stage = (typeof STAGES)[number]

/** The filters as the address keeps them. */
export interface Filters {
  /** The folder the listing is in, as the path of a document writes it; empty for the whole collection. */
  readonly path: string
  /** The types a document is to have; none for any. */
  readonly type: readonly Type[]
  /** The statuses; none for any. */
  readonly status: readonly Status[]
  /** The stages; none for any. */
  readonly stage: readonly Stage[]
  /** Whether the documents that are rejected, superseded, deprecated or withdrawn are left out: so by default. */
  readonly active: boolean
  /** The order of the table, as the API reads it: `title:asc`; empty for its own. */
  readonly sort: string
}

/** No filter but the chip of the active documents. */
export const NO_FILTERS: Filters = {
  path: '',
  type: [],
  status: [],
  stage: [],
  active: true,
  sort: '',
}

/** The columns the table sorts by (ui.md, section 6.3), and how each is named there. */
export const ORDERS = [
  { field: 'updated', label: 'Updated' },
  { field: 'title', label: 'Title' },
  { field: 'type', label: 'Type' },
  { field: 'status', label: 'Status' },
  { field: 'stage', label: 'Stage' },
] as const

/** The orders the API knows, by the field and the direction as `listingSortFields` names them. */
const FIELDS = new Set<string>([
  'updated',
  'created',
  'title',
  'milestone',
  'path',
  'type',
  'status',
  'stage',
])
const DIRECTIONS = new Set<string>(['asc', 'desc'])
/** A column is listed newest first for its two times, and ascending for the rest, as the API lists them. */
const DESCENDING = new Set<string>(['updated', 'created'])

/** The values of a filter as the address writes them, divided by commas; each one the list knows, each once. */
function listOf<T extends string>(text: unknown, known: readonly T[]): T[] {
  if (typeof text !== 'string') return []
  const values: T[] = []
  for (const part of text.split(',')) {
    const value = known.find((name) => name === part.trim())
    if (value !== undefined && !values.includes(value)) values.push(value)
  }
  return values
}

/** A filter with many values as the address writes it: divided by commas. */
const spelled = (values: readonly string[]): string => values.join(',')

/** An order the API reads, or empty for none. */
function orderOf(text: unknown): string {
  if (typeof text !== 'string') return ''
  const separator = text.indexOf(':')
  const field = separator === -1 ? text : text.slice(0, separator)
  const direction = separator === -1 ? undefined : text.slice(separator + 1)
  if (!FIELDS.has(field)) return ''
  return separator === -1 || DIRECTIONS.has(direction ?? '')
    ? `${field}:${direction ?? (DESCENDING.has(field) ? 'desc' : 'asc')}`
    : ''
}

/**
 * The filters from what the address holds. What is not a value the API knows
 * is left out: an address is written by anyone.
 */
export function readFilters(search: Record<string, unknown>): Filters {
  return {
    path: typeof search.path === 'string' ? search.path : '',
    type: listOf(search.type, TYPES),
    status: listOf(search.status, STATUSES),
    stage: listOf(search.stage, STAGES),
    // The chip is on unless the address says otherwise.
    active: search.active !== 'false',
    sort: orderOf(search.sort),
  }
}

/** What the address is to hold for filters: what is empty, or as it is by default, is left out. */
export function writeFilters(filters: Filters): Record<string, string> {
  const search: Record<string, string> = {}
  if (filters.path !== '') search.path = filters.path
  if (filters.type.length > 0) search.type = spelled(filters.type)
  if (filters.status.length > 0) search.status = spelled(filters.status)
  if (filters.stage.length > 0) search.stage = spelled(filters.stage)
  if (!filters.active) search.active = 'false'
  if (filters.sort !== '') search.sort = filters.sort
  return search
}

/** The statuses the API is asked for: those chosen, and with the chip on, the active ones alone. */
export function statusesOf(filters: Filters): Status[] {
  const chosen: readonly Status[] = filters.status.length === 0 ? STATUSES : filters.status
  // Every status asked for by name is as if none were: the API would be asked the same.
  if (!filters.active) return chosen.length === STATUSES.length ? [] : [...chosen]
  // The active ones are three of the seven: asked for by name, they are never all of them.
  return chosen.filter((status) => (ACTIVE_STATUSES as readonly Status[]).includes(status))
}

/** Whether a filter is set besides the chip of the active documents: the listing may match nothing then. */
export function filtered(filters: Filters): boolean {
  return (
    filters.path !== '' ||
    filters.type.length > 0 ||
    filters.status.length > 0 ||
    filters.stage.length > 0
  )
}

/** What the API is asked for the first page of the listing, with the count of every document that matches. */
export function queryOf(filters: Filters, collection: string): ListQuery {
  const statuses = statusesOf(filters)
  return {
    collection,
    ...(filters.path === '' ? {} : { path: filters.path }),
    ...(filters.type.length === 0 ? {} : { type: [...filters.type] }),
    ...(statuses.length === 0 ? {} : { status: statuses }),
    ...(filters.stage.length === 0 ? {} : { stage: [...filters.stage] }),
    ...(filters.sort === '' ? {} : { sort: filters.sort }),
    limit: 25,
    count: 'true',
  }
}

/** The part of the address that the listing depends on, for a page that is to change when it does. */
export function addressOf(filters: Filters): string {
  const { path, type, status, stage, active, sort } = filters
  return JSON.stringify([path, type, status, stage, active, sort])
}

/**
 * The order after a column is clicked (ui.md, section 6.3): one that was not
 * the order becomes it, newest first for a time and ascending for the rest;
 * the one that was becomes its reverse.
 */
export function sorted(filters: Filters, field: string): Filters {
  if (!FIELDS.has(field)) return filters
  const now = orderOf(filters.sort)
  const [current] = now.split(':')
  if (current !== field) {
    return { ...filters, sort: `${field}:${DESCENDING.has(field) ? 'desc' : 'asc'}` }
  }
  return { ...filters, sort: `${field}:${now.endsWith(':asc') ? 'desc' : 'asc'}` }
}

/** The direction a column is listed in now, for the attribute of the table that says it; nothing where the column is not the order. */
export function directionOf(
  filters: Filters,
  field: string,
): 'ascending' | 'descending' | undefined {
  if (!filters.sort.startsWith(`${field}:`)) return undefined
  return filters.sort.endsWith(':asc') ? 'ascending' : 'descending'
}

/**
 * A filter with many values after one of them is switched: added where it was
 * not, taken out where it was. The order of the API's list is kept, that two
 * addresses spell one set of values alike.
 */
export function toggled(
  filters: Filters,
  field: 'type' | 'status' | 'stage',
  value: string,
): Filters {
  // Each value of the list, where it is in the filter and not the one switched, or is the one and was not.
  const either = (all: readonly string[], values: readonly string[]): string[] =>
    all.filter((name) => (values.includes(name) ? name !== value : name === value))
  switch (field) {
    case 'type':
      return { ...filters, type: either(TYPES, filters.type) as Type[] }
    case 'status':
      return { ...filters, status: either(STATUSES, filters.status) as Status[] }
    default:
      return { ...filters, stage: either(STAGES, filters.stage) as Stage[] }
  }
}
