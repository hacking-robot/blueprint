import pino from 'pino'
import type { AppDeps } from '../../src/app'
import { createApp } from '../../src/app'
import type { Readiness, ReadinessReport } from '../../src/storage/readiness'
import { fakeAssetService } from './asset'
import { fakeAuditService } from './audit'
import { fakeAuthService } from './auth'
import { fakeCollectionService } from './collection'
import { fakeDocumentService } from './document'
import { fakeJobService } from './job'
import { fakeSearchService } from './search'

/** The human accounts of the tests. */
export const HUMANS = {
  alice: 'alice-password',
  bob: 'bob-password',
} as const

export const READY: ReadinessReport = {
  status: 'ok',
  checks: [
    {
      name: 'database',
      ok: true,
      duration_ms: 1,
      detail: undefined,
      versioning: undefined,
      waiting_seconds: undefined,
    },
    {
      name: 'object store',
      ok: true,
      duration_ms: 2,
      detail: undefined,
      versioning: 'Enabled',
      waiting_seconds: undefined,
    },
    {
      name: 'queue',
      ok: true,
      duration_ms: 1,
      detail: undefined,
      versioning: undefined,
      waiting_seconds: 3,
    },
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
/** The limit of a document in the tests: the default of the service. A test that needs another passes it. */
export const DOCUMENT_BYTES = 2 * 1024 * 1024
/** The limit of an asset in the tests: the default of the service (`MAX_ASSET_BYTES`). */
export const ASSET_BYTES = 25 * 1024 * 1024
/** For how long a deleted document or asset can be restored in the tests: the default of the service (`RETENTION_DELETED_DAYS`). */
export const RETENTION_DELETED_DAYS = 30

/** The day the tests date a template with: the day of the story of the examples, on which the template of the reference is dated. */
export const TODAY = new Date('2026-11-29T10:15:30Z')

export function createTestApp(overrides: Partial<AppDeps> = {}) {
  const auth = fakeAuthService()
  const collections = fakeCollectionService()
  const documents = fakeDocumentService()
  const assets = fakeAssetService({ assetBytes: overrides.assetBytes ?? ASSET_BYTES })
  const jobs = fakeJobService()
  const search = fakeSearchService()
  const audit = fakeAuditService()
  const passwords: Record<string, string> = HUMANS
  const verifyPassword = (name: string, password: string) => passwords[name] === password
  const app = createApp({
    role: 'all',
    logger: pino({ level: 'silent' }),
    readiness: readinessWith(READY),
    auth: auth.service,
    collections: collections.service,
    documents: documents.service,
    assets: assets.service,
    jobs: jobs.service,
    search: search.service,
    audit: audit.service,
    verifyPassword,
    documentBytes: DOCUMENT_BYTES,
    assetBytes: ASSET_BYTES,
    publicBaseUrl: PUBLIC_BASE_URL,
    today: () => TODAY,
    ...overrides,
  })
  return { app, auth, collections, documents, assets, jobs, search, audit, verifyPassword }
}
