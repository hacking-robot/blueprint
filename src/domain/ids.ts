/** A new identifier: a UUIDv7, which sorts by time of creation (RFC 9562). */
export function newId(): string {
  return Bun.randomUUIDv7()
}
