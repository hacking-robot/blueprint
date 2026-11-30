import type { z } from 'zod'

/**
 * Examples of the reference (FR-G3). They are set where a schema is defined,
 * since the reference is generated from the schema, and they are checked
 * against it when the service loads.
 */

/** Stops the service when an example of the reference does not match its schema. */
export function checkedAgainst(schema: z.ZodType, example: unknown): void {
  const checked = schema.safeParse(example)
  if (!checked.success) {
    throw new Error(
      `An example in the reference does not match its schema: ${checked.error.message}`,
    )
  }
}

/**
 * An example of a request: a parameter, or a body. It travels with the schema,
 * as JSON Schema `examples`, which is where the reference page shows it from:
 * the validator of a route describes a body again, and its description
 * replaces what the response would say about that media type.
 */
export function requestExample<T extends z.ZodType>(schema: T, example: unknown): T {
  checkedAgainst(schema, example)
  return schema.meta({ examples: [example] })
}
