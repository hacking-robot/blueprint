import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'
import { z } from 'zod'
import type { Config } from '../config'
import type { AppEnv } from '../domain/http'
import { PROCESS_STARTED_AT, SERVICE_NAME, SERVICE_VERSION } from '../domain/service'
import type { Readiness } from '../storage/readiness'
import { jsonContent, serverProblems, timeoutProblemContent } from './openapi'

export const healthSchema = z
  .object({
    status: z.literal('ok'),
    service: z.string(),
    version: z.string(),
    role: z.enum(['api', 'all']),
    uptime_seconds: z.number(),
  })
  .meta({ ref: 'Health' })

export const readinessSchema = z
  .object({
    status: z.enum(['ok', 'unavailable']),
    checks: z.array(
      z.object({
        name: z.enum(['database', 'object store', 'queue']),
        ok: z.boolean(),
        duration_ms: z.number(),
        detail: z.string().optional(),
        versioning: z.enum(['Enabled', 'Suspended', 'none']).optional(),
        waiting_seconds: z
          .number()
          .int()
          .optional()
          .describe(
            'For the queue: for how many seconds the oldest job waiting for a worker has waited. Left out when no job waits.',
          ),
      }),
    ),
  })
  .meta({ ref: 'Readiness' })

const noStore = { 'Cache-Control': 'no-store' }

export function metaRoutes(deps: { role: Config['role']; readiness: Readiness }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  routes.get(
    '/healthz',
    describeRoute({
      summary: 'Liveness',
      description: 'Reports that the process is running. It says nothing about its dependencies.',
      tags: ['Meta'],
      responses: {
        200: {
          description: 'The process is running.',
          content: jsonContent(healthSchema, {
            status: 'ok',
            service: SERVICE_NAME,
            version: SERVICE_VERSION,
            role: 'api',
            uptime_seconds: 941,
          }),
        },
        ...serverProblems,
      },
    }),
    (c) =>
      c.json(
        {
          status: 'ok',
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          role: deps.role,
          uptime_seconds: Math.floor((Date.now() - PROCESS_STARTED_AT) / 1000),
        },
        200,
        noStore,
      ),
  )

  routes.get(
    '/readyz',
    describeRoute({
      summary: 'Readiness',
      description:
        'Checks the database, the object store, including whether the bucket is versioned when versioning is required, and the queue: not ready when the oldest job waiting for a worker has waited longer than the service allows. A job that waits out its backoff, or that a worker holds, does not count.',
      tags: ['Meta'],
      responses: {
        200: {
          description: 'Every dependency is ready.',
          content: jsonContent(readinessSchema, {
            status: 'ok',
            checks: [
              { name: 'database', ok: true, duration_ms: 2 },
              { name: 'object store', ok: true, duration_ms: 41, versioning: 'Enabled' },
              { name: 'queue', ok: true, duration_ms: 1, waiting_seconds: 3 },
            ],
          }),
        },
        503: {
          description:
            'A dependency is not ready (JSON readiness report saying which one and why), or the readiness check timed out after 30 seconds (`application/problem+json`).',
          content: {
            ...jsonContent(readinessSchema, {
              status: 'unavailable',
              checks: [
                { name: 'database', ok: true, duration_ms: 2 },
                {
                  name: 'object store',
                  ok: false,
                  duration_ms: 12,
                  detail:
                    'Bucket versioning is required by configuration, but the bucket reports "none".',
                },
                { name: 'queue', ok: true, duration_ms: 1 },
              ],
            }),
            ...timeoutProblemContent,
          },
        },
        500: serverProblems[500],
      },
    }),
    async (c) => {
      const report = await deps.readiness.check()
      return c.json(report, report.status === 'ok' ? 200 : 503, noStore)
    },
  )

  return routes
}
