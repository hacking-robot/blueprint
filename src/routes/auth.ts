import type { MiddlewareHandler } from 'hono'
import { hasScope, type Principal } from '../domain/auth/principal'
import type { Scope } from '../domain/auth/scopes'
import { hasTokenShape } from '../domain/auth/tokens'
import type { AppEnv } from '../domain/http'
import { problems } from '../domain/problems'
import type { AuthService } from '../services/auth/service'

/** Checks a name and a password against the configured human accounts. */
export type PasswordVerifier = (name: string, password: string) => boolean

export interface AuthenticateDeps {
  auth: AuthService
  verifyPassword: PasswordVerifier
}

const NO_CREDENTIALS = 'This route needs the credentials of an account, or a service token.'
const NOT_RECOGNISED = 'The credentials are not recognised.'
const SCHEME_NAME = /^[a-z]+$/

interface NameAndPassword {
  name: string
  password: string
}

/** Reads `Basic` credentials, which carry `name:password` in base64. */
function readBasic(credentials: string): NameAndPassword | undefined {
  const decoded = Buffer.from(credentials, 'base64').toString('utf8')
  const separator = decoded.indexOf(':')
  if (separator === -1) return undefined
  return { name: decoded.slice(0, separator), password: decoded.slice(separator + 1) }
}

/**
 * Identifies the caller from the `Authorization` header and stores it as the
 * principal (D-14): `Basic` for a human account, `Bearer` for a service token.
 * A request that cannot be identified gets a 401 problem and goes no further.
 *
 * The header is parsed here and not by Hono's own middleware, for two reasons.
 * A failure must be problem details. And it must not carry a `Basic` challenge,
 * which makes a browser open its own sign-in prompt where the portal has a
 * sign-in page (ui.md, section 7.7).
 */
export function authenticate(deps: AuthenticateDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header('Authorization')
    if (header === undefined) throw problems.unauthorized(NO_CREDENTIALS)

    const space = header.indexOf(' ')
    const scheme = space === -1 ? '' : header.slice(0, space).toLowerCase()
    const credentials = space === -1 ? '' : header.slice(space + 1).trim()

    if (scheme === 'basic') {
      const pair = readBasic(credentials)
      if (pair === undefined || !deps.verifyPassword(pair.name, pair.password)) {
        c.get('logger').warn({ scheme }, 'authentication failed')
        throw problems.unauthorized(NOT_RECOGNISED)
      }
      c.set('principal', { kind: 'human', name: pair.name })
      return await next()
    }

    if (scheme === 'bearer') {
      // A token of the wrong shape is not looked up.
      const principal = hasTokenShape(credentials)
        ? await deps.auth.authenticateToken(credentials)
        : undefined
      if (principal === undefined) {
        c.get('logger').warn({ scheme }, 'authentication failed')
        throw problems.unauthorized(NOT_RECOGNISED)
      }
      c.set('principal', principal)
      return await next()
    }

    throw problems.unauthorized(
      SCHEME_NAME.test(scheme)
        ? `The Authorization header carries "${scheme}". This API takes Basic credentials or a Bearer token.`
        : NO_CREDENTIALS,
    )
  }
}

/** Lets through only a principal that holds the scope. Human accounts hold all of them. */
export function requireScope(scope: Scope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const principal: Principal = c.get('principal')
    if (!hasScope(principal, scope)) {
      throw problems.forbidden(scope, principal.kind === 'human' ? [] : principal.scopes)
    }
    await next()
  }
}
