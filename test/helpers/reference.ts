/**
 * The reference, read as a document (FR-G3). Every operation must have a
 * summary, a description, an example of its request when it has one, and an
 * example of its answer.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

interface MediaType {
  schema?: { $ref?: string }
  example?: Json
  examples?: unknown
}

interface Response {
  description?: string
  content?: Record<string, MediaType>
}

interface Operation {
  summary?: string
  description?: string
  requestBody?: { content?: Record<string, MediaType> }
  responses?: Record<string, Response>
}

/** Where an example may be: on the media type, or on the schema it refers to. */
function hasExample(media: MediaType, document: Json): boolean {
  if (media.example !== undefined || media.examples !== undefined) return true
  const ref = media.schema?.$ref
  if (ref === undefined || document === null) return false
  const schema = at(document, ref)
  return isRecord(schema) && (schema.examples !== undefined || schema.example !== undefined)
}

/** What the reference lacks, one line per fault; nothing when it lacks nothing. */
export function faultsOfReference(document: Json): string[] {
  const faults: string[] = []
  const paths = isRecord(document) && isRecord(document.paths) ? document.paths : {}
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue
    for (const [method, value] of Object.entries(item)) {
      if (!isRecord(value)) continue
      const operation = value as unknown as Operation
      const name = `${method.toUpperCase()} ${path}`
      if (operation.summary === undefined) faults.push(`${name}: no summary`)
      if (operation.description === undefined) faults.push(`${name}: no description`)
      for (const media of Object.values(operation.requestBody?.content ?? {})) {
        if (!hasExample(media, document)) faults.push(`${name}: no example of its request`)
      }
      const successes = Object.entries(operation.responses ?? {}).filter(([status]) =>
        status.startsWith('2'),
      )
      if (successes.length === 0) faults.push(`${name}: no successful answer described`)
      for (const [status, response] of successes) {
        // An answer without content, such as a 204, is its own example.
        for (const media of Object.values(response.content ?? {})) {
          if (!hasExample(media, document))
            faults.push(`${name}: no example of its ${status} answer`)
        }
      }
    }
  }
  return faults
}

/** The example of a media type, from the media type or from the schema it refers to. */
export function exampleOf(media: MediaType, document: Json): Json | undefined {
  if (media.example !== undefined) return media.example
  const ref = media.schema?.$ref
  const schema = ref === undefined ? undefined : at(document, ref)
  if (isRecord(schema) && Array.isArray(schema.examples))
    return (schema.examples[0] as Json) ?? null
  if (isRecord(schema) && schema.example !== undefined) return schema.example
  return undefined
}

/**
 * Whether an example fits what the service answered: every field of the
 * example is in the answer, with the same kind of value, and so on all the way
 * down.
 *
 * The answer may hold more than the example, which lets an example show part
 * of a large answer. And a null on either side passes: an example shows one
 * instance, and a field that may be null, such as the time a client was last
 * used, can be null in the answer and have a value in the example, or the
 * other way round.
 */
export function fits(example: Json, answer: Json, where = '$'): string[] {
  if (example === null || answer === null) return []
  if (Array.isArray(example)) {
    if (!Array.isArray(answer)) return [`${where}: a list in the example, not in the answer`]
    const first = example[0]
    // Nothing to compare an example of a list with when the answer's list is empty.
    if (first === undefined || answer.length === 0) return []
    return fits(first, (answer[0] as Json) ?? null, `${where}[0]`)
  }
  if (typeof example === 'object') {
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
      return [`${where}: a block in the example, not in the answer`]
    }
    return Object.entries(example).flatMap(([key, value]) =>
      key in answer
        ? fits(value, answer[key] ?? null, `${where}.${key}`)
        : [`${where}.${key}: in the example, not in the answer`],
    )
  }
  return typeof example === typeof answer
    ? []
    : [
        `${where}: ${typeof example} in the example, ${answer === null ? 'null' : typeof answer} in the answer`,
      ]
}

/** What a reference of the document names, such as `#/components/schemas/Client`. */
function at(document: Json, ref: string): Json | undefined {
  let value: Json | undefined = document
  for (const segment of ref.replace(/^#\//, '').split('/')) {
    value = isRecord(value) ? (value[segment] as Json | undefined) : undefined
  }
  return value
}

function isRecord(value: Json | undefined): value is { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
