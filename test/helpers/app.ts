import pino from 'pino'
import type { AppDeps } from '../../src/app'
import { createApp } from '../../src/app'
import type { Readiness, ReadinessReport } from '../../src/storage/readiness'
import { fakeAuthService } from './auth'
import { fakeCollectionService } from './collection'

/** The human accounts of the tests. */
export const HUMANS = {
  alice: 'alice-password',
  bob: 'bob-password',
} as const

export const READY: ReadinessReport = {
  status: 'ok',
  checks: [
    { name: 'database', ok: true, duration_ms: 1, detail: undefined, versioning: undefined },
    { name: 'object store', ok: true, duration_ms: 2, detail: undefined, versioning: 'Enabled' },
  ],
}

export function readinessWith(report: ReadinessReport): Readiness {
  return { check: async () => report }
}

/** The address of the service in the tests, which the reference names as its server. */
export const PUBLIC_BASE_URL = 'http://localhost:3000'

/**
 * The application as the tests build it: a silent logger, a ready backend, and
 * stand-ins for the services that need a database.
 */
export function createTestApp(overrides: Partial<AppDeps> = {}) {
  const auth = fakeAuthService()
  const collections = fakeCollectionService()
  const passwords: Record<string, string> = HUMANS
  const verifyPassword = (name: string, password: string) => passwords[name] === password
  const app = createApp({
    role: 'all',
    logger: pino({ level: 'silent' }),
    readiness: readinessWith(READY),
    auth: auth.service,
    collections: collections.service,
    verifyPassword,
    publicBaseUrl: PUBLIC_BASE_URL,
    ...overrides,
  })
  return { app, auth, collections, verifyPassword }
}
