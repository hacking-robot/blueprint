import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../domain/http'
import type { Logger } from './logger'

/** Paths that probes call every few seconds. Logging each one at info hides everything else. */
const PROBE_PATHS = new Set(['/healthz', '/readyz'])

/**
 * Gives every request a logger that carries its request ID, and writes one
 * line when the request has been answered. Probes and a 304 are logged at
 * debug: a browser asks again for every file it holds on every page it
 * opens, and the answers that say it holds the file already would hide
 * everything else.
 */
export function requestLogging(root: Logger): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const logger = root.child({ request_id: c.get('requestId') })
    c.set('logger', logger)
    const start = performance.now()
    await next()
    const fields = {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Math.round(performance.now() - start),
    }
    if (PROBE_PATHS.has(c.req.path) || c.res.status === 304) {
      logger.debug(fields, 'request')
    } else {
      logger.info(fields, 'request')
    }
  }
}
