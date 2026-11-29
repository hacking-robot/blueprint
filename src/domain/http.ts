import type { Context } from 'hono'
import type { Logger } from 'pino'

/** What every handler can read from the request context. */
export type AppEnv = {
  Variables: {
    /** Identifier of the request; also sent back in the `X-Request-Id` header. */
    requestId: string
    /** Logger that carries the request ID, so every line of a request can be found together. */
    logger: Logger
  }
}

export type AppContext = Context<AppEnv>
