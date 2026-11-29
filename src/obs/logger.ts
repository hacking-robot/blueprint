import { type Logger, pino } from 'pino'
import type { Config } from '../config'
import { SERVICE_NAME, SERVICE_VERSION } from '../domain/service'

export type { Logger }

/**
 * The service logger: one JSON object per line on stdout, which is what a
 * log collector reads. `LOG_FORMAT=pretty` makes the output readable in a
 * terminal instead; it needs `pino-pretty`, a development dependency that is
 * not in the image, so the image only ever logs JSON.
 */
export function createLogger(config: Pick<Config, 'logLevel' | 'logFormat'>): Logger {
  const destination =
    config.logFormat === 'pretty'
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              ignore: 'pid,hostname,service,version',
              translateTime: 'SYS:HH:MM:ss.l',
              singleLine: true,
            },
          },
        }
      : {}
  return pino({
    name: SERVICE_NAME,
    level: config.logLevel,
    base: { service: SERVICE_NAME, version: SERVICE_VERSION },
    ...destination,
  })
}
