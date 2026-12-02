import { describe, expect, test } from 'bun:test'
import {
  formatMarkdownTable,
  formatMs,
  percentile,
  summarizeLatencies,
} from '../../src/bench/stats'

describe('bench/stats', () => {
  test('percentile computes nearest-rank percentiles without mutating input', () => {
    const input = [40, 10, 50, 20, 30]
    expect(percentile(input, 50)).toBe(30)
    expect(percentile(input, 95)).toBe(50)
    expect(percentile(input, 20)).toBe(10)
    expect(input).toEqual([40, 10, 50, 20, 30])
  })

  test('percentile rejects empty input or out-of-range p', () => {
    expect(() => percentile([], 50)).toThrow(RangeError)
    expect(() => percentile([1], 0)).toThrow(RangeError)
    expect(() => percentile([1], 101)).toThrow(RangeError)
    expect(() => percentile([1], Number.NaN)).toThrow(RangeError)
  })

  test('summarizeLatencies computes min, p50, p95, p99, max, mean', () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1)
    const s = summarizeLatencies(samples)
    expect(s.count).toBe(100)
    expect(s.minMs).toBe(1)
    expect(s.p50Ms).toBe(50)
    expect(s.p95Ms).toBe(95)
    expect(s.p99Ms).toBe(99)
    expect(s.maxMs).toBe(100)
    expect(s.meanMs).toBeCloseTo(50.5, 5)
    expect(() => summarizeLatencies([])).toThrow(RangeError)
  })

  test('formatMs formats milliseconds and seconds', () => {
    expect(formatMs(12.34)).toBe('12.3 ms')
    expect(formatMs(999.9)).toBe('999.9 ms')
    expect(formatMs(1000)).toBe('1.00 s')
    expect(formatMs(1160)).toBe('1.16 s')
  })

  test('formatMarkdownTable renders PASS, FAIL, and untargeted rows', () => {
    const table = formatMarkdownTable([
      { name: 'Fast', summary: summarizeLatencies([10, 20]), targetMs: 100 },
      { name: 'Slow', summary: summarizeLatencies([150, 250]), targetMs: 200, note: 'over' },
      { name: 'Info', summary: summarizeLatencies([5, 6]) },
    ])
    expect(table).toContain(
      '| Fast | 2 | 10.0 ms | 20.0 ms | 20.0 ms | 20.0 ms | < 100.0 ms | PASS |',
    )
    expect(table).toContain(
      '| Slow | 2 | 150.0 ms | 250.0 ms | 250.0 ms | 250.0 ms | < 200.0 ms | FAIL (over) |',
    )
    expect(table).toContain('| Info | 2 | 5.0 ms | 6.0 ms | 6.0 ms | 6.0 ms | — | — |')
  })
})
