import { z } from 'zod'
import {
  type CollectionKind,
  classifications,
  collectionKinds,
  collectionSegments,
  collectionSlug,
  KEY_NOT_KEPT,
  labels,
  MAX_OWNERS,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  slug,
  uniqueList,
} from '../markdown/header/schema'

/**
 * What a collection is, for the API and for the store (prd.md, section 6 and
 * FR-C1; architecture.md, section 9).
 *
 * A collection is a context of one of three kinds, addressed as
 * `<segment>/<slug>`. Its rules are those of the header wherever the two
 * meet: a collection the API creates must be nameable in a header, so its slug
 * follows the rule of a collection address, and its owners and its labels are
 * written as a header writes them. Like the header schemas, these depend on
 * nothing but Zod, because the portal is to share them (ui.md, section 13.3).
 */

export const collectionStatuses = ['active', 'archived'] as const
export type CollectionStatus = (typeof collectionStatuses)[number]

/** The most labels a collection may carry. The list of collections returns them all, to every caller. */
export const MAX_COLLECTION_LABELS = 50

/** A kind of collection as a URL writes it: the address segment of the kind. */
export const collectionSegment = z
  .enum(Object.values(collectionSegments))
  .describe('A kind of collection as a URL writes it: its address segment.')

/**
 * Half of a surrogate pair, which is not a character. With the `u` flag the
 * expression reads the text by its characters: a whole pair, such as an emoji,
 * is one character outside the range, and only a half is matched.
 */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u

/** Text the store can hold and give back as it was sent. */
const storable = (schema: z.ZodString) =>
  schema.check((ctx) => {
    const value = ctx.value
    if (value.includes('\u0000')) {
      ctx.issues.push({
        code: 'custom',
        input: value,
        message: 'contains a null character, which cannot be stored',
      })
    } else if (LONE_SURROGATE.test(value)) {
      ctx.issues.push({
        code: 'custom',
        input: value,
        message: 'is not text the service can keep as it was sent: a character is half of a pair',
      })
    }
  })

const name = storable(
  z
    .string()
    .trim()
    .min(1, 'is empty')
    .max(MAX_TITLE_LENGTH, `is longer than ${MAX_TITLE_LENGTH} characters`),
)

const description = storable(
  z
    .string()
    .trim()
    .min(1, 'is empty')
    .max(MAX_SUMMARY_LENGTH, `is longer than ${MAX_SUMMARY_LENGTH} characters`),
)

const owners = uniqueList(slug)
  .min(1, 'needs at least one owner')
  .max(MAX_OWNERS, `may hold at most ${MAX_OWNERS} owners`)

/**
 * The labels of a collection: those of a header, and none under a key called
 * `__proto__`. Zod leaves such a key out of a record without a word
 * (`KEY_NOT_KEPT`), so before the review of R1.3 a label under it vanished on
 * a create, and a patch that sent the key read as "no labels at all" and
 * cleared them. The record is therefore read along with a check on the value
 * as it was sent, which the record alone cannot see. In the reference, the
 * field shows as `allOf` of the record and an empty schema: what the check
 * becomes there.
 */
const collectionLabels = labels
  .and(
    z.unknown().check((ctx) => {
      if (typeof ctx.value !== 'object' || ctx.value === null) return
      if (!Object.hasOwn(ctx.value, '__proto__')) return
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['__proto__'],
        message: KEY_NOT_KEPT,
      })
    }),
  )
  .check((ctx) => {
    if (Object.keys(ctx.value).length > MAX_COLLECTION_LABELS) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message: `may hold at most ${MAX_COLLECTION_LABELS} labels`,
      })
    }
  })

const defaultClassification = z
  .enum(classifications)
  .nullable()
  .describe(
    'What a document of the collection takes when its header names no classification. None means internal.',
  )

/** What creates a collection. An unknown key is refused. */
export const createCollectionRequest = z
  .strictObject({
    kind: z
      .enum(collectionKinds)
      .describe(
        'The kind of the collection. A URL writes it as its address segment: initiatives, applications or infrastructure.',
      ),
    slug: collectionSlug.describe(
      'Names the collection in the address of its documents, and in the URL of the collection. It is never changed, and never given to another collection.',
    ),
    name: name.describe('The name, as people read it.'),
    description: description.optional().describe('What the collection is about.'),
    owners: owners.describe('The teams or people accountable for it, 1 to 10.'),
    default_classification: defaultClassification.optional(),
    labels: collectionLabels
      .default({})
      .describe('Key/value pairs in the syntax of Kubernetes labels, as on a document.'),
  })
  .meta({ ref: 'CreateCollectionRequest' })

/**
 * What changes a collection. A field that is left out stays as it is, and
 * `null` clears `description`, `default_classification` and `labels`. At least
 * one field is needed. `kind` and `slug` cannot change, and `status` changes
 * by archiving, which is `DELETE`. An unknown key is refused.
 */
export const updateCollectionRequest = z
  .strictObject({
    name: name.optional(),
    description: description.nullable().optional(),
    owners: owners.optional(),
    default_classification: defaultClassification.optional(),
    labels: collectionLabels.nullable().optional(),
  })
  .check((ctx) => {
    if (Object.keys(ctx.value).length === 0) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message:
          'changes nothing. Send at least one of name, description, owners, default_classification and labels',
      })
    }
  })
  .meta({ ref: 'UpdateCollectionRequest' })

/** The collections to list: those of one kind, or every kind. An unknown parameter is refused. */
export const listCollectionsQuery = z.strictObject({ kind: collectionSegment.optional() })

/** A collection as the API shows it. */
export const collectionSchema = z
  .object({
    id: z.string().uuid(),
    kind: z.enum(collectionKinds),
    slug: z.string(),
    address: z
      .string()
      .describe(
        'How a header names the collection: its segment and its slug, as applications/checkout.',
      ),
    name: z.string(),
    description: z.string().nullable(),
    owners: z.array(z.string()),
    default_classification: z.enum(classifications).nullable(),
    labels: z.record(z.string(), z.string()),
    status: z.enum(collectionStatuses),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    archived_at: z.iso
      .datetime()
      .nullable()
      .describe('When the collection was archived. Null while it is active.'),
  })
  .meta({ ref: 'Collection' })

export const collectionListSchema = z
  .object({ collections: z.array(collectionSchema) })
  .meta({ ref: 'CollectionList' })

export const oneCollectionSchema = z
  .object({ collection: collectionSchema })
  .meta({ ref: 'SingleCollection' })

/** A collection as the API shows it. */
export type CollectionView = z.output<typeof collectionSchema>
/** What creates a collection, as the service takes it from the route: the fields a client sends, before their defaults. */
export type CollectionInput = z.input<typeof createCollectionRequest>
/** What changes a collection: each field left out, or its new value. */
export type CollectionChanges = z.input<typeof updateCollectionRequest>

/** The address of a collection of a kind and a slug, as a header names it. */
export function addressOf(kind: CollectionKind, slug: string): string {
  return `${collectionSegments[kind]}/${slug}`
}
