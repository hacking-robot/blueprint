/**
 * Pure statistics and CLI-parsing helpers for R1.14 latency and lag measurements.
 */

export interface LatencySummary {
  readonly count: number
  readonly minMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly maxMs: number
  readonly meanMs: number
}

const DIGITS = /^\d+$/

/**
 * Parses a decimal non-negative integer CLI flag value, rejecting trailing
 * garbage (such as `"10abc"` or `"1.5"`), signs, and values outside `[min, max]`.
 */
export function parseIntFlag(
  name: string,
  raw: string,
  bounds: { readonly min: number; readonly max?: number },
): number {
  if (!DIGITS.test(raw)) {
    throw new RangeError(`--${name} must be an integer, got ${JSON.stringify(raw)}`)
  }
  const value = Number(raw)
  const upper = bounds.max ?? Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(value) || value < bounds.min || value > upper) {
    throw new RangeError(`--${name} must be between ${bounds.min} and ${upper}, got ${raw}`)
  }
  return value
}

function sortedFinite(values: readonly number[], caller: string): number[] {
  if (values.length === 0) {
    throw new RangeError(`${caller} requires at least one value`)
  }
  const sorted = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number
    if (!Number.isFinite(v)) {
      throw new RangeError(`${caller} requires finite numbers, got ${v}`)
    }
    sorted[i] = v
  }
  sorted.sort((a, b) => a - b)
  return sorted
}

function nearestRankSorted(sorted: readonly number[], p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new RangeError(`percentile p must be in (0, 100], got ${p}`)
  }
  const rank = Math.ceil((p / 100) * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index] as number
}

/**
 * Nearest-rank percentile on a non-empty array of finite numbers.
 * `p` is in `(0, 100]`, e.g. `50`, `95`, `99`.
 */
export function percentile(values: readonly number[], p: number): number {
  return nearestRankSorted(sortedFinite(values, 'percentile'), p)
}

export function summarizeLatencies(samplesMs: readonly number[]): LatencySummary {
  const sorted = sortedFinite(samplesMs, 'summarizeLatencies')
  let sum = 0
  for (const v of sorted) {
    sum += v
  }
  return {
    count: sorted.length,
    minMs: sorted[0] as number,
    p50Ms: nearestRankSorted(sorted, 50),
    p95Ms: nearestRankSorted(sorted, 95),
    p99Ms: nearestRankSorted(sorted, 99),
    maxMs: sorted[sorted.length - 1] as number,
    meanMs: sum / sorted.length,
  }
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new RangeError(`formatMs requires a finite number, got ${ms}`)
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} s`
  }
  return `${ms.toFixed(1)} ms`
}

export interface BenchmarkRow {
  readonly name: string
  readonly summary: LatencySummary
  readonly targetMs?: number
  readonly note?: string
}

export function formatMarkdownTable(rows: readonly BenchmarkRow[]): string {
  const lines = [
    '| Operation | n | p50 | p95 | p99 | max | Target (p95) | Status |',
    '|---|---:|---:|---:|---:|---:|---:|---|',
  ]
  for (const row of rows) {
    const target = row.targetMs === undefined ? '—' : `< ${formatMs(row.targetMs)}`
    const status =
      row.targetMs === undefined
        ? (row.note ?? '—')
        : row.summary.p95Ms < row.targetMs
          ? `PASS${row.note ? ` (${row.note})` : ''}`
          : `FAIL${row.note ? ` (${row.note})` : ''}`
    lines.push(
      `| ${row.name} | ${row.summary.count} | ${formatMs(row.summary.p50Ms)} | ${formatMs(row.summary.p95Ms)} | ${formatMs(row.summary.p99Ms)} | ${formatMs(row.summary.maxMs)} | ${target} | ${status} |`,
    )
  }
  return lines.join('\n')
}
