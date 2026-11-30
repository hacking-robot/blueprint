import { type Context, Hono } from 'hono'
import { type ContentWithResolver, describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import {
  changeNote,
  createDocumentRequest,
  documentReference,
  documentSchema,
  etagOf,
  faultsOfNewDocument,
  fileOf,
  listVersionsQuery,
  type NewDocument,
  replaceContentRequest,
  resolvedDocumentSchema,
  revertDocumentRequest,
  revisionParameter,
  servingOf,
  updateDocumentRequest,
  versionListSchema,
  versionSchema,
  type WrittenDocument,
  writtenDocumentSchema,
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
import { isMultipart, jsonOnly, jsonOrMultipart, onInvalid } from './validation'

const singleDocumentSchema = z.object({ document: documentSchema }).meta({ ref: 'SingleDocument' })
const singleVersionSchema = z.object({ version: versionSchema }).meta({ ref: 'SingleVersion' })

// The examples of the parameters travel with their schemas, which become the parameters' `schema` in the reference.
const documentParameters = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.document.id),
})
/** A version of a document, as its path names it. */
const versionParameters = documentParameters.extend({
  n: requestExample(revisionParameter, EXAMPLES.version.revision),
})
const referenceQuery = z.strictObject({
  reference: requestExample(documentReference, EXAMPLES.reference),
})
const versionsQuery = z.strictObject({
  limit: requestExample(listVersionsQuery.shape.limit, EXAMPLES.versions.request.limit),
  cursor: requestExample(listVersionsQuery.shape.cursor, EXAMPLES.versions.request.cursor),
})
// The examples of the requests travel with their schemas too (D-02).
const createBody = requestExample(createDocumentRequest, EXAMPLES.createDocument.request)
const replaceBody = requestExample(replaceContentRequest, EXAMPLES.replaceContent.request)
const updateBody = requestExample(updateDocumentRequest, EXAMPLES.updateDocument.request)
const revertBody = requestExample(revertDocumentRequest, EXAMPLES.revert.request)

/** `If-Match`, as every write on a document takes it (FR-X3). */
function ifMatch(example: string) {
  return {
    name: 'If-Match',
    in: 'header' as const,
    required: false,
    description:
      // In code: the page renders a description as Markdown, and would take <id> for a tag.
      'The ETag of the revision the client read, `"<id>-r<revision>"`, or `*` for any revision. Without the header the write is unconditional. When the document moved on to another revision, the write is a 412.',
    schema: { type: 'string' as const, examples: [example] },
  }
}

/** The multipart form of the create request, described by hand: a validator would describe the JSON body in its place. */
const createMultipart: ContentWithResolver['multipart/form-data'] = {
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

/** The multipart form of a request that replaces the file, described by hand for the same reason. The document is known, so no path is sent. */
const replaceMultipart: ContentWithResolver['multipart/form-data'] = {
  schema: {
    type: 'object',
    required: ['file'],
    properties: {
      file: {
        type: 'string',
        format: 'binary',
        description: 'The file, as it is: the file of the new version.',
      },
      header: {
        type: 'string',
        description:
          'The header of a document whose file is not Markdown, as JSON text. A Markdown document sends none: its header is in its file.',
      },
      change_note: { type: 'string', description: 'Why the document was changed.' },
    },
  },
  example: EXAMPLES.replaceContent.multipart,
}

const needsWrite = 'A service client needs the docs:write scope to call this.'
const needsRead = 'A service client needs the docs:read scope to call this.'
/** A document, whichever way it is served, is revalidated with the service before a cache reuses it. */
const CACHE_CONTROL = 'private, no-cache'
/** User content is served with a sandboxing policy, whatever its type (architecture.md, section 10). */
const SANDBOX = "sandbox; default-src 'none'"

/** What a write answers when the caller may not do it: for its scopes, or because it is a service client and the header says approved. Only a person can approve (FR-U7). */
const forbiddenWrite = problemResponseDocument(
  'The caller is valid, but is not allowed to use this route; or it is a service client and the header sets the status to approved, which only a person can do.',
)
const noDocument = problemResponseDocument('No document that is not deleted has this identifier.')
const staleRevision = problemResponseDocument(
  'If-Match does not hold the ETag of the current revision: another write landed after the client read the document. The detail names the current revision.',
)
const refusedHeader = problemResponseDocument(
  'The header is refused, with one issue per field and its place in the file when it is in a file; or the bytes of the file are not those of its type.',
)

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
 * The parts of a multipart body, by name. A part of a name the route does not
 * read is refused, as an unknown key of a JSON body is, and so is one that is
 * sent twice. `send` says what to send instead.
 */
async function multipartParts(
  c: Context<AppEnv>,
  names: readonly string[],
  send: string,
): Promise<Map<string, string | File>> {
  const form = await multipartFormOf(c.req.raw)
  const parts = new Map<string, (string | File)[]>()
  for (const [name, value] of form.entries()) {
    parts.set(name, [...(parts.get(name) ?? []), value])
  }
  function refuse(path: string, message: string): never {
    throw problems.requestValidation([{ path, message }])
  }
  for (const name of parts.keys()) {
    if (!names.includes(name)) refuse(`body.${name}`, `is not a part the service reads. ${send}`)
  }
  const found = new Map<string, string | File>()
  for (const name of names) {
    const sent = parts.get(name) ?? []
    if (sent.length > 1) refuse(`body.${name}`, `was sent ${sent.length} times. Send it once`)
    const value = sent[0]
    if (value !== undefined) found.set(name, value)
  }
  return found
}

/** A part that must be text. */
function textPart(
  parts: ReadonlyMap<string, string | File>,
  name: 'path' | 'header' | 'change_note',
): string | undefined {
  const value = parts.get(name)
  if (value instanceof File) {
    throw problems.requestValidation([
      { path: `body.${name}`, message: 'must be text, not a file' },
    ])
  }
  return value
}

/** The header a multipart request sends beside a file that holds none, read as JSON. */
function headerPart(parts: ReadonlyMap<string, string | File>): {
  sent: boolean
  header?: unknown
} {
  const text = textPart(parts, 'header')
  if (text === undefined) return { sent: false }
  try {
    return { sent: true, header: JSON.parse(text) }
  } catch {
    throw problems.requestValidation([
      { path: 'body.header', message: 'is not JSON. Send the header of the document as JSON text' },
    ])
  }
}

/** Why the document was changed, as a multipart request sends it. */
function notePart(parts: ReadonlyMap<string, string | File>): string | undefined {
  const text = textPart(parts, 'change_note')
  if (text === undefined) return undefined
  const note = changeNote.safeParse(text)
  if (!note.success) {
    throw problems.requestValidation(
      note.error.issues.map((issue) => ({ path: 'body.change_note', message: issue.message })),
    )
  }
  return note.data
}

/**
 * The document in a multipart request (FR-D1, FR-D7): a part named `path`,
 * one named `file`, and `header` for a document whose file holds none. A
 * part of any other name is refused, as an unknown key of a JSON body is.
 * The issues are named as the JSON form names them, so that a client reads
 * the same answer whichever way it sent the document.
 */
async function documentInMultipart(c: Context<AppEnv>): Promise<NewDocument> {
  const parts = await multipartParts(
    c,
    ['path', 'file', 'header'],
    'Send path and file, and header for a document whose file is not Markdown',
  )
  const path = textPart(parts, 'path')
  if (path === undefined)
    throw problems.requestValidation([
      {
        path: 'body.path',
        message: 'is missing. Send the path of the document as a part named path',
      },
    ])
  const file = parts.get('file')
  if (file === undefined)
    throw problems.requestValidation([
      {
        path: 'body.file',
        message: 'is missing. Send the file of the document as a part named file',
      },
    ])
  const { sent, header } = headerPart(parts)
  const faults = faultsOfNewDocument(path, { header: sent, binary: true })
  if (faults.length > 0) throw problems.requestValidation(faults)
  return {
    path,
    content: file instanceof File ? new Uint8Array(await file.arrayBuffer()) : encode(file),
    ...(header === undefined ? {} : { header }),
  }
}

/**
 * The file that replaces the content of a document, in a multipart request
 * (FR-D3): a part named `file`, `header` for a document whose file holds
 * none, and `change_note`. The document is known, so no path is sent.
 */
async function replacementInMultipart(
  c: Context<AppEnv>,
  path: string,
): Promise<Parameters<DocumentService['replace']>[1]> {
  const parts = await multipartParts(
    c,
    ['file', 'header', 'change_note'],
    'Send file, and header for a document whose file is not Markdown; change_note tells why the document changed',
  )
  const file = parts.get('file')
  if (file === undefined)
    throw problems.requestValidation([
      { path: 'body.file', message: 'is missing. Send the file as a part named file' },
    ])
  const { sent, header } = headerPart(parts)
  const faults = faultsOfNewDocument(path, { header: sent, binary: true })
  if (faults.length > 0) throw problems.requestValidation(faults)
  const change_note = notePart(parts)
  return {
    content: file instanceof File ? new Uint8Array(await file.arrayBuffer()) : encode(file),
    ...(header === undefined ? {} : { header }),
    ...(change_note === undefined ? {} : { changeNote: change_note }),
  }
}

export function documentRoutes(deps: { documents: DocumentService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  // Reading a document goes with reading a collection, and creating one is a write. Each check is given to its route on its own (D-14).
  const reading = requireScope('docs:read')
  const writing = requireScope('docs:write')

  /** The answer of the creation: the document and its warnings, where the document is, and the revision the answer describes. */
  const created = (c: Context<AppEnv>, result: WrittenDocument) =>
    c.json(result, 201, {
      Location: `/v1/documents/${result.document.id}`,
      ETag: etagOf(result.document),
    })

  /** The answer of a write on a document that exists: the document as the write left it, and the revision the answer describes. */
  const written = (c: Context<AppEnv>, result: WrittenDocument) =>
    c.json(result, 200, { ETag: etagOf(result.document), 'Cache-Control': CACHE_CONTROL })

  /** The stored file of a document or of a version, served as the content route serves it. */
  const fileResponse = (
    path: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    revision: number,
    id: string,
  ) => {
    // A document is created only at a path that names a type it may have.
    const file = fileOf(path)
    if (file === undefined) {
      throw new Error(`The document ${id} is stored at a path that names no file type`)
    }
    const serving = servingOf(file, path)
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': serving.contentType,
        ...(serving.disposition === undefined
          ? {}
          : { 'Content-Disposition': serving.disposition }),
        'Content-Length': String(size),
        ETag: etagOf({ id, revision }),
        'Cache-Control': CACHE_CONTROL,
        'Content-Security-Policy': SANDBOX,
      },
    })
  }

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
          'multipart/form-data': createMultipart,
        },
      },
      responses: {
        201: {
          description:
            'The document, at /v1/documents/{id} in the Location header. Its first revision.',
          content: jsonContent(writtenDocumentSchema, {
            document: EXAMPLES.document,
            warnings: [EXAMPLES.createDocument.warning],
          }),
        },
        400: bodyProblems[400],
        415: problemResponseDocument(
          'The body was sent in a media type the route does not read. A document is sent as JSON, or as multipart/form-data.',
        ),
        ...authenticationProblems,
        // The same status as a caller without the scope, and one more reason: only a person can approve.
        403: forbiddenWrite,
        409: problemResponseDocument(
          'A document that is not deleted has the path, or a document has the id the header chose.',
        ),
        413: problemResponseDocument('The document, or the request body, is over its limit.'),
        422: refusedHeader,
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
        404: noDocument,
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

  routes.patch(
    '/v1/documents/:id',
    describeRoute({
      summary: 'Change the header of a document',
      description: `Changes fields of the header without the file being sent again. The body is a JSON merge patch of the document: \`header\` holds the fields to change, where a value replaces its field, an object merges into a block of the header, and \`null\` takes the field out so that it takes its default. For a Markdown document only the lines of the changed fields are rewritten in the file; everything else in it stays as its author wrote it, the text included. A change that changes nothing is not an error, and writes nothing. A write that makes a version makes an \`index\` job with it. \`If-Match\` is honoured (FR-X3). ${needsWrite}`,
      tags: ['Documents'],
      security: anyCredentials,
      parameters: [ifMatch(EXAMPLES.updateDocument.ifMatch)],
      requestBody: {
        required: true,
        description: 'The header fields to change, and why.',
        content: jsonContent(updateBody),
      },
      responses: {
        200: {
          description:
            'The document after the change, at a new revision unless the change changed nothing. Its ETag names the revision.',
          content: jsonContent(writtenDocumentSchema, {
            document: EXAMPLES.updateDocument.after,
            warnings: [],
          }),
        },
        ...bodyProblems,
        404: noDocument,
        ...authenticationProblems,
        // After the credentials, which describe a 403 without the reason that is approval.
        403: forbiddenWrite,
        412: staleRevision,
        422: refusedHeader,
        500: internalProblem,
      },
    }),
    writing,
    validator('param', documentParameters, onInvalid('param')),
    jsonOnly(),
    validator('json', updateBody, onInvalid('json')),
    async (c) => {
      const { header, change_note } = c.req.valid('json')
      const result = await deps.documents.patch(
        c.req.valid('param').id,
        {
          ...(header === undefined ? {} : { header }),
          ...(change_note === undefined ? {} : { changeNote: change_note }),
        },
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return written(c, result)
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
            'The file. The example is the document of the examples as the service stored it at its first revision. A text type is served with its charset; another type with Content-Disposition: attachment.',
          content: {
            'text/markdown': { schema: { type: 'string' }, example: EXAMPLES.documentContent },
          },
        },
        400: problemResponseDocument('The identifier is not a UUID.'),
        404: noDocument,
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', documentParameters, onInvalid('param')),
    async (c) => {
      const id = c.req.valid('param').id
      const found = await deps.documents.content(id)
      if (found === undefined) throw problems.notFound('document')
      return fileResponse(
        found.view.path,
        found.body,
        found.view.size_bytes,
        found.view.revision,
        id,
      )
    },
  )

  routes.put(
    '/v1/documents/:id/content',
    describeRoute({
      summary: 'Replace the content of a document',
      description: `Replaces the file of a document, which makes a new version with its author, its time, the change note, its checksum and its size (FR-D3, FR-V1). The file is sent as a creation sends it, without the path. For a Markdown document the header goes with the file; for a document of another type the header is sent again as JSON. The service compares what was sent with the current version first: a file that differs in nothing its author wrote makes no version and changes nothing (FR-V4). With \`If-Match\` holding the ETag of the revision the client read, a write that landed in between makes this one a 412 (FR-X3). A version that is made brings an \`index\` job with it. ${needsWrite}`,
      tags: ['Documents'],
      security: anyCredentials,
      parameters: [ifMatch(EXAMPLES.replaceContent.ifMatch)],
      requestBody: {
        required: true,
        description:
          'The file, the header when the file holds none, and why the document was changed.',
        content: {
          ...jsonContent(replaceBody),
          'multipart/form-data': replaceMultipart,
        },
      },
      responses: {
        200: {
          description:
            'The document after the write. Its revision is one more than before, unless the file changed nothing: then the document is the one that was already there. The warnings are those of the header.',
          content: jsonContent(writtenDocumentSchema, {
            document: EXAMPLES.replaceContent.after,
            warnings: [EXAMPLES.createDocument.warning],
          }),
        },
        ...bodyProblems,
        404: noDocument,
        ...authenticationProblems,
        403: forbiddenWrite,
        412: staleRevision,
        413: problemResponseDocument('The document, or the request body, is over its limit.'),
        415: problemResponseDocument(
          'The body was sent in a media type the route does not read. A file is sent as JSON, or as multipart/form-data.',
        ),
        422: refusedHeader,
        500: internalProblem,
      },
    }),
    writing,
    validator('param', documentParameters, onInvalid('param')),
    jsonOrMultipart(),
    // The document is read before its body is: one that is not there is a 404 whatever the body holds, and its path says which rules its file follows.
    async (c, next) => {
      const existing = await deps.documents.get(c.req.valid('param').id)
      if (existing === undefined) throw problems.notFound('document')
      c.set('document', existing)
      if (!isMultipart(c)) return await next()
      const document = await deps.documents.replace(
        existing.id,
        await replacementInMultipart(c, existing.path),
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return written(c, document)
    },
    validator('json', replaceBody, onInvalid('json')),
    async (c) => {
      const body = c.req.valid('json')
      const existing = c.get('document')
      const faults = faultsOfNewDocument(existing.path, {
        header: body.header !== undefined,
        binary: false,
      })
      if (faults.length > 0) throw problems.requestValidation(faults)
      const document = await deps.documents.replace(
        existing.id,
        {
          content: encode(body.content),
          ...(body.header === undefined ? {} : { header: body.header }),
          ...(body.change_note === undefined ? {} : { changeNote: body.change_note }),
        },
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return written(c, document)
    },
  )

  routes.get(
    '/v1/documents/:id/versions',
    describeRoute({
      summary: 'List the versions of a document',
      description: `The versions of a document, the newest first, one page of them, each with its number, its author, its time, its change note, its checksum and its size (FR-V1, FR-V2). A page holds 50 versions unless \`limit\` says otherwise, 200 at most. The answer says which revision is current, so that a list can mark it. When more versions follow, \`next_cursor\` is what to send as \`cursor\` for the page after, which starts after the last version of this one: a first page sends none. A version is one read away, with its header and with its content. ${needsRead}`,
      tags: ['Versions'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'One page of the versions. The example asks for the versions under the third, so it holds the first two.',
          content: jsonContent(versionListSchema, EXAMPLES.versions.list),
        },
        400: problemResponseDocument(
          'The identifier is not a UUID, a parameter is not one the route reads, or the cursor is not one the service gave.',
        ),
        404: noDocument,
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', documentParameters, onInvalid('param')),
    validator('query', versionsQuery, onInvalid('query')),
    async (c) => {
      const id = c.req.valid('param').id
      const { limit, cursor } = c.req.valid('query')
      const list = await deps.documents.versions(id, {
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      })
      if (list === undefined) throw problems.notFound('document')
      return c.json(list, 200, {
        ETag: etagOf({ id, revision: list.current_revision }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  routes.get(
    '/v1/documents/:id/versions/:n',
    describeRoute({
      summary: 'Read a version of a document',
      description: `One version of a document, with the header the document had at it: its number, its author, its time, its change note, the checksum and the size of its file, and the effective header (FR-V2). A version is never changed, so the same number always gives the same answer. The ETag of the answer is the one the document had at that revision. ${needsRead}`,
      tags: ['Versions'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The version. The example is the first revision of the document of the examples.',
          content: jsonContent(singleVersionSchema, { version: EXAMPLES.version }),
        },
        400: problemResponseDocument(
          'The identifier is not a UUID, or the number of the version is not a whole number of 1 or more.',
        ),
        404: problemResponseDocument(
          'No document that is not deleted has this identifier, or it has no version with this number.',
        ),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', versionParameters, onInvalid('param')),
    async (c) => {
      const { id, n } = c.req.valid('param')
      const found = await deps.documents.version(id, n)
      if ('missing' in found) throw problems.notFound(found.missing)
      return c.json({ version: found.value }, 200, {
        ETag: etagOf({ id, revision: n }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  routes.get(
    '/v1/documents/:id/versions/:n/content',
    describeRoute({
      summary: 'Read the content of a version',
      description: `The file of one version of a document, byte for byte as it is stored, with the headers of the content of the current revision: the type of the file, a download for a file that is not text, the ETag the document had at that revision. ${needsRead}`,
      tags: ['Versions'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The file of the version. The example is the first revision of the document of the examples, as the service stored it.',
          content: {
            'text/markdown': { schema: { type: 'string' }, example: EXAMPLES.documentContent },
          },
        },
        400: problemResponseDocument(
          'The identifier is not a UUID, or the number of the version is not a whole number of 1 or more.',
        ),
        404: problemResponseDocument(
          'No document that is not deleted has this identifier, or it has no version with this number.',
        ),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', versionParameters, onInvalid('param')),
    async (c) => {
      const { id, n } = c.req.valid('param')
      const found = await deps.documents.versionContent(id, n)
      if ('missing' in found) throw problems.notFound(found.missing)
      return fileResponse(found.value.path, found.value.body, found.value.version.size_bytes, n, id)
    },
  )

  routes.post(
    '/v1/documents/:id/revert',
    describeRoute({
      summary: 'Revert a document to a version',
      description: `Writes an older version again as a new one (FR-V3): the new version has the file and the header of the version named, with the fields the service owns set anew, so history is never lost. The author of the new version is the caller, and the change note can say which version it goes back to. Reverting to the current version changes nothing. A version whose header is one collection in braces, \`{ … }\`, cannot be written again, since the fields the service owns cannot be set anew in it: the answer is a 422 that says how to send the file of that version instead. As for every write, only a person may make the document approved: a service client cannot revert to a version that says approved while the document is not. \`If-Match\` is honoured. ${needsWrite}`,
      tags: ['Versions'],
      security: anyCredentials,
      parameters: [ifMatch(EXAMPLES.revert.ifMatch)],
      requestBody: {
        required: true,
        description: 'The version to write again, and why.',
        content: jsonContent(revertBody),
      },
      responses: {
        200: {
          description:
            'The document after the revert, at a new revision whose file is the one of the version named, unless that is the current version. Its ETag names the revision.',
          content: jsonContent(writtenDocumentSchema, {
            document: EXAMPLES.revert.after,
            warnings: [EXAMPLES.createDocument.warning],
          }),
        },
        ...bodyProblems,
        404: problemResponseDocument(
          'No document that is not deleted has this identifier, or it has no version with this number.',
        ),
        ...authenticationProblems,
        403: forbiddenWrite,
        412: staleRevision,
        422: refusedHeader,
        500: internalProblem,
      },
    }),
    writing,
    validator('param', documentParameters, onInvalid('param')),
    jsonOnly(),
    validator('json', revertBody, onInvalid('json')),
    async (c) => {
      const { revision, change_note } = c.req.valid('json')
      const result = await deps.documents.revert(
        c.req.valid('param').id,
        { revision, ...(change_note === undefined ? {} : { changeNote: change_note }) },
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return written(c, result)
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
