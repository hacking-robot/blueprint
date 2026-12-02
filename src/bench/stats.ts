/**
 * Pure statistics helpers for R1.14 latency and lag measurements.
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

/**
 * Nearest-rank percentile on a non-empty array of finite numbers.
 * `p` is in `(0, 100]`, e.g. `50`, `95`, `99`.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new RangeError('percentile requires at least one value')
  }
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new RangeError(`percentile p must be in (0, 100], got ${p}`)
  }
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((p / 100) * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index] as number
}

export function summarizeLatencies(samplesMs: readonly number[]): LatencySummary {
  if (samplesMs.length === 0) {
    throw new RangeError('summarizeLatencies requires at least one sample')
  }
  const sorted = [...samplesMs].sort((a, b) => a - b)
  let sum = 0
  for (const v of sorted) {
    sum += v
  }
  return {
    count: sorted.length,
    minMs: sorted[0] as number,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted[sorted.length - 1] as number,
    meanMs: sum / sorted.length,
  }
}

export function formatMs(ms: number): string {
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
