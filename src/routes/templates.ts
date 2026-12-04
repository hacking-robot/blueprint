import { documentTypes } from '@blueprint/schemas'
import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import { type DocumentFile, documentFileTypes, servingOf } from '../domain/documents'
import type { AppEnv } from '../domain/http'
import { templateOf } from '../domain/templates'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblemsFor,
  EXAMPLES,
  requestExample,
  requestValidationProblem,
  serverProblems,
} from './openapi'
import { onInvalid } from './validation'

// The examples of the parameters travel with their schemas, which become the parameters' `schema` in the reference.
const templateParameters = z.object({
  type: requestExample(z.enum(documentTypes), EXAMPLES.templates.type),
})

/** How a template is served: as the Markdown document it is the start of, with the type the service gives such a file. */
const TEMPLATE_FILE: DocumentFile = { extension: 'md', ...documentFileTypes.md }
const CONTENT_TYPE = servingOf(TEMPLATE_FILE, 'template.md').contentType

/** A template names the account that reads it, so a cache revalidates it with the service before it reuses it. */
const CACHE_CONTROL = 'private, no-cache'

export interface TemplateDeps {
  /** The day a template dates an ADR and an RFC with. Defaults to the clock. Tests pass the day of the examples. */
  today?: () => Date
}

/**
 * The templates of the six document types (prd.md, FR-H11; architecture.md,
 * section 9.7): the file a new document starts from. Reading one goes with
 * reading a document: a service client needs the `docs:read` scope, and a
 * human account may always. The text carries nothing of a user, so it needs
 * no sandboxing policy; `X-Content-Type-Options: nosniff` comes with every
 * answer.
 */
export function templateRoutes(deps: TemplateDeps = {}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()
  const today = deps.today ?? ((): Date => new Date())

  routes.get(
    '/v1/templates/:type',
    describeRoute({
      summary: 'Read the template of a document type',
      description:
        'The skeleton of a document of the type, as a Markdown file whose header the service accepts as it is (FR-H11). The types are prd, architecture, adr, rfc, runbook and guide. The caller is the owner of the document, and its decision maker for an ADR; an ADR and an RFC are dated with the day of the read. The collection is left out, since it is read from the path of the document, and the service adds the caller to the authors when the header names none. The optional fields of the header stand in it as comments: each is a valid line once its # is taken off. Send the file back as the content of POST /v1/documents, changed as the document needs. A service client needs the docs:read scope.',
      tags: ['Templates'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The template, as text. The example is the template of a PRD as an account called alice reads it on 2026-11-29.',
          content: {
            'text/markdown': { schema: { type: 'string' }, example: EXAMPLES.templates.prd },
          },
        },
        400: requestValidationProblem('The type is not one of the six document types.', {
          path: 'param.type',
          message:
            'Invalid option: expected one of "prd"|"architecture"|"adr"|"rfc"|"runbook"|"guide"',
        }),
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
      },
    }),
    requireScope('docs:read'),
    validator('param', templateParameters, onInvalid('param')),
    async (c) => {
      const template = templateOf(c.req.valid('param').type, {
        actor: c.get('principal').name,
        today: today(),
      })
      const bytes = new TextEncoder().encode(template)
      // Built through Hono so headers set by earlier middleware, such as X-Request-Id, travel with the answer.
      return c.body(template, 200, {
        'Content-Type': CONTENT_TYPE,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  return routes
}
