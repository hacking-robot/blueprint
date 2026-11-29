import type { Logger } from 'pino'
import type { Principal, ServicePrincipal } from '../../domain/auth/principal'
import { isScope, type Scope } from '../../domain/auth/scopes'
import { generateToken, tokenHash } from '../../domain/auth/tokens'
import { newId } from '../../domain/ids'
import { problems } from '../../domain/problems'
import { recordAuditEvent } from '../../storage/db/audit'
import {
  type ClientRecord,
  findClientByTokenHash,
  insertClient,
  listClients,
  markClientUsed,
  revokeClient,
} from '../../storage/db/clients'
import type { Database } from '../../storage/db/index'

/** A client as the API shows it. The hash of its token is never part of it. */
export interface ClientView {
  id: string
  name: string
  scopes: Scope[]
  created_at: string
  revoked_at: string | null
  last_used_at: string | null
}

export interface AuthService {
  /** The service client behind a token, when the token is known and not revoked. */
  authenticateToken(token: string): Promise<ServicePrincipal | undefined>
  listClients(): Promise<ClientView[]>
  /**
   * Creates a client and returns its token. The token exists in full only in
   * this answer and in the caller's memory; the service keeps its hash (FR-U2).
   */
  createClient(
    input: { name: string; scopes: Scope[] },
    by: Principal,
    requestId: string,
  ): Promise<{ client: ClientView; token: string }>
  revokeClient(
    id: string,
    by: Principal,
    requestId: string,
  ): Promise<'revoked' | 'already-revoked' | 'missing'>
}

export interface AuthDependencies {
  database: Database
  logger: Logger
  /** How rarely `last_used_at` is written for a client that keeps making requests. */
  lastUseIntervalMs?: number
}

// A scope this version does not know is left out, which can only make a client less powerful.
function knownScopes(values: readonly string[]): Scope[] {
  return values.filter(isScope)
}

function toView(client: ClientRecord): ClientView {
  return {
    id: client.id,
    name: client.name,
    scopes: knownScopes(client.scopes),
    created_at: client.createdAt.toISOString(),
    revoked_at: client.revokedAt?.toISOString() ?? null,
    last_used_at: client.lastUsedAt?.toISOString() ?? null,
  }
}

/** The columns every audit event shares, from the principal that acted. */
function auditEvent(
  by: Principal,
  requestId: string,
  action: string,
  detail: Record<string, unknown>,
) {
  return {
    clientId: by.kind === 'service' ? by.clientId : undefined,
    actor: by.name,
    action,
    requestId,
    detail,
  }
}

/**
 * Whether PostgreSQL refused a value that a unique index already holds. Its code
 * for that is 23505. Drizzle wraps the error of the driver in its own, so the
 * code is looked for along the chain of causes.
 */
function isUniqueViolation(error: unknown): boolean {
  for (
    let cause = error;
    typeof cause === 'object' && cause !== null;
    cause = (cause as { cause?: unknown }).cause
  ) {
    if ('code' in cause && cause.code === '23505') return true
  }
  return false
}

/**
 * Service clients and their tokens (FR-U1, FR-U2, FR-U3). Human accounts are
 * not handled here: they come from the configuration and are checked without
 * storage (D-14).
 */
export function createAuthService(deps: AuthDependencies): AuthService {
  const db = deps.database.db
  const lastUseInterval = deps.lastUseIntervalMs ?? 60_000
  const lastMarked = new Map<string, number>()

  return {
    async authenticateToken(token) {
      const client = await findClientByTokenHash(db, tokenHash(token))
      if (client === undefined) return undefined
      // A write per request would be too many; one a minute per client says when it was last seen.
      const now = Date.now()
      const marked = lastMarked.get(client.id)
      if (marked === undefined || now - marked >= lastUseInterval) {
        lastMarked.set(client.id, now)
        await markClientUsed(db, client.id)
      }
      return {
        kind: 'service',
        clientId: client.id,
        name: client.name,
        scopes: knownScopes(client.scopes),
      }
    },

    async listClients() {
      return (await listClients(db)).map(toView)
    },

    async createClient(input, by, requestId) {
      const token = generateToken()
      const id = newId()
      const client = await db.transaction(async (tx) => {
        let inserted: ClientRecord
        try {
          inserted = await insertClient(tx, {
            id,
            name: input.name,
            scopes: input.scopes,
            tokenHash: tokenHash(token),
          })
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw problems.conflict(
              `A client named "${input.name}" already exists. Revoke it first, or choose another name.`,
            )
          }
          throw error
        }
        await recordAuditEvent(
          tx,
          auditEvent(by, requestId, 'client.created', {
            client: { id, name: input.name },
            scopes: input.scopes,
          }),
        )
        return inserted
      })
      return { client: toView(client), token }
    },

    async revokeClient(id, by, requestId) {
      return db.transaction(async (tx) => {
        const outcome = await revokeClient(tx, id)
        if (outcome.result === 'revoked' && outcome.client !== undefined) {
          await recordAuditEvent(
            tx,
            auditEvent(by, requestId, 'client.revoked', {
              client: { id: outcome.client.id, name: outcome.client.name },
            }),
          )
        }
        return outcome.result
      })
    },
  }
}
