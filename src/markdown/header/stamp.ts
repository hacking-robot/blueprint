import { isScalar, type Scalar, stringify } from 'yaml'
import type { LineEnding } from './frontmatter'
import type { HeaderPair } from './yaml'

/** A field and the value the service writes for it. */
export interface FieldValue {
  readonly key: string
  readonly value: string | number
}

/**
 * Whether a top-level field has the one form the service can write into: one
 * line, `key: value`, with a value that is a single plain or quoted value
 * (architecture.md, D-05, rule 3). A value over several lines, a list, a block,
 * an anchor, an alias or a tag cannot be replaced on its line.
 *
 * `lineOf` gives the line of an offset in the text of the header.
 */
export function isWritableField(pair: HeaderPair, lineOf: (offset: number) => number): boolean {
  const { key, value } = pair
  if (!isScalar(key) || !isScalar(value)) return false
  if (value.tag !== undefined || value.anchor !== undefined) return false
  const [keyStart] = (key as Scalar.Parsed).range
  const [valueStart, valueEnd] = (value as Scalar.Parsed).range
  const line = lineOf(keyStart)
  return lineOf(valueStart) === line && lineOf(Math.max(valueStart, valueEnd - 1)) === line
}

/**
 * Writes top-level fields into the text of a header, line by line, so that the
 * author's formatting is untouched elsewhere (architecture.md, D-05). A field
 * that is there has its value replaced where it stands: the key, the spaces
 * around it and a comment at the end of the line stay. A field that is missing
 * gets a line before the closing fence, indented like the other fields
 * (`indent` spaces).
 */
export function writeFields(
  text: string,
  pairs: ReadonlyMap<string, HeaderPair>,
  lineEnding: LineEnding,
  indent: number,
  fields: readonly FieldValue[],
): string {
  const replaced: { start: number; end: number; value: string }[] = []
  const added: string[] = []
  for (const field of fields) {
    const pair = pairs.get(field.key)
    if (pair?.value === null || pair === undefined) {
      // A key without a value cannot have one written after it; the header is refused before this point.
      if (pair !== undefined) throw new Error(`The field "${field.key}" has no value to replace`)
      added.push(`${' '.repeat(indent)}${field.key}: ${asYaml(field.value)}${lineEnding}`)
      continue
    }
    replaced.push({
      start: pair.value.range[0],
      end: pair.value.range[1],
      value: asYaml(field.value),
    })
  }

  // From the end of the text, so that an earlier replacement does not move a later one.
  replaced.sort((left, right) => right.start - left.start)
  let result = text
  for (const { start, end, value } of replaced) {
    result = result.slice(0, start) + value + result.slice(end)
  }
  return result + added.join('')
}

/** A value as it is written on a line of YAML. The writer quotes it when YAML would read it as another type. */
function asYaml(value: string | number): string {
  return stringify(value).replace(/\n$/, '')
}
