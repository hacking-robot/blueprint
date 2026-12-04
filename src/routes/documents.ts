import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { type ContentWithResolver, describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import { hasScope, type Principal } from '../domain/auth/principal'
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
  restoreDocumentRequest,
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
import { contentLinksQueryShowing, documentLinksSchema } from '../domain/links'
import {
  documentListSchema,
  folderListSchema,
  foldersMayRepeat,
  listDocumentsQueryShowing,
  listFoldersQueryShowing,
  listingMayRepeat,
} from '../domain/listing'
import { problems } from '../domain/problems'
import type { DocumentService } from '../services/document/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblemsFor,
  BAD_UUID_ISSUE,
  badUuidProblem,
  bodyProblemsFor,
  EXAMPLES,
  forbiddenForDeletedListing,
  forbiddenForScope,
  jsonContent,
  namedExample,
  notFoundProblem,
  notFoundProblems,
  problemExamples,
  problemResponseDocument,
  requestExample,
  requestValidationProblem,
  serverProblems,
  unsupportedMediaTypeProblem,
} from './openapi'
import {
  DOCUMENT_MEDIA_TYPES,
  isMultipart,
  jsonOnly,
  jsonOrMultipart,
  onInvalid,
  sentOnce,
} from './validation'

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
const contentQuery = contentLinksQueryShowing(EXAMPLES.contentLinks)
const versionsQuery = z.strictObject({
  limit: requestExample(listVersionsQuery.shape.limit, EXAMPLES.versions.request.limit),
  cursor: requestExample(listVersionsQuery.shape.cursor, EXAMPLES.versions.request.cursor),
})
// The listing and the folders take the example of every parameter from the query the domain defines, so that neither can drift from it.
const listQuery = listDocumentsQueryShowing(EXAMPLES.listing.request)
const foldersQuery = listFoldersQueryShowing(EXAMPLES.folders.request)
// The examples of the requests travel with their schemas too (D-02).
const createBody = requestExample(createDocumentRequest, EXAMPLES.createDocument.request)
const replaceBody = requestExample(replaceContentRequest, EXAMPLES.replaceContent.request)
const updateBody = requestExample(updateDocumentRequest, EXAMPLES.updateDocument.request)
const revertBody = requestExample(revertDocumentRequest, EXAMPLES.revert.request)
// The body of a restoring may be left out; an example of it still travels with its schema, for the page and for a generated client.
const restoreBody = requestExample(restoreDocumentRequest, EXAMPLES.restore.request)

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
const needsDelete = 'A service client needs the docs:delete scope to call this.'
/** A document, whichever way it is served, is revalidated with the service before a cache reuses it. */
const CACHE_CONTROL = 'private, no-cache'
/** User content is served with a sandboxing policy, whatever its type (architecture.md, section 10). */
const SANDBOX = "sandbox; default-src 'none'"

/**
 * What a write answers when the caller may not do it: for its scopes, or
 * because it is a service client and the header says approved. Only a person
 * can approve (FR-U7). The header of a change comes as JSON, so its issue has
 * no place in a file.
 */
const forbiddenWrite = forbiddenForScope(
  'docs:write',
  'The caller is a service client without the `docs:write` scope, or tried to set the status to `approved`, which only a person can do.',
  true,
)
/** The same where the file is sent: for a Markdown document, the issue of a refused approval names the place of `status` in the file. */
const forbiddenWriteOfFile = forbiddenForScope(
  'docs:write',
  'The caller is a service client without the `docs:write` scope, or tried to set the status to `approved`, which only a person can do. For a Markdown document the issue names the place of `status` in the file.',
  true,
)
const forbiddenList = forbiddenForDeletedListing(
  'The caller is a service client without the `docs:read` scope, or requested deleted documents (`include_deleted=true`) without the `docs:delete` scope.',
)
const noDocument = notFoundProblem(
  'document',
  'No document that is not deleted has this identifier.',
)
const staleRevision = problemResponseDocument(
  412,
  'If-Match does not hold the ETag of the current revision: another write landed after the client read the document. The detail names the current revision.',
)
/**
 * The 422 of a creation: the header is refused with the place of each issue
 * in the file, among them a header whose collection does not exist or is
 * archived; or the bytes of the file are not those of its type. An example
 * per reason.
 */
const refusedHeaderOfCreate = problemResponseDocument(
  422,
  'The header is refused, with one issue per field and its place in the file when it is in a file: a header whose collection does not exist, or is archived, is refused so on `collection`. Or the bytes of the file are not those of its type. An example per reason.',
  {
    examples: {
      refusedField: namedExample('A field of the header is refused.', {
        ...problemExamples.refusedHeaderInFile,
      }),
      noSuchCollection: namedExample('The header names a collection that does not exist.', {
        ...problemExamples.noSuchCollectionOfTheHeader,
      }),
      archivedCollection: namedExample('The header names a collection that is archived.', {
        ...problemExamples.archivedCollectionOfTheHeader,
      }),
      fileOfAnotherType: namedExample(
        'The bytes of the file are not those of the type its path names.',
        { ...problemExamples.fileOfAnotherType },
      ),
    },
  },
)
/**
 * The 422 of a replacement. The document stays where it is, so its header
 * must name the collection it is in: one that names another is refused as a
 * field of the header is. An example per reason.
 */
const refusedHeader = problemResponseDocument(
  422,
  'The header is refused, with one issue per field and its place in the file when it is in a file; or the bytes of the file are not those of its type. A header that names another collection than the one the document is in is refused so, since a replacement cannot move it.',
  {
    examples: {
      refusedField: namedExample('A field of the header is refused.', {
        ...problemExamples.refusedHeaderInFile,
      }),
      anotherCollection: namedExample(
        'The header names another collection than the one the document is in.',
        { ...problemExamples.anotherCollectionInFile },
      ),
      fileOfAnotherType: namedExample(
        'The bytes of the file are not those of the type its path names.',
        { ...problemExamples.fileOfAnotherType },
      ),
    },
  },
)
/**
 * The 422 of a change whose file is not sent: the header came as JSON, so an
 * issue of it has no place in a file. An example per reason.
 */
const refusedChange = problemResponseDocument(
  422,
  'The header is refused, with one issue per field and no position, since the header came as JSON; or the change sets the collection of the header to one the path does not name, which cannot be done without a path. Or the header as it is stored cannot take the change on its own, as one written as a single collection in braces may not: the answer then asks for the whole file. Or the document is moved to a path in a collection that does not exist, or in one that is archived, which takes no document.',
  {
    examples: {
      refusedField: namedExample('A field of the header sent is refused.', {
        ...problemExamples.refusedFieldOfChange,
      }),
      collectionWithoutPath: namedExample(
        'The header sets the collection to one the path of the document does not name.',
        { ...problemExamples.refusedHeaderChange },
      ),
      cannotChangeInPlace: namedExample(
        'The header as it is stored cannot take the change on its own.',
        { ...problemExamples.cannotChangeInPlace },
      ),
      noSuchCollection: namedExample('The document is moved to a collection that does not exist.', {
        ...problemExamples.noSuchCollection,
      }),
      archivedCollection: namedExample(
        'The document is moved into a collection that is archived.',
        {
          ...problemExamples.archivedCollection,
        },
      ),
    },
  },
)
/** The 422 of a revert: the version cannot be written again as it is. An example per reason. */
const refusedRevert = problemResponseDocument(
  422,
  'The version cannot be written again as it is. Its header is written as one collection in braces, `{ … }`, so the fields the service owns cannot be set anew in it; or the document has changed collection since that version, and the collection of its file cannot be changed where it stands in it. The answer says how to send the file of that version instead.',
  {
    examples: {
      inBraces: namedExample('The header of the version is written as one collection in braces.', {
        ...problemExamples.refusedRevert,
      }),
      collectionCannotChange: namedExample(
        'The collection of the version cannot be changed where it stands in its file.',
        { ...problemExamples.collectionCannotChange },
      ),
    },
  },
)
const documentTooLarge = problemResponseDocument(
  413,
  'The document, or the request body, is over its limit.',
)
const documentBodyProblems = bodyProblemsFor(
  BAD_UUID_ISSUE,
  'The path or the body does not match the schema.',
)

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

/**
 * The documents that are deleted are listed only to a caller who may delete
 * (FR-L6): who may bring one back must be able to find it. The parameter is
 * read from the URL before the query is validated, so that a caller without
 * the scope is answered about the scope, whatever else is wrong with the query.
 */
const maySeeDeleted: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!new URL(c.req.url).searchParams.getAll('include_deleted').includes('true')) {
    return await next()
  }
  const principal: Principal = c.get('principal')
  if (!hasScope(principal, 'docs:delete')) {
    throw problems.forbidden('docs:delete', principal.kind === 'human' ? [] : principal.scopes)
  }
  await next()
}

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

  // Reading a document goes with reading a collection, creating one is a write, and deleting one and bringing it back go together. Each check is given to its route on its own (D-14).
  const reading = requireScope('docs:read')
  const writing = requireScope('docs:write')
  const deleting = requireScope('docs:delete')

  /** The answer of the creation: the document and its warnings, where the document is, and the revision the answer describes. */
  const created = (c: Context<AppEnv>, result: WrittenDocument) =>
    c.json(result, 201, {
      Location: `/v1/documents/${result.document.id}`,
      ETag: etagOf(result.document),
    })

  /** The answer of a write on a document that exists: the document as the write left it, and the revision the answer describes. */
  const written = (c: Context<AppEnv>, result: WrittenDocument) =>
    c.json(result, 200, { ETag: etagOf(result.document), 'Cache-Control': CACHE_CONTROL })

  /** The answer of a restoring: the document as it is now that it is not deleted, and where it is read. */
  const restored = (c: Context<AppEnv>, result: { document: WrittenDocument['document'] }) =>
    c.json(result, 200, {
      Location: `/v1/documents/${result.document.id}`,
      ETag: etagOf(result.document),
      'Cache-Control': CACHE_CONTROL,
    })

  /** The stored file of a document or of a version, served as the content route serves it. */
  const fileResponse = (
    path: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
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
        400: requestValidationProblem('The body does not match the schema.', {
          path: 'body.path',
          message:
            'names no file inside a collection. A path is the address of a collection, then the file: applications/checkout/architecture.md',
        }),
        415: unsupportedMediaTypeProblem(
          DOCUMENT_MEDIA_TYPES,
          'The body was sent in a media type the route does not read. A document is sent as JSON, or as multipart/form-data.',
        ),
        ...authenticationProblemsFor('docs:write'),
        // The same status as a caller without the scope, and one more reason: only a person can approve.
        403: forbiddenWriteOfFile,
        409: problemResponseDocument(
          409,
          'A document that is not deleted has the path, or a document has the id the header chose.',
          {
            examples: {
              pathTaken: namedExample('The path is taken by a document that is not deleted.', {
                ...problemExamples.documentPathTaken,
              }),
              idTaken: namedExample('The id the header chose is the one of a document.', {
                ...problemExamples.idTaken,
              }),
            },
          },
        ),
        413: documentTooLarge,
        422: refusedHeaderOfCreate,
        ...serverProblems,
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

  // Both come before /v1/documents/:id. Hono gives a request to the first of the two that was registered when one has a path and the other a parameter: registered after, "folders" was read as an id (seen on 4.13.23).
  routes.get(
    '/v1/documents',
    describeRoute({
      summary: 'List documents',
      description: `The documents that meet the filters, one page of them, in the order asked for (FR-L1, FR-L3, FR-L4, FR-L6). A filter sent more than once matches a document that meets any of its values, and a document must meet every filter, with every label it names. A page holds 50 documents unless \`limit\` says otherwise, 200 at most. With \`count=true\`, the answer says how many documents the filters match. When more follow, \`next_cursor\` is what to send as \`cursor\` for the page after, in the same order: the page starts after the last document of this one, so that a walk neither repeats nor skips a document that is not written meanwhile. A document is shown as its read shows it, with its effective header. The documents that are deleted are left out, unless a caller with the docs:delete scope sends \`include_deleted=true\`: each of them then says when it was deleted in \`deleted_at\`, and \`only_deleted=true\` keeps them alone. ${needsRead}`,
      tags: ['Documents'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'One page of documents, with the count when it was asked for. The example holds the document of the examples, as a list shows it.',
          content: jsonContent(documentListSchema, EXAMPLES.listing.answer),
        },
        400: problemResponseDocument(
          400,
          'A query parameter does not match the schema, two filters disagree, or the cursor is not one the service gave for this order.',
        ),
        ...authenticationProblemsFor('docs:read'),
        403: forbiddenList,
        ...serverProblems,
      },
    }),
    reading,
    maySeeDeleted,
    sentOnce(listingMayRepeat),
    validator('query', listQuery, onInvalid('query')),
    async (c) =>
      c.json(await deps.documents.list(c.req.valid('query')), 200, {
        'Cache-Control': CACHE_CONTROL,
      }),
  )

  routes.get(
    '/v1/documents/folders',
    describeRoute({
      summary: 'List the folders of a collection',
      description: `The folders directly under a collection, or under one of its folders, each with the number of documents under it that meet the filters, those in the folders below included (FR-L7). A folder tree is loaded one level at a time from it. Without \`path\`, these are the folders of the collection; with it, those under that folder, which must be the collection or a folder under it. A folder with no document under it is not listed, and the folders are ordered by their bytes. The filters are those of the listing; a document that is deleted is not counted unless a caller with the docs:delete scope sends \`include_deleted=true\`. ${needsRead}`,
      tags: ['Documents'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The folders under the path asked for, or under the collection. The example holds the one folder of the collection of the examples that the filters leave a document in.',
          content: jsonContent(folderListSchema, EXAMPLES.folders.answer),
        },
        400: requestValidationProblem(
          'A query parameter does not match the schema, two filters disagree, or neither a collection nor a path is sent, or the path is not inside the collection.',
          {
            path: 'query',
            message:
              'names no folder. Send collection for the folders of a collection, or path for those of a folder',
          },
        ),
        ...authenticationProblemsFor('docs:read'),
        403: forbiddenList,
        ...serverProblems,
      },
    }),
    reading,
    maySeeDeleted,
    sentOnce(foldersMayRepeat),
    validator('query', foldersQuery, onInvalid('query')),
    async (c) => c.json(await deps.documents.folders(c.req.valid('query')), 200),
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
        400: badUuidProblem(),
        404: noDocument,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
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
      summary: 'Change the header of a document, or move it',
      description: `Changes a document without its file being sent again. \`header\` holds the fields of the header to change, as a JSON merge patch: a value replaces its field, an object merges into a block of the header, and \`null\` takes the field out so that it takes its default. For a Markdown document only the lines of the changed fields are rewritten in the file; everything else in it stays as its author wrote it, the text included. \`path\` moves or renames the document, which keeps its id: the path it had becomes a former path of it, which still resolves to it, until another document takes it. A move inside its collection makes no version, since nothing an author wrote changes; a move to another collection makes one, since the collection of the header follows the path. The new path must be free among the documents that are not deleted, name the same kind of file, and when it changes the collection, name one that exists and is not archived. The collection of the header cannot be set on its own: send \`path\`. A change that changes nothing is not an error, and writes nothing. A write that makes a version makes an \`index\` job with it. \`If-Match\` is honoured (FR-X3). ${needsWrite}`,
      tags: ['Documents'],
      security: anyCredentials,
      parameters: [ifMatch(EXAMPLES.updateDocument.ifMatch)],
      requestBody: {
        required: true,
        description: 'The header fields to change, where the document goes, and why.',
        content: jsonContent(updateBody),
      },
      responses: {
        200: {
          description:
            'The document after the change, at a new revision unless the change changed nothing or only moved it inside its collection. Its ETag names the revision.',
          content: jsonContent(writtenDocumentSchema, {
            document: EXAMPLES.updateDocument.after,
            warnings: [],
          }),
        },
        ...documentBodyProblems,
        404: noDocument,
        ...authenticationProblemsFor('docs:write'),
        // After the credentials, which describe a 403 without the reason that is approval.
        403: forbiddenWrite,
        409: problemResponseDocument(
          409,
          'A document that is not deleted has the path the document is moved to.',
          { example: { ...problemExamples.documentPathTaken } },
        ),
        412: staleRevision,
        413: documentTooLarge,
        422: refusedChange,
        ...serverProblems,
      },
    }),
    writing,
    validator('param', documentParameters, onInvalid('param')),
    jsonOnly(),
    validator('json', updateBody, onInvalid('json')),
    async (c) => {
      const { header, path, change_note } = c.req.valid('json')
      const result = await deps.documents.patch(
        c.req.valid('param').id,
        {
          ...(header === undefined ? {} : { header }),
          ...(path === undefined ? {} : { path }),
          ...(change_note === undefined ? {} : { changeNote: change_note }),
        },
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return written(c, result)
    },
  )

  routes.delete(
    '/v1/documents/:id',
    describeRoute({
      summary: 'Delete a document',
      description: `Deletes a document. It is a soft delete (FR-D6): from now on the document is not found, by its id, by its path or by a former path, and it leaves the lists and the search. Nothing of it is removed: its file, its versions and its former paths stay, and it can be brought back with the restore while the retention lasts, 30 days by default. Another document may take its path meanwhile. Deleting a document that is deleted already changes nothing and is not an error. \`If-Match\` is honoured, on the revision the document had. ${needsDelete}`,
      tags: ['Documents'],
      security: anyCredentials,
      parameters: [ifMatch(EXAMPLES.delete.ifMatch)],
      responses: {
        204: { description: 'The document is deleted, or was already. There is no body.' },
        400: badUuidProblem(),
        404: notFoundProblem('document', 'No document has this identifier, deleted or not.'),
        ...authenticationProblemsFor('docs:delete'),
        412: staleRevision,
        ...serverProblems,
      },
    }),
    deleting,
    validator('param', documentParameters, onInvalid('param')),
    async (c) => {
      await deps.documents.delete(
        c.req.valid('param').id,
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return c.body(null, 204)
    },
  )

  routes.post(
    '/v1/documents/:id/restore',
    describeRoute({
      summary: 'Restore a deleted document',
      description: `Brings a deleted document back (FR-D6), where it was: it is found again by its id, by its path and by the former paths it still has, and it waits for the indexer as a new document does. The body may be left out. A document that is not deleted is answered as it is, and nothing is written. After the retention, 30 days by default, the document can no longer be restored: the purge removes it then. When a document that is not deleted has taken the path since the deletion, the restoring is a 409 that names that document, unless the body names another \`path\`: it must be in the collection the document was deleted from, and name the same kind of file, and the path the document had does not become a former path of it. \`If-Match\` is honoured, on the revision the document had when it was deleted. ${needsDelete}`,
      tags: ['Documents'],
      security: anyCredentials,
      parameters: [ifMatch(EXAMPLES.restore.ifMatch)],
      requestBody: {
        required: false,
        description:
          'Another path, when the one the document had is taken. Leave the body out to bring it back where it was.',
        content: jsonContent(restoreBody),
      },
      responses: {
        200: {
          description:
            'The document, not deleted any more, at the revision it had when it was deleted. The example brings it back at another path. Its ETag names the revision.',
          content: jsonContent(singleDocumentSchema, { document: EXAMPLES.restore.after }),
        },
        ...documentBodyProblems,
        404: notFoundProblem('document', 'No document has this identifier, deleted or not.'),
        ...authenticationProblemsFor('docs:delete'),
        409: problemResponseDocument(
          409,
          'The retention is over, or a document that is not deleted has the path.',
          {
            examples: {
              pathTaken: namedExample('The path is taken by a document that is not deleted.', {
                ...problemExamples.restoreDocumentPathTaken,
              }),
              retentionOver: namedExample('The retention is over.', {
                ...problemExamples.documentRetentionOver,
              }),
            },
          },
        ),
        412: staleRevision,
        ...serverProblems,
      },
    }),
    deleting,
    validator('param', documentParameters, onInvalid('param')),
    // The body may be left out: a document that comes back where it was sends none. One that is sent is JSON.
    async (c, next) => {
      if (c.req.raw.body !== null) return await next()
      const found = await deps.documents.restore(
        c.req.valid('param').id,
        {},
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return restored(c, found)
    },
    jsonOnly(),
    validator('json', restoreBody, onInvalid('json')),
    async (c) => {
      const { path } = c.req.valid('json')
      const found = await deps.documents.restore(
        c.req.valid('param').id,
        path === undefined ? {} : { path },
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return restored(c, found)
    },
  )

  routes.get(
    '/v1/documents/:id/content',
    describeRoute({
      summary: 'Read the content of a document',
      description: `The file of the current revision (FR-D2, FR-K1). By default (\`links=original\`), the response is byte for byte as it is stored: for a Markdown document, the file as sent with the service-owned fields stamped into its header and every byte after it untouched. With \`links=resolved\`, resolved internal document and asset links in the indexed current revision are rewritten in place to absolute API URLs under \`PUBLIC_BASE_URL\` using the stored byte offsets, leaving every byte outside those URL ranges unchanged; external links, fragment links, unresolved links and links to deleted documents or assets are left as written. Markdown and text are read in the browser; every other type is a download, since nothing active is served inline. The answer carries the ETag of the revision. ${needsRead}`,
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
        400: badUuidProblem(
          'The identifier is not a UUID, `links` is neither `original` nor `resolved`, or a query parameter is unknown or repeated.',
        ),
        404: noDocument,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
      },
    }),
    reading,
    validator('param', documentParameters, onInvalid('param')),
    sentOnce([]),
    validator('query', contentQuery, onInvalid('query')),
    async (c) => {
      const id = c.req.valid('param').id
      const { links } = c.req.valid('query')
      const found = await deps.documents.content(id, links === undefined ? undefined : { links })
      if (found === undefined) throw problems.notFound('document')
      return fileResponse(found.view.path, found.body, found.sizeBytes, found.view.revision, id)
    },
  )

  routes.get(
    '/v1/documents/:id/links',
    describeRoute({
      summary: 'List the outgoing links of a document',
      description: `The outgoing references extracted from the document's current revision in file order (FR-K1, FR-K2, FR-K6): Markdown links, images, reference definitions, autolinks, wiki links and raw HTML \`src\`/\`href\` attributes. Each entry reports its raw and decoded target, target kind, fragment, byte offsets, 1-based line and column, and live resolution state (\`resolved_document_id\`, \`resolved_document_path\`, \`resolved_document_title\`, \`resolved_asset_id\`, \`resolved_asset_name\`, \`resolved_url\`). Links pointing to soft-deleted documents or assets report null resolution fields. Links are returned only when \`index_status\` is \`indexed\` and \`indexed_revision\` equals \`current_revision\`; until indexing (including re-indexing after a move or restore) completes, \`links\` is empty and \`index_status\` / \`indexed_revision\` report the current state. ${needsRead}`,
      tags: ['Derived data'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The outgoing links of the current revision, with the document indexing state and ETag.',
          content: jsonContent(documentLinksSchema, EXAMPLES.documentLinks),
        },
        400: badUuidProblem(),
        404: noDocument,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
      },
    }),
    reading,
    validator('param', documentParameters, onInvalid('param')),
    async (c) => {
      const id = c.req.valid('param').id
      const found = await deps.documents.links(id)
      if (found === undefined) throw problems.notFound('document')
      return c.json(found, 200, {
        ETag: etagOf({ id, revision: found.current_revision }),
        'Cache-Control': CACHE_CONTROL,
      })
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
        ...documentBodyProblems,
        404: noDocument,
        ...authenticationProblemsFor('docs:write'),
        403: forbiddenWriteOfFile,
        412: staleRevision,
        413: documentTooLarge,
        415: unsupportedMediaTypeProblem(
          DOCUMENT_MEDIA_TYPES,
          'The body was sent in a media type the route does not read. A file is sent as JSON, or as multipart/form-data.',
        ),
        422: refusedHeader,
        ...serverProblems,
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
          400,
          'The identifier is not a UUID, a parameter is not one the route reads, or the cursor is not one the service gave.',
        ),
        404: noDocument,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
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
        400: badUuidProblem(
          'The identifier is not a UUID, or the number of the version is not a whole number of 1 or more.',
        ),
        404: notFoundProblems(
          'No document that is not deleted has this identifier, or it has no version with this number.',
          'document',
          'version',
        ),
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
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
        400: badUuidProblem(
          'The identifier is not a UUID, or the number of the version is not a whole number of 1 or more.',
        ),
        404: notFoundProblems(
          'No document that is not deleted has this identifier, or it has no version with this number.',
          'document',
          'version',
        ),
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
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
        ...documentBodyProblems,
        404: notFoundProblems(
          'No document that is not deleted has this identifier, or it has no version with this number.',
          'document',
          'version',
        ),
        ...authenticationProblemsFor('docs:write'),
        403: forbiddenWriteOfFile,
        412: staleRevision,
        413: documentTooLarge,
        422: refusedRevert,
        ...serverProblems,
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
        400: requestValidationProblem(
          'The reference is empty, holds a null character or half of a surrogate pair, or a parameter is not one the route reads.',
          { path: 'query.reference', message: 'is empty' },
        ),
        404: notFoundProblem(
          'document',
          'No document that is not deleted has this id, this path, or had it.',
        ),
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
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
