import { type Scope, scopes } from './scopes'

/** Lowercase letters, digits and hyphens; a letter or a digit first; at most 63 characters. */
export const CLIENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/

/** How a client name refusal explains the rule, shared by the API and the CLI script. */
export const CLIENT_NAME_MESSAGE =
  'must be lowercase letters, digits and hyphens, at most 63 characters'

/** A person who signed in with an account of the configured list. */
export interface HumanPrincipal {
  readonly kind: 'human'
  readonly name: string
}

/** An application, an agent or a pipeline that presented a service token. */
export interface ServicePrincipal {
  readonly kind: 'service'
  readonly clientId: string
  readonly name: string
  readonly scopes: readonly Scope[]
}

export type Principal = HumanPrincipal | ServicePrincipal

/**
 * Whether a principal holds a scope. Every human account holds all of them,
 * administration and approval included: the accounts are few, and each belongs
 * to a person (prd.md, FR-U7; ui.md, question Q2). A service principal holds
 * exactly the scopes of its token, and can never approve.
 */
export function hasScope(principal: Principal, scope: Scope): boolean {
  return principal.kind === 'human' || principal.scopes.includes(scope)
}

/** What `GET /v1/whoami` returns for a principal (FR-U10). */
export function describePrincipal(principal: Principal): {
  kind: 'human' | 'service'
  name: string
  scopes: Scope[]
} {
  return {
    kind: principal.kind,
    name: principal.name,
    scopes: principal.kind === 'human' ? [...scopes] : [...principal.scopes],
  }
}
