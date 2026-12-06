/**
 * The collections a person pinned on Home (ui.md, section 6.1): a list kept
 * in the browser, by the address of each collection (`applications/checkout`).
 */
import { KEPT, keep, kept } from './keep'

/** The addresses a person pinned, as the browser kept them. What it kept in another shape is kept no longer. */
export function pinsKept(): string[] {
  const value: unknown = kept(KEPT.pins, [])
  return Array.isArray(value)
    ? value.filter((address): address is string => typeof address === 'string')
    : []
}

/** Keeps the addresses a person pinned, each once. */
export function keepPins(pins: readonly string[]): string[] {
  const next = [...new Set(pins)]
  keep(KEPT.pins, next)
  return next
}
