/**
 * Whether PostgreSQL refused a value that a unique index already holds. Its code
 * for that is 23505. Drizzle wraps the error of the driver in its own, so the
 * code is looked for along the chain of causes.
 */
export function isUniqueViolation(error: unknown): boolean {
  for (
    let cause = error;
    typeof cause === 'object' && cause !== null;
    cause = (cause as { cause?: unknown }).cause
  ) {
    if ('code' in cause && cause.code === '23505') return true
  }
  return false
}
