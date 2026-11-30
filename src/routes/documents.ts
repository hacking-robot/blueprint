import { type Context, Hono } from 'hono'
import { type ContentWithResolver, describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import {
  type CreatedDocument,
  createDocumentRequest,
  createdDocumentSchema,
  documentReference,
  documentSchema,
  etagOf,
  faultsOfNewDocument,
  fileOf,
  type NewDocument,
  resolvedDocumentSchema,
  servingOf,
} from '../domain/documents'
import type { AppEnv } from '../domain/http'
import { problems } from '../domain/problems'
import type { DocumentService } from '../services/document/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblems,
  bodyProblems,
  EXAMPLES,
  internalProblem,
  jsonContent,
  problemResponseDocument,
  requestExample,
} from './openapi'
import { isMultipart, jsonOrMultipart, onInvalid } from './validation'

const singleDocumentSchema = z.object({ document: documentSchema }).meta({ ref: 'SingleDocument' })

// The examples of the parameters travel with their schemas, which become the parameters' `schema` in the reference.
const documentParameters = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.document.id),
})
const referenceQuery = z.strictObject({
  reference: requestExample(documentReference, EXAMPLES.reference),
})
// The examples of the requests travel with their schemas too (D-02).
const createBody = requestExample(createDocumentRequest, EXAMPLES.createDocument.request)

/** The multipart form of the create request, described by hand: a validator would describe the JSON body in its place. */
const multipartRequest: ContentWithResolver['multipart/form-data'] = {
  schema: {
    type: 'object',
    required: ['path', 'file'],
    properties: {
      path: { type: 'string', description: 'Where the document lives, as in the JSON body.' },
      file: { type: 'string', format: 'binary', description: 'The file, as it is.' },
      header: {
        type: 'string',
        description:
          'The header of a document whose file is not Markdown, as JSON text. A Markdown document sends none: its header is in its file.',
      },
    },
  },
  example: EXAMPLES.createDocument.multipart,
}

const needsWrite = 'A service client needs the docs:write scope to call this.'
const needsRead = 'A service client needs the docs:read scope to call this.'
/** A document, whichever way it is served, is revalidated with the service before a cache reuses it. */
const CACHE_CONTROL = 'private, no-cache'
/** User content is served with a sandboxing policy, whatever its type (architecture.md, section 10). */
const SANDBOX = "sandbox; default-src 'none'"

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

/** The parts of a multipart body. One the parser cannot read is a fault of the request, not of the service. */
async function multipartFormOf(request: Request) {
  try {
    return await request.formData()
  } catch {
    throw problems.requestValidation([
      {
        path: 'body',
        message:
          'could not be read as multipart/form-data. Every line of a multipart body ends with a carriage return and a line feed',
      },
    ])
  }
}

/**
 * The document in a multipart request (FR-D1, FR-D7): a part named `path`,
 * one named `file`, and `header` for a document whose file holds none. A
 * part of any other name is refused, as an unknown key of a JSON body is.
 * The issues are named as the JSON form names them, so that a client reads
 * the same answer whichever way it sent the document.
 */
async function documentInMultipart(c: Context<AppEnv>): Promise<NewDocument> {
  const form = await multipartFormOf(c.req.raw)
  const parts = new Map<string, (string | File)[]>()
  for (const [name, value] of form.entries()) {
    parts.set(name, [...(parts.get(name) ?? []), value])
  }
  function refuse(path: string, message: string): never {
    throw problems.requestValidation([{ path, message }])
  }
  const names: readonly string[] = ['path', 'file', 'header']
  for (const name of parts.keys()) {
    if (!names.includes(name)) {
      refuse(
        `body.${name}`,
        `is not a part the service reads. Send path and file, and header for a document whose file is not Markdown`,
      )
    }
  }
  const one = (name: 'path' | 'file' | 'header'): string | File | undefined => {
    const found = parts.get(name) ?? []
    if (found.length > 1) refuse(`body.${name}`, `was sent ${found.length} times. Send it once`)
    return found[0]
  }
  const text = (name: 'path' | 'header'): string | undefined => {
    const value = one(name)
    if (value instanceof File) refuse(`body.${name}`, 'must be text, not a file')
    return value
  }

  const path = text('path')
  if (path === undefined)
    refuse('body.path', 'is missing. Send the path of the document as a part named path')
  const file = one('file')
  if (file === undefined)
    refuse('body.file', 'is missing. Send the file of the document as a part named file')
  const headerText = text('header')
  let header: unknown
  if (headerText !== undefined) {
    try {
      header = JSON.parse(headerText)
    } catch {
      refuse('body.header', 'is not JSON. Send the header of the document as JSON text')
    }
  }
  const faults = faultsOfNewDocument(path, { header: headerText !== undefined, binary: true })
  if (faults.length > 0) throw problems.requestValidation(faults)
  return {
    path,
    content: file instanceof File ? new Uint8Array(await file.arrayBuffer()) : encode(file),
    ...(headerText === undefined ? {} : { header }),
  }
}

export function documentRoutes(deps: { documents: DocumentService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  // Reading a document goes with reading a collection, and creating one is a write. Each check is given to its route on its own (D-14).
  const reading = requireScope('docs:read')
  const writing = requireScope('docs:write')

  /** The answer of the creation: the document and its warnings, where the document is, and the revision the answer describes. */
  const created = (c: Context<AppEnv>, result: CreatedDocument) =>
    c.json(result, 201, {
      Location: `/v1/documents/${result.document.id}`,
      ETag: etagOf(result.document),
    })

  routes.post(
    '/v1/documents',
    describeRoute({
      summary: 'Create a document',
      description: `Creates a document at a path no document that is not deleted has, in the collection the path names. A Markdown document is its whole file, header included; the service validates the header, writes the fields it owns into it, and stores that. A document of another file type is given its header as JSON, and its file is stored as it is. Either can be sent as JSON, when the file is text, or as multipart/form-data. The collection must exist and must not be archived. The answer carries the document with the header as it is stored, and a warning for each document its header refers to that does not exist. ${needsWrite}`,
      tags: ['Documents'],
      security: anyCredentials,
      requestBody: {
        required: true,
        description: 'The path, the file, and the header when the file holds none.',
        content: {
          ...jsonContent(createBody),
          'multipart/form-data': multipartRequest,
        },
      },
      responses: {
        201: {
          description:
            'The document, at /v1/documents/{id} in the Location header. Its first revision.',
          content: jsonContent(createdDocumentSchema, {
            document: EXAMPLES.document,
            warnings: [EXAMPLES.createDocument.warning],
          }),
        },
        400: bodyProblems[400],
        415: problemResponseDocument(
          'The body was sent in a media type the route does not read. A document is sent as JSON, or as multipart/form-data.',
        ),
        ...authenticationProblems,
        409: problemResponseDocument(
          'A document that is not deleted has the path, or a document has the id the header chose.',
        ),
        413: problemResponseDocument('The document, or the request body, is over its limit.'),
        422: problemResponseDocument(
          'The header is refused, with one issue per field and its place in the file; or the bytes of the file are not those of its type.',
        ),
        500: internalProblem,
      },
    }),
    writing,
    jsonOrMultipart(),
    // A document sent as multipart is read here. JSON goes on to the validator and the handler.
    async (c, next) => {
      if (!isMultipart(c)) return await next()
      const document = await deps.documents.create(
        await documentInMultipart(c),
        c.get('principal'),
        c.get('requestId'),
      )
      return created(c, document)
    },
    validator('json', createBody, onInvalid('json')),
    async (c) => {
      const body = c.req.valid('json')
      const faults = faultsOfNewDocument(body.path, {
        header: body.header !== undefined,
        binary: false,
      })
      if (faults.length > 0) throw problems.requestValidation(faults)
      const document = await deps.documents.create(
        {
          path: body.path,
          content: encode(body.content),
          ...(body.header === undefined ? {} : { header: body.header }),
        },
        c.get('principal'),
        c.get('requestId'),
      )
      return created(c, document)
    },
  )

  routes.get(
    '/v1/documents/:id',
    describeRoute({
      summary: 'Read a document',
      description: `The metadata of a document: where it lives, its revision, its checksum and its index state, and its effective header, which is what was sent with the defaults applied and the fields the service owns set. The header names the collection by its address. The content is another read. ${needsRead}`,
      tags: ['Documents'],
      security: anyCredentials,
      responses: {
        200: {
          // In code: the page renders a description as Markdown, and would take <id> for a tag.
          description: 'The document. Its ETag is `"<id>-r<revision>"`.',
          content: jsonContent(singleDocumentSchema, { document: EXAMPLES.document }),
        },
        400: problemResponseDocument('The identifier is not a UUID.'),
        404: problemResponseDocument('No document has this identifier.'),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', documentParameters, onInvalid('param')),
    async (c) => {
      const document = await deps.documents.get(c.req.valid('param').id)
      if (document === undefined) throw problems.notFound('document')
      return c.json({ document }, 200, { ETag: etagOf(document), 'Cache-Control': CACHE_CONTROL })
    },
  )

  routes.get(
    '/v1/documents/:id/content',
    describeRoute({
      summary: 'Read the content of a document',
      description: `The file of the current revision, byte for byte as it is stored. For a Markdown document that is the file as it was sent, with the fields the service owns written into its header; everything after the header is untouched. Markdown and text are read in the browser. Every other type is a download, since nothing active is served inline. The answer carries the ETag of the revision. ${needsRead}`,
      tags: ['Documents'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The file. The example is the document of the examples, as the service stored it. A text type is served with its charset; another type with Content-Disposition: attachment.',
          content: {
            'text/markdown': { schema: { type: 'string' }, example: EXAMPLES.documentContent },
          },
        },
        400: problemResponseDocument('The identifier is not a UUID.'),
        404: problemResponseDocument('No document has this identifier.'),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', documentParameters, onInvalid('param')),
    async (c) => {
      const found = await deps.documents.content(c.req.valid('param').id)
      if (found === undefined) throw problems.notFound('document')
      // A document is created only at a path that names a type it may have.
      const file = fileOf(found.view.path)
      if (file === undefined) {
        throw new Error(`The document ${found.view.id} is stored at a path that names no file type`)
      }
      const serving = servingOf(file, found.view.path)
      return new Response(found.body, {
        status: 200,
        headers: {
          'Content-Type': serving.contentType,
          ...(serving.disposition === undefined
            ? {}
            : { 'Content-Disposition': serving.disposition }),
          'Content-Length': String(found.view.size_bytes),
          ETag: etagOf(found.view),
          'Cache-Control': CACHE_CONTROL,
          'Content-Security-Policy': SANDBOX,
        },
      })
    },
  )

  routes.get(
    '/v1/resolve',
    describeRoute({
      summary: 'Resolve a reference to a document',
      description: `Finds the document a reference names. A reference is the id of a document, its path, or a path it had before a move or a rename; a path may start with a slash, as a header writes it. Anything from a # on is left out, since it names a part of the document. The answer says which of the three it was. A document that is deleted is not found. ${needsRead}`,
      tags: ['Documents'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The document, and what its reference was. The Location header is where the document is read.',
          content: jsonContent(resolvedDocumentSchema, {
            document: EXAMPLES.document,
            resolved_by: 'path',
          }),
        },
        400: problemResponseDocument(
          'The reference is empty, holds a null character or half of a surrogate pair, or a parameter is not one the route reads.',
        ),
        404: problemResponseDocument(
          'No document that is not deleted has this id, this path, or had it.',
        ),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('query', referenceQuery, onInvalid('query')),
    async (c) => {
      const found = await deps.documents.resolve(c.req.valid('query').reference)
      if (found === undefined) throw problems.notFound('document')
      return c.json(found, 200, {
        Location: `/v1/documents/${found.document.id}`,
        ETag: etagOf(found.document),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  return routes
}
