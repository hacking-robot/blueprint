import type { z } from 'zod'

/**
 * Text a request can carry that the service cannot keep as it was sent. The
 * rules of the collections and of the documents are written with these.
 */

/**
 * Half of a surrogate pair, which is not a character. With the `u` flag the
 * expression reads the text by its characters: a whole pair, such as an emoji,
 * is one character outside the range, and only a half is matched.
 */
export const LONE_SURROGATE = /[\uD800-\uDFFF]/u

/** A check on text that refuses it with the message `fault` returns, if it returns one. */
const refusing = (schema: z.ZodString, fault: (value: string) => string | undefined) =>
  schema.check((ctx) => {
    const message = fault(ctx.value)
    if (message !== undefined) ctx.issues.push({ code: 'custom', input: ctx.value, message })
  })

const HALF_OF_A_PAIR =
  'is not text the service can keep as it was sent: a character is half of a pair'

/**
 * Why a text cannot go into a column or a JSON value of the store; `undefined`
 * when it can. PostgreSQL refuses a null character, and half of a surrogate
 * pair would come back changed. For text that reaches the store outside a
 * schema too, as the key of a cursor does (R1.7).
 */
export function unstorable(value: string): string | undefined {
  return value.includes('\u0000')
    ? 'contains a null character, which cannot be stored'
    : LONE_SURROGATE.test(value)
      ? HALF_OF_A_PAIR
      : undefined
}

/** Text a column or a JSON value of the store holds: PostgreSQL refuses a null character, and half of a surrogate pair would come back changed. */
export const storable = (schema: z.ZodString) => refusing(schema, unstorable)

/** Text that becomes the bytes of a file. A null character is a byte like any other; half of a surrogate pair would be written as another character in its place. */
export const wholeCharacters = (schema: z.ZodString) =>
  refusing(schema, (value) => (LONE_SURROGATE.test(value) ? HALF_OF_A_PAIR : undefined))
