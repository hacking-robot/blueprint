/** What a service token may do (FR-U1). A human account may do all of it. */
export const scopes = [
  'docs:read',
  'docs:write',
  'docs:delete',
  'assets:write',
  'search',
  'collections:admin',
  'admin',
] as const

export type Scope = (typeof scopes)[number]

const KNOWN: ReadonlySet<string> = new Set(scopes)

export function isScope(value: string): value is Scope {
  return KNOWN.has(value)
}
