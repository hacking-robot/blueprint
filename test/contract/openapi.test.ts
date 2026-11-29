import { describe, expect, test } from 'bun:test'
import pino from 'pino'
import { createApp } from '../../src/app'

/** The committed document. API changes show up as a diff of this file. */
const snapshotPath = new URL('./snapshots/openapi.json', import.meta.url)

async function currentDocument(): Promise<string> {
  const app = createApp({
    role: 'api',
    logger: pino({ level: 'silent' }),
    readiness: { check: async () => ({ status: 'ok', checks: [] }) },
  })
  const response = await app.request('/v1/openapi.json')
  if (response.status !== 200) throw new Error(`OpenAPI route answered ${response.status}`)
  return `${JSON.stringify(await response.json(), null, 2)}\n`
}

describe('the OpenAPI document', () => {
  test('equals its committed snapshot', async () => {
    const current = await currentDocument()
    if (process.env.UPDATE_SNAPSHOTS === '1') {
      await Bun.write(snapshotPath, current)
    }
    expect(current).toBe(await Bun.file(snapshotPath).text())
  })
})
