import type { Context } from 'hono'
import type { Logger } from 'pino'
import type { Principal } from './auth/principal'
import type { DocumentView } from './documents'

/** What every handler can read from the request context. */
export type AppEnv = {
  Variables: {
    /** Identifier of the request; also sent back in the `X-Request-Id` header. */
    requestId: string
    /** Logger that carries the request ID, so every line of a request can be found together. */
    logger: Logger
    /** Who called. Set by the authentication middleware, so it exists on every route under `/v1` except the OpenAPI document. */
    principal: Principal
    /**
     * The document a write on one changes, as a route reads it before the
     * body of the request: `PUT /v1/documents/{id}/content` answers 404 before
     * it reads a body, and the path of the document says which rules its file
     * follows. Set by that route alone.
     */
    document: DocumentView
  }
}

export type AppContext = Context<AppEnv>
