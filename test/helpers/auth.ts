import type { Principal } from '../../src/domain/auth/principal'
import type { Scope } from '../../src/domain/auth/scopes'
import { TOKEN_PREFIX } from '../../src/domain/auth/tokens'
import { problems } from '../../src/domain/problems'
import type { AuthService, ClientView } from '../../src/services/auth/service'

export interface FakeClient {
  view: ClientView
  token: string
  revoked: boolean
}

export interface FakeAuthCalls {
  /** Every token the application tried to authenticate. */
  authenticateToken: string[]
  createClient: { input: { name: string; scopes: Scope[] }; by: Principal; requestId: string }[]
  revokeClient: { id: string; by: Principal; requestId: string }[]
}

/** A token of the right shape, derived from a name, so that tests can write it down. */
export function fakeToken(name: string): string {
  return `${TOKEN_PREFIX}${Buffer.from(name).toString('base64url').padEnd(43, 'x').slice(0, 43)}`
}

/**
 * An in-memory stand-in for the authentication service, for tests that need
 * no database. It records what the application asks of it.
 */
export function fakeAuthService(initial: { name: string; scopes: Scope[]; token?: string }[] = []) {
  const clients = new Map<string, FakeClient>()
  const calls: FakeAuthCalls = { authenticateToken: [], createClient: [], revokeClient: [] }
  let counter = 0

  const add = (name: string, scopes: Scope[], token = fakeToken(name)): FakeClient => {
    counter += 1
    const client: FakeClient = {
      view: {
        id: `00000000-0000-7000-8000-${String(counter).padStart(12, '0')}`,
        name,
        scopes,
        created_at: `2026-11-29T12:00:${String(counter).padStart(2, '0')}.000Z`,
        revoked_at: null,
        last_used_at: null,
      },
      token,
      revoked: false,
    }
    clients.set(token, client)
    return client
  }
  for (const entry of initial) add(entry.name, entry.scopes, entry.token)

  const byId = (id: string) => [...clients.values()].find((client) => client.view.id === id)

  const service: AuthService = {
    async authenticateToken(token) {
      calls.authenticateToken.push(token)
      const client = clients.get(token)
      if (client === undefined || client.revoked) return undefined
      return {
        kind: 'service',
        clientId: client.view.id,
        name: client.view.name,
        scopes: client.view.scopes,
      }
    },
    async listClients() {
      return [...clients.values()].map((client) => ({
        ...client.view,
        revoked_at: client.revoked ? '2026-11-29T12:30:00.000Z' : null,
      }))
    },
    async createClient(input, by, requestId) {
      // As in the service, a live client of the same name is a conflict.
      if (
        [...clients.values()].some((client) => !client.revoked && client.view.name === input.name)
      ) {
        throw problems.conflict(`A client named "${input.name}" already exists.`)
      }
      calls.createClient.push({ input, by, requestId })
      const client = add(input.name, input.scopes)
      return { client: client.view, token: client.token }
    },
    async revokeClient(id, by, requestId) {
      calls.revokeClient.push({ id, by, requestId })
      const client = byId(id)
      if (client === undefined) return 'missing'
      if (client.revoked) return 'already-revoked'
      client.revoked = true
      return 'revoked'
    },
  }

  return { service, calls, add }
}

/** The `Authorization` header a person sends. */
export function basicCredentials(name: string, password: string): string {
  return `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}`
}
