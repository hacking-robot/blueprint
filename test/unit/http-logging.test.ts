import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { AppEnv } from '../../src/domain/http'
import { requestLogging } from '../../src/obs/http'
import type { Logger } from '../../src/obs/logger'

/** What the middleware gives the logger for a request, and the level it gives it at. */
type Line = {
  level: string
  method: string
  path: string
  status: number
  duration_ms: number
}

/** An application whose routes answer as the service does, and the lines its logger wrote. */
function logged() {
  const lines: Line[] = []
  const write = (level: string, fields: Omit<Line, 'level'>) => lines.push({ level, ...fields })
  const logger = {
    child: () => logger,
    debug: (fields: Omit<Line, 'level'>) => write('debug', fields),
    info: (fields: Omit<Line, 'level'>) => write('info', fields),
  } as unknown as Logger
  const app = new Hono<AppEnv>()
  app.use(requestLogging(logger))
  app.get('/healthz', () => new Response('ok'))
  app.get('/readyz', () => new Response('ok'))
  app.get('/v1/whoami', () => new Response('{}'))
  // A file of the portal that the browser holds already, and one it is sent.
  app.get('/held', () => new Response(null, { status: 304 }))
  app.get('/sent', () => new Response('<!doctype html>'))
  return { app, lines }
}

describe('the request log', () => {
  test('writes a line at info for a request, with its method, its path and its status', async () => {
    const { app, lines } = logged()
    await app.request('/v1/whoami')
    expect(lines).toEqual([
      {
        level: 'info',
        method: 'GET',
        path: '/v1/whoami',
        status: 200,
        duration_ms: expect.any(Number),
      },
    ])
  })

  test('logs the probes at debug, and a 304 as well: there is one for every file a browser holds', async () => {
    const { app, lines } = logged()
    await app.request('/healthz')
    await app.request('/readyz')
    await app.request('/held', { headers: { 'If-None-Match': '"x"' } })
    await app.request('/sent')
    expect(lines.map((line) => `${line.level} ${line.path} ${line.status}`)).toEqual([
      'debug /healthz 200',
      'debug /readyz 200',
      'debug /held 304',
      'info /sent 200',
    ])
  })
})
