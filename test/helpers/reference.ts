/**
 * The reference, read as a document (FR-G3). Every operation must have a
 * summary, a description, an area tag, an example of every part of its request
 * (its body and each of its parameters), an example of its answer, and the
 * error responses it can give with examples. An example that is empty or null
 * is none.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** A media type or a parameter: an example stands on it, or on its schema, or on the component that schema names. */
interface WithExample {
  example?: Json
  examples?: unknown
  schema?: { $ref?: string; example?: Json; examples?: unknown }
}

export interface Parameter extends WithExample {
  name?: string
  in?: string
  $ref?: string
}

export interface Operation extends WithExample {
  summary?: string
  description?: string
  tags?: string[]
  security?: Record<string, string[]>[]
  parameters?: Parameter[]
  requestBody?: { content?: Record<string, WithExample> }
  responses?: Record<string, { description?: string; content?: Record<string, WithExample> }>
}

/** What the reference lacks, one line per fault; nothing when it lacks nothing. */
export function faultsOfReference(document: Json): string[] {
  const faults: string[] = []
  const declaredTags = declaredTagNames(document)
  const paths = isRecord(document) && isRecord(document.paths) ? document.paths : {}
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue
    for (const [method, value] of Object.entries(item)) {
      if (!isRecord(value)) continue
      const operation = value as unknown as Operation
      const name = `${method.toUpperCase()} ${path}`
      if (operation.summary === undefined || operation.summary.trim() === '') {
        faults.push(`${name}: no summary`)
      }
      if (operation.description === undefined || operation.description.trim() === '') {
        faults.push(`${name}: no description`)
      }
      const tags = Array.isArray(operation.tags)
        ? operation.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== '')
        : []
      if (tags.length === 0) {
        faults.push(`${name}: no area tag`)
      } else if (declaredTags !== undefined) {
        for (const tag of tags) {
          if (!declaredTags.has(tag)) faults.push(`${name}: undeclared area tag "${tag}"`)
        }
      }
      const requestMedia = Object.values(operation.requestBody?.content ?? {})
      for (const media of requestMedia) {
        if (media.example !== undefined && media.examples !== undefined) {
          faults.push(`${name}: request sets both example and examples`)
        }
        if (exampleOf(media, document) === undefined)
          faults.push(`${name}: no example of its request`)
      }
      const parameters = parametersOf(operation, document)
      const pathParams = new Set(
        parameters
          .filter((p) => p.in === 'path' && typeof p.name === 'string')
          .map((p) => p.name as string),
      )
      const queryParams = new Set(
        parameters
          .filter((p) => p.in === 'query' && typeof p.name === 'string')
          .map((p) => p.name as string),
      )
      for (const parameter of parameters) {
        if (exampleOf(parameter, document) === undefined) {
          // A parameter that names a component which is not there is named by that reference.
          const what = [parameter.in, 'parameter', parameter.name ?? parameter.$ref]
            .filter((part) => part !== undefined && part !== '')
            .join(' ')
          faults.push(`${name}: no example of its ${what}`)
        }
      }
      const responses = operation.responses ?? {}
      const successes = Object.entries(responses).filter(([status]) => status.startsWith('2'))
      if (successes.length === 0) faults.push(`${name}: no successful answer described`)
      for (const [status, response] of successes) {
        // An answer without content, such as a 204, is its own example.
        for (const media of Object.values(response.content ?? {})) {
          if (media.example !== undefined && media.examples !== undefined) {
            faults.push(`${name}: ${status} answer sets both example and examples`)
          }
          if (exampleOf(media, document) === undefined)
            faults.push(`${name}: no example of its ${status} answer`)
        }
      }
      for (const required of requiredErrorStatuses(
        operation,
        parameters,
        requestMedia.length > 0,
      )) {
        if (!(required in responses)) {
          faults.push(`${name}: no ${required} error response described`)
        }
      }
      const errors = Object.entries(responses).filter(
        ([status]) => status.startsWith('4') || status.startsWith('5'),
      )
      for (const [status, response] of errors) {
        if (response.description === undefined || response.description.trim() === '') {
          faults.push(`${name}: no description of its ${status} error`)
        }
        const mediaEntries = Object.entries(response.content ?? {})
        if (mediaEntries.length === 0) {
          faults.push(`${name}: no content for its ${status} error`)
          continue
        }
        for (const [mediaType, media] of mediaEntries) {
          if (media.example !== undefined && media.examples !== undefined) {
            faults.push(`${name}: ${status} error sets both example and examples`)
          }
          // A status with more than one reason has an example per reason: each is read.
          const examples = allExamplesOf(media, document)
          if (examples.length === 0) {
            faults.push(`${name}: no example of its ${status} error`)
            continue
          }
          if (mediaType !== 'application/problem+json') continue
          for (const example of examples) {
            if (isRecord(example) && example.status !== Number(status)) {
              faults.push(`${name}: ${status} problem example has status ${String(example.status)}`)
            }
            if (status === '400' && isRecord(example) && Array.isArray(example.errors)) {
              for (const fault of requestIssueTargetFaults(
                name,
                example.errors,
                pathParams,
                queryParams,
                requestMedia.length > 0,
              )) {
                faults.push(fault)
              }
            }
          }
        }
      }
    }
  }
  return faults
}

/** Checks that every `errors[].path` in a 400 example names a parameter or body that the operation actually declares. */
function requestIssueTargetFaults(
  name: string,
  issues: readonly Json[],
  pathParams: ReadonlySet<string>,
  queryParams: ReadonlySet<string>,
  hasBody: boolean,
): string[] {
  const faults: string[] = []
  for (const issue of issues) {
    if (!isRecord(issue) || typeof issue.path !== 'string') continue
    const path = issue.path
    if (path.startsWith('param.')) {
      const target = path.slice('param.'.length).split('.')[0] ?? ''
      if (!pathParams.has(target)) {
        faults.push(`${name}: 400 problem example names absent path parameter "${target}"`)
      }
    } else if (path === 'query') {
      if (queryParams.size === 0) {
        faults.push(
          `${name}: 400 problem example names query on an operation with no query parameters`,
        )
      }
    } else if (path.startsWith('query.')) {
      const target = path.slice('query.'.length).split('.')[0] ?? ''
      if (!queryParams.has(target)) {
        faults.push(`${name}: 400 problem example names absent query parameter "${target}"`)
      }
    } else if (path === 'body' || path.startsWith('body.')) {
      if (!hasBody) {
        faults.push(`${name}: 400 problem example names body on an operation with no request body`)
      }
    }
  }
  return faults
}

/** Error statuses every operation with these traits can return. */
function requiredErrorStatuses(
  operation: Operation,
  parameters: readonly Parameter[],
  hasBody: boolean,
): string[] {
  const required = new Set<string>(['500', '503'])
  if (Array.isArray(operation.security) && operation.security.length > 0) required.add('401')
  if (hasBody) {
    required.add('400')
    required.add('413')
    required.add('415')
  }
  if (parameters.some((p) => p.in === 'path' || p.in === 'query')) required.add('400')
  if (
    parameters.some(
      (p) => p.in === 'header' && typeof p.name === 'string' && p.name.toLowerCase() === 'if-match',
    )
  ) {
    required.add('412')
  }
  return [...required].sort()
}

function declaredTagNames(document: Json): ReadonlySet<string> | undefined {
  if (!isRecord(document) || !Array.isArray(document.tags)) return undefined
  const names = new Set<string>()
  for (const tag of document.tags) {
    if (isRecord(tag) && typeof tag.name === 'string' && tag.name.trim() !== '') {
      names.add(tag.name)
    }
  }
  return names
}

/** The example of a media type or of a parameter, from itself or from its schema; `undefined` when it has none. */
export function exampleOf(holder: WithExample, document: Json): Json | undefined {
  const schema = schemaOf(holder, document)
  return (
    firstOf(holder.example, holder.examples) ??
    (isRecord(schema) ? firstOf(schema.example, schema.examples) : undefined)
  )
}

/**
 * Every example of a media type or of a parameter: the one example, each of a
 * list (JSON Schema) and each of a named set (OpenAPI), from itself and from
 * its schema. A null is none.
 */
export function allExamplesOf(holder: WithExample, document: Json): Json[] {
  const schema = schemaOf(holder, document)
  const found: Json[] = []
  for (const one of [holder, ...(isRecord(schema) ? [schema as unknown as WithExample] : [])]) {
    if (one.example !== undefined && one.example !== null) found.push(one.example)
    if (Array.isArray(one.examples)) {
      for (const example of one.examples) {
        if (example !== null && example !== undefined) found.push(example as Json)
      }
    } else if (isRecord(one.examples)) {
      for (const named of Object.values(one.examples)) {
        // A named example of OpenAPI is `{ summary, value }`.
        const value = isRecord(named) && 'value' in named ? named.value : undefined
        if (value !== null && value !== undefined) found.push(value)
      }
    }
  }
  return found
}

/**
 * Where the request of the examples of an operation goes: its path with each
 * parameter replaced by what `standIns` holds for it and otherwise by its
 * example, followed by the examples of its query parameters. A test gives a
 * stand-in where an invented value would find nothing, such as the
 * identifier of a row. A query parameter whose example is a list is sent once
 * for each value, which is how a parameter that may repeat is written.
 */
export function addressOf(
  operation: Operation,
  path: string,
  document: Json,
  standIns: Readonly<Record<string, string>> = {},
): string {
  let address = path
  const query = new URLSearchParams()
  for (const parameter of parametersOf(operation, document)) {
    const example = exampleOf(parameter, document)
    const name = parameter.name
    if (example === undefined || name === undefined) continue
    if (parameter.in === 'path') {
      address = address.replaceAll(
        `{${name}}`,
        standIns[name] ?? encodeURIComponent(String(example)),
      )
    } else if (parameter.in === 'query') {
      for (const value of Array.isArray(example) ? example : [example]) {
        query.append(name, String(value))
      }
    }
  }
  const search = query.toString()
  return search === '' ? address : `${address}?${search}`
}

/**
 * Whether an example fits what the service answered: every field of the
 * example is in the answer, with the same kind of value, and so on all the way
 * down.
 *
 * The answer may hold more than the example, which lets an example show part
 * of a large answer. And a field that is null on either side passes: an
 * example shows one instance, and a field that may be null, such as the time
 * a client was last used, can be null in the answer and have a value in the
 * example, or the other way round. An example that is null itself compares
 * with nothing.
 */
export function fits(example: Json, answer: Json, where = '$'): string[] {
  if (example === null) {
    return where === '$' ? ['$: the example is null, which compares with any answer'] : []
  }
  if (answer === null) return []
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

/** The first example that is not null: the one example, the first of a list (JSON Schema), or the value of the first of a named set (OpenAPI). */
function firstOf(example: Json | undefined, examples: unknown): Json | undefined {
  if (example !== undefined && example !== null) return example
  if (Array.isArray(examples)) {
    return examples.find((one) => one !== null && one !== undefined) as Json | undefined
  }
  if (isRecord(examples)) {
    for (const one of Object.values(examples)) {
      const value = isRecord(one) && 'value' in one ? one.value : undefined
      if (value !== null && value !== undefined) return value
    }
  }
  return undefined
}

/** The parameters of an operation, each taken from the component it may name, when there is one. */
function parametersOf(operation: Operation, document: Json): Parameter[] {
  return (operation.parameters ?? []).map((parameter) => {
    const named = parameter.$ref === undefined ? undefined : at(document, parameter.$ref)
    return named === undefined ? parameter : (named as unknown as Parameter)
  })
}

function schemaOf(holder: WithExample, document: Json): Json | undefined {
  const schema = holder.schema
  if (schema === undefined) return undefined
  return schema.$ref === undefined ? (schema as unknown as Json) : at(document, schema.$ref)
}

/** What a reference of the document names, such as `#/components/schemas/Client`. */
function at(document: Json, ref: string): Json | undefined {
  let value: Json | undefined = document
  for (const segment of ref.replace(/^#\//, '').split('/')) {
    value = isRecord(value) ? (value[segment] as Json | undefined) : undefined
  }
  return value
}

function isRecord(value: unknown): value is { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
