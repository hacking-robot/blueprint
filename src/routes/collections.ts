import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import {
  collectionListSchema,
  collectionSegment,
  createCollectionRequest,
  listCollectionsQuery,
  oneCollectionSchema,
  updateCollectionRequest,
} from '../domain/collections'
import type { AppEnv } from '../domain/http'
import { problems } from '../domain/problems'
import {
  collectionKindBySegment,
  collectionSegments,
  collectionSlug,
} from '../markdown/header/schema'
import type { CollectionService } from '../services/collection/service'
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
import { jsonOnly, onInvalid } from './validation'

const SEGMENT = collectionSegments[EXAMPLES.collection.kind]
const ADDRESS = `${SEGMENT}/${EXAMPLES.collection.slug}`

// The examples of the parameters travel with their schemas, which become the parameters' `schema` in the reference.
const collectionParameters = z.object({
  kind: requestExample(collectionSegment, SEGMENT),
  slug: requestExample(collectionSlug, EXAMPLES.collection.slug),
})
const listQuery = z.strictObject({
  kind: requestExample(listCollectionsQuery.shape.kind, SEGMENT),
})
// The examples of the requests travel with their schemas too (D-02).
const createBody = requestExample(createCollectionRequest, EXAMPLES.createCollection)
const updateBody = requestExample(updateCollectionRequest, EXAMPLES.updateCollection.request)

const needsAdmin = 'A service client needs the collections:admin scope to call this.'

export function collectionRoutes(deps: { collections: CollectionService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  // Reading a collection goes with reading a document, and changing one is
  // administration. Each check is given to its route on its own (D-14).
  const reading = requireScope('docs:read')
  const administration = requireScope('collections:admin')

  routes.get(
    '/v1/collections',
    describeRoute({
      summary: 'List collections',
      description: `Every collection, archived ones included, ordered by kind and then by slug. With \`kind\`, only the collections of that kind. A kind is written as its address segment: initiatives, applications or infrastructure.`,
      tags: ['Collections'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The collections.',
          content: jsonContent(collectionListSchema, { collections: [EXAMPLES.collection] }),
        },
        400: problemResponseDocument('A query parameter does not match the schema.'),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('query', listQuery, onInvalid('query')),
    async (c) => {
      const { kind } = c.req.valid('query')
      return c.json({
        collections: await deps.collections.list({
          kind: kind === undefined ? undefined : collectionKindBySegment[kind],
        }),
      })
    },
  )

  routes.post(
    '/v1/collections',
    describeRoute({
      summary: 'Create a collection',
      description: `Creates a collection of a kind, with the slug that names it. A document lives in exactly one collection, and the path of a document starts with the address of its collection. The slug of a collection is never reused: a slug that a collection has, or that an archived one had, is refused. ${needsAdmin}`,
      tags: ['Collections'],
      security: anyCredentials,
      requestBody: {
        required: true,
        description: 'The kind, the slug and the fields of the collection.',
        content: jsonContent(createBody),
      },
      responses: {
        201: {
          description: 'The collection, at the address in the Location header.',
          content: jsonContent(oneCollectionSchema, { collection: EXAMPLES.collection }),
        },
        ...bodyProblems,
        ...authenticationProblems,
        409: problemResponseDocument(
          'A collection of this kind has the slug, or had it before it was archived.',
        ),
        500: internalProblem,
      },
    }),
    administration,
    jsonOnly(),
    validator('json', createBody, onInvalid('json')),
    async (c) => {
      const input = c.req.valid('json')
      const created = await deps.collections.create(input, c.get('principal'), c.get('requestId'))
      return c.json({ collection: created }, 201, {
        Location: `/v1/collections/${collectionSegments[created.kind]}/${created.slug}`,
      })
    },
  )

  routes.get(
    '/v1/collections/:kind/:slug',
    describeRoute({
      summary: 'Read a collection',
      description: `The collection of a kind with a slug, archived or not. ${ADDRESS} is one.`,
      tags: ['Collections'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The collection.',
          content: jsonContent(oneCollectionSchema, { collection: EXAMPLES.collection }),
        },
        400: problemResponseDocument('The kind or the slug is not written as the API writes it.'),
        404: problemResponseDocument('No collection of this kind has this slug.'),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    reading,
    validator('param', collectionParameters, onInvalid('param')),
    async (c) => {
      const { kind, slug } = c.req.valid('param')
      const collection = await deps.collections.get(collectionKindBySegment[kind], slug)
      if (collection === undefined) throw problems.notFound('collection')
      return c.json({ collection })
    },
  )

  routes.patch(
    '/v1/collections/:kind/:slug',
    describeRoute({
      summary: 'Change a collection',
      description: `Changes the fields the body names and leaves the rest as it is. \`description\`, \`default_classification\` and \`labels\` can be set to \`null\`, which clears them; \`name\` and \`owners\` always need a value. The kind and the slug never change, and a collection is archived with DELETE, not changed into another. A change that changes nothing is not an error, and writes nothing. ${needsAdmin}`,
      tags: ['Collections'],
      security: anyCredentials,
      requestBody: {
        required: true,
        description: 'The fields to change. At least one is needed.',
        content: jsonContent(updateBody),
      },
      responses: {
        200: {
          description: 'The collection after the change.',
          content: jsonContent(oneCollectionSchema, {
            collection: EXAMPLES.updateCollection.after,
          }),
        },
        ...bodyProblems,
        404: problemResponseDocument('No collection of this kind has this slug.'),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    administration,
    validator('param', collectionParameters, onInvalid('param')),
    jsonOnly(),
    validator('json', updateBody, onInvalid('json')),
    async (c) => {
      const { kind, slug } = c.req.valid('param')
      const collection = await deps.collections.update(
        collectionKindBySegment[kind],
        slug,
        c.req.valid('json'),
        c.get('principal'),
        c.get('requestId'),
      )
      if (collection === undefined) throw problems.notFound('collection')
      return c.json({ collection })
    },
  )

  routes.delete(
    '/v1/collections/:kind/:slug',
    describeRoute({
      summary: 'Archive a collection',
      description: `Archives the collection. The documents in it stay readable and searchable, and no new document can be placed in it. The slug stays taken. Archiving a collection that is archived already changes nothing and is not an error. This version has no operation that takes an archive back. ${needsAdmin}`,
      tags: ['Collections'],
      security: anyCredentials,
      responses: {
        204: { description: 'The collection is archived, or was already. There is no body.' },
        400: problemResponseDocument('The kind or the slug is not written as the API writes it.'),
        404: problemResponseDocument('No collection of this kind has this slug.'),
        ...authenticationProblems,
        500: internalProblem,
      },
    }),
    administration,
    validator('param', collectionParameters, onInvalid('param')),
    async (c) => {
      const { kind, slug } = c.req.valid('param')
      const outcome = await deps.collections.archive(
        collectionKindBySegment[kind],
        slug,
        c.get('principal'),
        c.get('requestId'),
      )
      if (outcome === 'missing') throw problems.notFound('collection')
      return c.body(null, 204)
    },
  )

  return routes
}
