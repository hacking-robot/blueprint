import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { type ContentWithResolver, describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import {
  type AssetDownload,
  type AssetUploadFile,
  assetEtagOf,
  assetListSchema,
  assetName,
  assetReplaceBodyLimit,
  assetServingOf,
  assetUploadBodyLimit,
  assetVersionListSchema,
  listAssetsQueryShowing,
  listAssetVersionsQuery,
  MAX_ASSETS_PER_UPLOAD,
  renameAssetRequest,
  restoreAssetRequest,
  singleAssetSchema,
  uploadedAssetsSchema,
} from '../domain/assets'
import { hasScope, type Principal } from '../domain/auth/principal'
import { revisionParameter } from '../domain/documents'
import type { AppEnv } from '../domain/http'
import { type ProblemIssue, problems } from '../domain/problems'
import type { AssetService } from '../services/asset/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  assetServerProblems,
  authenticationProblemsFor,
  BAD_UUID_ISSUE,
  badUuidProblem,
  bodyProblemsFor,
  EXAMPLES,
  forbiddenForDeletedListing,
  jsonContent,
  namedExample,
  notFoundProblem,
  notFoundProblems,
  problemExamples,
  problemResponseDocument,
  requestExample,
  requestValidationProblem,
  serverProblems,
  unauthenticatedProblem,
  unsupportedMediaTypeProblem,
} from './openapi'
import {
  bodyWithin,
  isMultipart,
  jsonOnly,
  jsonOrMultipart,
  onInvalid,
  sentOnce,
} from './validation'

const CACHE_CONTROL = 'private, no-cache'
const SANDBOX = "sandbox; default-src 'none'"
const ASSET_UPLOAD_MEDIA_TYPE =
  'Upload assets as multipart/form-data with one or more file parts named file or files.'
const ASSET_PATCH_MEDIA_TYPES =
  'Send multipart/form-data with a file part to replace the asset, or application/json with { "name": "..." } to rename it.'
/** Maximum JSON body size for an asset rename (`PATCH` with `application/json`). */
const RENAME_JSON_LIMIT = 64 * 1024

const needsRead = 'A service client needs the docs:read scope to call this.'
const needsAssetWrite = 'A service client needs the assets:write scope to call this.'
const needsDelete = 'A service client needs the docs:delete scope to call this.'

const documentParameters = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.document.id),
})

const assetParameters = documentParameters.extend({
  name: requestExample(assetName, EXAMPLES.asset.name),
})

const assetVersionParameters = assetParameters.extend({
  n: requestExample(revisionParameter, EXAMPLES.assetVersion.version),
})

const restoreParameters = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.asset.id),
})

const listQuery = listAssetsQueryShowing(EXAMPLES.assetsList.request)

const versionsQuery = z.strictObject({
  limit: requestExample(listAssetVersionsQuery.shape.limit, EXAMPLES.assetVersions.request.limit),
  cursor: requestExample(
    listAssetVersionsQuery.shape.cursor,
    EXAMPLES.assetVersions.request.cursor,
  ),
})

const renameBody = requestExample(renameAssetRequest, EXAMPLES.renameAsset.request)
const restoreBody = requestExample(restoreAssetRequest, EXAMPLES.restoreAsset.request)

const uploadMultipart: ContentWithResolver['multipart/form-data'] = {
  schema: {
    type: 'object',
    properties: {
      files: {
        type: 'array',
        items: { type: 'string', format: 'binary' },
        description: `One or more files to upload (at most ${MAX_ASSETS_PER_UPLOAD} per request). Parts may be named files or file.`,
      },
    },
    required: ['files'],
  },
  example: EXAMPLES.uploadAssets.multipart,
}

const replaceMultipart: ContentWithResolver['multipart/form-data'] = {
  schema: {
    type: 'object',
    required: ['file'],
    properties: {
      file: {
        type: 'string',
        format: 'binary',
        description: 'The replacement file bytes. Creates a new asset version unless identical.',
      },
    },
  },
  example: EXAMPLES.replaceAsset.multipart,
}

function ifMatchAsset(example: string) {
  return {
    name: 'If-Match',
    in: 'header' as const,
    required: false,
    description:
      'The ETag of the asset version the client read, `"<asset_id>-v<version>"`, or `*`. Without it the write is unconditional; a mismatch returns 412.',
    schema: { type: 'string' as const, examples: [example] },
  }
}

const staleAssetVersion = problemResponseDocument(
  412,
  'If-Match does not hold the ETag of the current asset version. Read the asset again and send its current ETag.',
  { example: { ...problemExamples.staleAsset } },
)
const noDocument = notFoundProblem(
  'document',
  'No document that is not deleted has this identifier.',
)
const noLiveAsset =
  'No document that is not deleted has this identifier, or it has no live asset with this name.'
const noAsset = notFoundProblems(noLiveAsset, 'document', 'asset')
const noAssetVersion = notFoundProblems(
  'No document that is not deleted has this identifier, it has no live asset with this name, or the asset has no version with this number.',
  'document',
  'asset',
  'version',
)

/** The 422 of an upload: files the service refuses. An example per reason. */
const refusedUpload = problemResponseDocument(
  422,
  'One or more files have a disallowed type, by their extension or by their bytes (an executable, a script, HTML), or bytes of no type the service recognises.',
  {
    examples: {
      disallowedExtension: namedExample('A file has a disallowed extension.', {
        ...problemExamples.refusedAssetFile,
      }),
      refusedScript: namedExample('The bytes of a file are an executable script.', {
        ...problemExamples.refusedScript,
      }),
      unrecognisedBytes: namedExample(
        'The bytes of a file are of no type the service recognises.',
        { ...problemExamples.unrecognisedBytes },
      ),
    },
  },
)
/** The 422 of a change of an asset: its bytes, or its new name. An example per reason. */
const refusedAssetChange = problemResponseDocument(
  422,
  'The replacement bytes have a disallowed or unrecognised type, or the new name is incompatible with the asset type.',
  {
    examples: {
      refusedBytes: namedExample('The replacement bytes are refused.', {
        ...problemExamples.refusedAssetBytes,
      }),
      refusedName: namedExample('The new name is refused.', {
        ...problemExamples.refusedAssetName,
      }),
    },
  },
)
/** The 422 of a restoring: the name it names is refused. */
const refusedRestoredName = problemResponseDocument(
  422,
  'The replacement name is incompatible with the asset type.',
  { example: { ...problemExamples.refusedAssetName } },
)
const assetBodyProblems = bodyProblemsFor(
  BAD_UUID_ISSUE,
  'The path or the body does not match the schema.',
)
/** The 400 of a change of an asset, which reads a file or a new name. */
const assetChange400 = requestValidationProblem(
  'The path or the body does not match the schema: the identifier is not a UUID, the name is not one an asset may have, the multipart form is not one the route reads (no file part, a part of another name, text where a file is expected, a file sent twice), or the JSON is not a new name.',
  BAD_UUID_ISSUE,
)

const maySeeDeletedAssets: MiddlewareHandler<AppEnv> = async (c, next) => {
  const params = new URL(c.req.url).searchParams
  const asksDeleted =
    params.getAll('include_deleted').includes('true') ||
    params.getAll('only_deleted').includes('true')
  if (!asksDeleted) return await next()
  const principal: Principal = c.get('principal')
  if (!hasScope(principal, 'docs:delete')) {
    throw problems.forbidden('docs:delete', principal.kind === 'human' ? [] : principal.scopes)
  }
  await next()
}

async function readMultipartForm(request: Request) {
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
 * The filename of a part. Bun gives a part whose filename is empty a `File`
 * whose `name` is `undefined`, where the DOM says `""`; read as empty, so that
 * the answer names the fault and not the word `undefined` (the second review
 * of R1.12).
 */
function fileNameOf(file: File): string {
  return typeof file.name === 'string' ? file.name : ''
}

async function filesInUpload(c: Context<AppEnv>, assetBytes: number): Promise<AssetUploadFile[]> {
  const form = await readMultipartForm(c.req.raw)
  const files: File[] = []
  const issues: ProblemIssue[] = []
  for (const [partName, value] of form.entries()) {
    if (partName !== 'file' && partName !== 'files') {
      issues.push({
        path: `body.${partName}`,
        message:
          'is not a part the service reads. Send uploaded files in parts named file or files',
      })
      continue
    }
    if (!(value instanceof File)) {
      issues.push({ path: `body.${partName}`, message: 'must be a file, not text' })
      continue
    }
    files.push(value)
  }
  if (issues.length > 0) throw problems.requestValidation(issues)
  if (files.length === 0) {
    throw problems.requestValidation([
      {
        path: 'body.files',
        message: 'is missing. Send at least one file in a part named file or files',
      },
    ])
  }
  if (files.length > MAX_ASSETS_PER_UPLOAD) {
    throw problems.requestValidation([
      {
        path: 'body.files',
        message: `contains ${files.length} files, and a single upload may carry at most ${MAX_ASSETS_PER_UPLOAD} files`,
      },
    ])
  }

  const seenNames = new Set<string>()
  for (const [index, file] of files.entries()) {
    const path = files.length === 1 ? 'body.file' : `body.files.${index}`
    const name = fileNameOf(file)
    const parsedName = assetName.safeParse(name)
    if (!parsedName.success) {
      for (const issue of parsedName.error.issues) {
        issues.push({ path, message: `"${name}" ${issue.message}` })
      }
      continue
    }
    if (seenNames.has(name)) {
      issues.push({
        path,
        message: `"${name}" was sent more than once in the same upload. Send each asset name once`,
      })
      continue
    }
    seenNames.add(name)
  }
  if (issues.length > 0) throw problems.requestValidation(issues)

  const out: AssetUploadFile[] = []
  for (const file of files) {
    const name = fileNameOf(file)
    if (file.size > assetBytes) {
      throw problems.payloadTooLarge(
        `The asset "${name}" is ${file.size} bytes, and an asset may be at most ${assetBytes} bytes`,
      )
    }
    out.push({ name, content: new Uint8Array(await file.arrayBuffer()) })
  }
  return out
}

async function fileInReplace(
  c: Context<AppEnv>,
  name: string,
  assetBytes: number,
): Promise<Uint8Array> {
  const form = await readMultipartForm(c.req.raw)
  const sent: (string | File)[] = []
  for (const [partName, value] of form.entries()) {
    if (partName !== 'file') {
      throw problems.requestValidation([
        {
          path: `body.${partName}`,
          message:
            'is not a part the service reads. Send the replacement file as a part named file',
        },
      ])
    }
    sent.push(value)
  }
  if (sent.length === 0) {
    throw problems.requestValidation([
      { path: 'body.file', message: 'is missing. Send the replacement file as a part named file' },
    ])
  }
  if (sent.length > 1) {
    throw problems.requestValidation([
      { path: 'body.file', message: `was sent ${sent.length} times. Send it once` },
    ])
  }
  const file = sent[0]
  if (!(file instanceof File)) {
    throw problems.requestValidation([{ path: 'body.file', message: 'must be a file, not text' }])
  }
  if (file.size > assetBytes) {
    throw problems.payloadTooLarge(
      `The asset "${name}" is ${file.size} bytes, and an asset may be at most ${assetBytes} bytes`,
    )
  }
  return new Uint8Array(await file.arrayBuffer())
}

function assetDownloadResponse(download: AssetDownload): Response {
  const serving = assetServingOf(download.contentType, download.name)
  return new Response(download.body, {
    status: 200,
    headers: {
      'Content-Type': serving.contentType,
      ...(serving.disposition === undefined ? {} : { 'Content-Disposition': serving.disposition }),
      'Content-Length': String(download.sizeBytes),
      ETag: assetEtagOf({ id: download.assetId, version: download.version }),
      'Cache-Control': CACHE_CONTROL,
      'Content-Security-Policy': SANDBOX,
    },
  })
}

export function assetRoutes(deps: { assets: AssetService; assetBytes: number }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  const reading = requireScope('docs:read')
  const writing = requireScope('assets:write')
  const deleting = requireScope('docs:delete')
  const uploadBodyLimit = bodyWithin(assetUploadBodyLimit(deps.assetBytes))
  const replaceMultipartLimit = bodyWithin(assetReplaceBodyLimit(deps.assetBytes))
  const renameJsonLimit = bodyWithin(RENAME_JSON_LIMIT)

  routes.get(
    '/v1/documents/:id/assets',
    describeRoute({
      summary: 'List assets of a document',
      description: `Lists the assets attached to a document with their media type, byte size, SHA-256 checksum, current version and whether the indexed current revision of the document references each asset (FR-A6). Soft-deleted assets are omitted unless a caller with the docs:delete scope sends \`include_deleted=true\` (and optionally \`only_deleted=true\`). ${needsRead}`,
      tags: ['Assets'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'Assets of the document, ordered by name.',
          content: jsonContent(assetListSchema, EXAMPLES.assetsList.answer),
        },
        400: badUuidProblem(
          'The document identifier is not a UUID, a query parameter is invalid, unknown or repeated, or only_deleted=true was sent without include_deleted=true.',
        ),
        404: noDocument,
        401: unauthenticatedProblem,
        403: forbiddenForDeletedListing(
          'The caller is a service client without the `docs:read` scope, or requested deleted assets (`include_deleted=true` / `only_deleted=true`) without the `docs:delete` scope.',
        ),
        ...serverProblems,
      },
    }),
    reading,
    maySeeDeletedAssets,
    validator('param', documentParameters, onInvalid('param')),
    sentOnce([]),
    validator('query', listQuery, onInvalid('query')),
    async (c) => {
      const list = await deps.assets.list(c.req.valid('param').id, c.req.valid('query'))
      if (list === undefined) throw problems.notFound('document')
      return c.json(list, 200, { 'Cache-Control': CACHE_CONTROL })
    },
  )

  routes.post(
    '/v1/documents/:id/assets',
    describeRoute({
      summary: 'Upload one or more assets to a document',
      description: `Uploads one or more files attached to a document as multipart/form-data (FR-A1, FR-A2). Each file's media type is detected from its bytes, never from the client's Content-Type header; executables, scripts and HTML/XHTML are refused (422), and each file must be at most MAX_ASSET_BYTES (25 MiB by default). Asset names come from each part's filename and must be unique among live assets of the document (409 if taken; use PATCH to replace an existing asset). ${needsAssetWrite}`,
      tags: ['Assets'],
      security: anyCredentials,
      requestBody: {
        required: true,
        description: 'One or more uploaded files in parts named file or files.',
        content: { 'multipart/form-data': uploadMultipart },
      },
      responses: {
        201: {
          description: 'The newly created assets at version 1.',
          content: jsonContent(uploadedAssetsSchema, EXAMPLES.uploadAssets.answer),
        },
        400: badUuidProblem(
          `The identifier in the path is not a UUID, or the multipart form is not one the route reads: no file part, a part of a name the route does not read, text where a file is expected, a file name that is not a valid asset name, a file name sent twice, or more than ${MAX_ASSETS_PER_UPLOAD} files.`,
        ),
        404: noDocument,
        409: problemResponseDocument(
          409,
          'A live asset on this document already has one of the uploaded names.',
          { example: { ...problemExamples.assetNameTaken } },
        ),
        413: problemResponseDocument(
          413,
          'An uploaded file exceeds MAX_ASSET_BYTES, or the multipart request body exceeds the upload body limit.',
        ),
        415: unsupportedMediaTypeProblem(ASSET_UPLOAD_MEDIA_TYPE),
        422: refusedUpload,
        ...authenticationProblemsFor('assets:write'),
        ...assetServerProblems,
      },
    }),
    writing,
    uploadBodyLimit,
    validator('param', documentParameters, onInvalid('param')),
    async (c) => {
      if (!isMultipart(c)) throw problems.unsupportedMediaType(ASSET_UPLOAD_MEDIA_TYPE)
      const documentId = c.req.valid('param').id
      const files = await filesInUpload(c, deps.assetBytes)
      const result = await deps.assets.upload(
        documentId,
        files,
        c.get('principal'),
        c.get('requestId'),
      )
      const first = result.assets[0]
      // The document's own id, whatever case the caller wrote it in, as the document routes give it (the second review of R1.12).
      const owner = first?.document_id ?? documentId
      const location =
        result.assets.length === 1 && first !== undefined
          ? `/v1/documents/${owner}/assets/${first.name}`
          : `/v1/documents/${owner}/assets`
      return c.json(result, 201, {
        Location: location,
        ...(result.assets.length === 1 && first !== undefined
          ? { ETag: assetEtagOf({ id: first.id, version: first.current_version }) }
          : {}),
      })
    },
  )

  routes.get(
    '/v1/documents/:id/assets/:name',
    describeRoute({
      summary: 'Download the current version of an asset',
      description: `Streams the stored bytes of the current version of a live asset (FR-A3). Carries the detected Content-Type, Content-Length, ETag, Cache-Control: private, no-cache, X-Content-Type-Options: nosniff and Content-Security-Policy: sandbox; default-src 'none'. Only safe raster images and plain text/data formats are served inline; active content such as SVG and all other formats are served as an attachment. ${needsRead}`,
      tags: ['Assets'],
      security: anyCredentials,
      responses: {
        200: {
          description:
            'The stored asset bytes. Active content such as SVG carries Content-Disposition: attachment.',
          content: {
            'image/svg+xml': { schema: { type: 'string' }, example: EXAMPLES.assetContent },
          },
        },
        400: badUuidProblem('The document identifier is not a UUID, or the asset name is invalid.'),
        404: noAsset,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
      },
    }),
    reading,
    validator('param', assetParameters, onInvalid('param')),
    async (c) => {
      const { id, name } = c.req.valid('param')
      const found = await deps.assets.download(id, name)
      if ('missing' in found) throw problems.notFound(found.missing)
      return assetDownloadResponse(found.value)
    },
  )

  routes.patch(
    '/v1/documents/:id/assets/:name',
    describeRoute({
      summary: 'Replace or rename an asset',
      description: `Replaces a live asset's content when sent as multipart/form-data (creating a new asset version unless the bytes and type are unchanged, FR-A4), or renames the asset within its document when sent as application/json with \`{ "name": "..." }\` (without creating a new version). Honours \`If-Match\` on the asset's ETag. ${needsAssetWrite}`,
      tags: ['Assets'],
      security: anyCredentials,
      parameters: [ifMatchAsset(EXAMPLES.renameAsset.ifMatch)],
      requestBody: {
        required: true,
        description:
          'Send application/json with a new name to rename, or multipart/form-data with a file part to upload a new version.',
        content: {
          ...jsonContent(renameBody),
          'multipart/form-data': replaceMultipart,
        },
      },
      responses: {
        200: {
          description: 'The updated or renamed asset.',
          content: jsonContent(singleAssetSchema, { asset: EXAMPLES.renameAsset.after }),
        },
        400: assetChange400,
        404: noAsset,
        409: problemResponseDocument(
          409,
          'Another live asset on this document already has the target name.',
          { example: { ...problemExamples.assetNameTaken } },
        ),
        412: staleAssetVersion,
        413: problemResponseDocument(
          413,
          'The replacement file or request body exceeds its limit.',
        ),
        415: unsupportedMediaTypeProblem(ASSET_PATCH_MEDIA_TYPES),
        422: refusedAssetChange,
        ...authenticationProblemsFor('assets:write'),
        ...assetServerProblems,
      },
    }),
    writing,
    jsonOrMultipart(ASSET_PATCH_MEDIA_TYPES),
    async (c, next) => (isMultipart(c) ? replaceMultipartLimit(c, next) : renameJsonLimit(c, next)),
    validator('param', assetParameters, onInvalid('param')),
    async (c, next) => {
      if (!isMultipart(c)) return await next()
      const { id, name } = c.req.valid('param')
      const content = await fileInReplace(c, name, deps.assetBytes)
      const result = await deps.assets.replace(
        id,
        name,
        content,
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return c.json(result, 200, {
        ETag: assetEtagOf({ id: result.asset.id, version: result.asset.current_version }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
    validator('json', renameBody, onInvalid('json')),
    async (c) => {
      const { id, name } = c.req.valid('param')
      const { name: newName } = c.req.valid('json')
      const result = await deps.assets.rename(
        id,
        name,
        newName,
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return c.json(result, 200, {
        Location: `/v1/documents/${result.asset.document_id}/assets/${result.asset.name}`,
        ETag: assetEtagOf({ id: result.asset.id, version: result.asset.current_version }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  routes.delete(
    '/v1/documents/:id/assets/:name',
    describeRoute({
      summary: 'Delete an asset',
      description: `Soft-deletes a live asset (FR-A5). The asset leaves lists and stops resolving in links immediately while its row and versions stay restorable during retention (30 days by default). Its name becomes free for a new upload. Honours \`If-Match\` on the asset's ETag. ${needsDelete}`,
      tags: ['Assets'],
      security: anyCredentials,
      parameters: [ifMatchAsset(EXAMPLES.deleteAsset.ifMatch)],
      responses: {
        204: { description: 'The asset is deleted. There is no body.' },
        400: badUuidProblem('The document identifier is not a UUID, or the asset name is invalid.'),
        404: noAsset,
        412: staleAssetVersion,
        ...authenticationProblemsFor('docs:delete'),
        ...serverProblems,
      },
    }),
    deleting,
    validator('param', assetParameters, onInvalid('param')),
    async (c) => {
      const { id, name } = c.req.valid('param')
      await deps.assets.delete(
        id,
        name,
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return c.body(null, 204)
    },
  )

  routes.get(
    '/v1/documents/:id/assets/:name/versions',
    describeRoute({
      summary: 'List versions of an asset',
      description: `Lists the immutable versions of a live asset, newest first, with keyset pagination (FR-A4). Each version records its number, detected media type, size, SHA-256 checksum, author and timestamp. ${needsRead}`,
      tags: ['Assets'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'One page of asset versions, newest first.',
          content: jsonContent(assetVersionListSchema, EXAMPLES.assetVersions.list),
        },
        400: problemResponseDocument(
          400,
          'The document identifier is not a UUID, the asset name is invalid, or a query parameter or cursor is invalid.',
        ),
        404: noAsset,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
      },
    }),
    reading,
    validator('param', assetParameters, onInvalid('param')),
    sentOnce([]),
    validator('query', versionsQuery, onInvalid('query')),
    async (c) => {
      const { id, name } = c.req.valid('param')
      const { limit, cursor } = c.req.valid('query')
      const found = await deps.assets.versions(id, name, {
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      })
      if ('missing' in found) throw problems.notFound(found.missing)
      return c.json(found.value, 200, {
        ETag: assetEtagOf({ id: found.value.asset_id, version: found.value.current_version }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  routes.get(
    '/v1/documents/:id/assets/:name/versions/:n',
    describeRoute({
      summary: 'Download a specific version of an asset',
      description: `Streams the stored bytes of version \`n\` of a live asset with the download and sandboxing headers of FR-A3 (FR-A4). ${needsRead}`,
      tags: ['Assets'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The stored bytes of that asset version.',
          content: {
            'image/svg+xml': { schema: { type: 'string' }, example: EXAMPLES.assetContent },
          },
        },
        400: badUuidProblem(
          'The document identifier is not a UUID, the asset name is invalid, or the version number is not a positive integer.',
        ),
        404: noAssetVersion,
        ...authenticationProblemsFor('docs:read'),
        ...serverProblems,
      },
    }),
    reading,
    validator('param', assetVersionParameters, onInvalid('param')),
    async (c) => {
      const { id, name, n } = c.req.valid('param')
      const found = await deps.assets.downloadVersion(id, name, n)
      if ('missing' in found) throw problems.notFound(found.missing)
      return assetDownloadResponse(found.value)
    },
  )

  routes.post(
    '/v1/assets/:id/restore',
    describeRoute({
      summary: 'Restore a deleted asset',
      description: `Brings a soft-deleted asset back by its immutable id during retention (FR-A5). Refused with 409 when retention has passed, when the parent document is deleted, or when a live asset has taken its name — unless the optional JSON body supplies another free \`name\` compatible with its content type. Honours \`If-Match\` on the asset's ETag. ${needsDelete}`,
      tags: ['Assets'],
      security: anyCredentials,
      parameters: [ifMatchAsset(EXAMPLES.restoreAsset.ifMatch)],
      requestBody: {
        required: false,
        description:
          'Optional replacement name when a live asset has taken the deleted asset’s original name. Omit the body to restore at its original name.',
        content: jsonContent(restoreBody),
      },
      responses: {
        200: {
          description: 'The restored asset.',
          content: jsonContent(singleAssetSchema, { asset: EXAMPLES.restoreAsset.after }),
        },
        ...assetBodyProblems,
        404: notFoundProblem('asset', 'No asset has this identifier.'),
        409: problemResponseDocument(
          409,
          'Retention has passed, the owning document is deleted, or a live asset already has this name.',
          {
            examples: {
              nameTaken: namedExample('A live asset already has this name.', {
                ...problemExamples.restoreAssetNameTaken,
              }),
              retentionOver: namedExample('The retention has passed.', {
                ...problemExamples.assetRetentionOver,
              }),
              documentDeleted: namedExample('The document that owns the asset is deleted.', {
                ...problemExamples.assetOfDeletedDocument,
              }),
            },
          },
        ),
        412: staleAssetVersion,
        422: refusedRestoredName,
        ...authenticationProblemsFor('docs:delete'),
        ...serverProblems,
      },
    }),
    deleting,
    validator('param', restoreParameters, onInvalid('param')),
    async (c, next) => {
      if (c.req.raw.body !== null) return await next()
      const found = await deps.assets.restore(
        c.req.valid('param').id,
        {},
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return c.json(found, 200, {
        Location: `/v1/documents/${found.asset.document_id}/assets/${found.asset.name}`,
        ETag: assetEtagOf({ id: found.asset.id, version: found.asset.current_version }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
    jsonOnly(),
    validator('json', restoreBody, onInvalid('json')),
    async (c) => {
      const { name } = c.req.valid('json')
      const found = await deps.assets.restore(
        c.req.valid('param').id,
        name === undefined ? {} : { name },
        c.get('principal'),
        c.get('requestId'),
        c.req.header('If-Match'),
      )
      return c.json(found, 200, {
        Location: `/v1/documents/${found.asset.document_id}/assets/${found.asset.name}`,
        ETag: assetEtagOf({ id: found.asset.id, version: found.asset.current_version }),
        'Cache-Control': CACHE_CONTROL,
      })
    },
  )

  return routes
}
