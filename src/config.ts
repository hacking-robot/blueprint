import { z } from 'zod'
import { parseStoredPassword } from './domain/auth/passwords'

/** One configuration problem: the variable and what is wrong with its value. */
export interface ConfigIssue {
  name: string
  message: string
}

/** Thrown at start-up when the environment does not validate. Lists every problem. */
export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[]

  constructor(issues: readonly ConfigIssue[]) {
    super(
      `Invalid configuration:\n${issues.map((issue) => `  ${issue.name}: ${issue.message}`).join('\n')}`,
    )
    this.name = 'ConfigError'
    this.issues = issues
  }
}

/** A human account, from one `name:password-hash` entry of `AUTH_BASIC_USERS`. */
export interface BasicUser {
  name: string
  passwordHash: string
}

export interface Config {
  nodeEnv: 'production' | 'development' | 'test'
  isProduction: boolean
  /**
   * `api` serves HTTP and nothing else; `all` also runs the worker that
   * takes jobs from the queue, in the same process, which is how the local
   * stack runs; `worker` runs the worker and opens no port (D-11).
   */
  role: 'api' | 'all' | 'worker'
  port: number
  databaseUrl: string
  s3: {
    /** Omitted for AWS S3, where the SDK uses the region's endpoint. */
    endpoint: string | undefined
    region: string
    bucket: string
    /** Omitted when the AWS credential chain provides them, as on EC2. */
    accessKeyId: string | undefined
    secretAccessKey: string | undefined
    forcePathStyle: boolean
    checksumMode: 'WHEN_SUPPORTED' | 'WHEN_REQUIRED'
    requireVersioning: boolean
  }
  gcMode: 'soft' | 'hard'
  ai: {
    provider: 'bedrock' | 'fastembed'
    bedrock: {
      region: string
      embedModel: string
      embedDimensions: 256 | 512 | 1024
      maxRpm: number
    }
  }
  embeddingCacheDir: string | undefined
  chat: {
    provider: 'glm-coding-plan' | 'bedrock' | undefined
    zhipuApiKey: string | undefined
  }
  auth: {
    basicUsers: readonly BasicUser[]
  }
  publicBaseUrl: string
  /** The portal (D-17). Off, nothing of it is served and the API's routes are as without it. */
  portal: {
    /** `PORTAL_ENABLED`: whether the process serves the files of the portal from its own origin. */
    enabled: boolean
    /** `PORTAL_API_BASE_URL`: where the portal sends its calls. Empty means the origin that serves the portal. */
    apiBaseUrl: string
  }
  limits: {
    documentBytes: number
    assetBytes: number
  }
  retentionDeletedDays: number
  /** What ends a job of the worker that overruns (plan.md, decision 29): how long it may run, and by how much the memory of the process may grow while it runs. */
  job: {
    timeoutSeconds: number
    memoryLimitMb: number
  }
  /** `/readyz` is not ready when a job due for a worker has waited longer than this (FR-O1). */
  queueMaxLagSeconds: number
  logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent'
  /** `pretty` is for a service run on the host; logs that are collected are `json`, as the containers log. */
  logFormat: 'json' | 'pretty'
}

export type ConfigResult = { config: Config } | { issues: ConfigIssue[] }

const MiB = 1024 * 1024

/** Credentials of the local object store, used outside production when none are given. */
const LOCAL_S3_ENDPOINT = 'http://localhost:9000'
const LOCAL_S3_CREDENTIAL = 'rustfsadmin'
const LOCAL_DATABASE_URL = 'postgres://blueprint:blueprint@localhost:5432/blueprint'

const httpUrl = (what: string) =>
  z.url({ protocol: /^https?$/, error: `must be an http or https URL (${what})` })
const optionalText = z.string().min(1, 'must not be empty').optional()
const wholeNumber = (what: string) =>
  z.coerce
    .number({ error: `must be a whole number (${what})` })
    .int(`must be a whole number (${what})`)
/** A switch read from the environment, in its usual spellings. `bun run dev` reads the switch of the portal with it too. */
export const booleanSetting = z.stringbool()

const schema = z.object({
  NODE_ENV: z.enum(['production', 'development', 'test']).default('development'),
  ROLE: z.enum(['api', 'all', 'worker']).default('all'),
  PORT: wholeNumber('the HTTP port')
    .min(1, 'must be between 1 and 65535')
    .max(65535, 'must be between 1 and 65535')
    .default(3000),
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'must be a PostgreSQL connection URL')
    .optional(),
  S3_ENDPOINT: httpUrl('the object store endpoint').optional(),
  S3_REGION: z.string().min(1, 'must not be empty').default('us-east-1'),
  S3_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be a valid bucket name')
    .optional(),
  S3_ACCESS_KEY_ID: optionalText,
  S3_SECRET_ACCESS_KEY: optionalText,
  S3_FORCE_PATH_STYLE: booleanSetting.optional(),
  S3_CHECKSUM_MODE: z.enum(['WHEN_SUPPORTED', 'WHEN_REQUIRED']).default('WHEN_SUPPORTED'),
  S3_REQUIRE_VERSIONING: booleanSetting.optional(),
  GC_MODE: z.enum(['soft', 'hard']).default('soft'),
  AI_PROVIDER: z.enum(['bedrock', 'fastembed']).default('fastembed'),
  BEDROCK_REGION: z.string().min(1, 'must not be empty').default('us-east-2'),
  BEDROCK_EMBED_MODEL: z
    .string()
    .min(1, 'must not be empty')
    .default('amazon.titan-embed-text-v2:0'),
  BEDROCK_EMBED_DIMENSIONS: z
    .preprocess(
      (input) => (typeof input === 'string' ? Number(input) : input),
      z.union([z.literal(256), z.literal(512), z.literal(1024)], 'must be 256, 512 or 1024'),
    )
    .default(512),
  BEDROCK_MAX_RPM: wholeNumber('requests per minute').min(1, 'must be at least 1').default(300),
  MASTRA_FASTEMBED_THREADS: wholeNumber('threads').min(1, 'must be at least 1').optional(),
  EMBEDDING_CACHE_DIR: optionalText,
  CHAT_PROVIDER: z.enum(['glm-coding-plan', 'bedrock']).optional(),
  ZHIPU_API_KEY: optionalText,
  AUTH_BASIC_USERS: z.string().default(''),
  PUBLIC_BASE_URL: httpUrl('the public base URL').optional(),
  PORTAL_ENABLED: booleanSetting.default(false),
  PORTAL_API_BASE_URL: httpUrl('the backend the portal calls').optional(),
  MAX_DOCUMENT_BYTES: wholeNumber('a number of bytes')
    .min(1, 'must be at least 1')
    .default(2 * MiB),
  MAX_ASSET_BYTES: wholeNumber('a number of bytes')
    .min(1, 'must be at least 1')
    .default(25 * MiB),
  RETENTION_DELETED_DAYS: wholeNumber('a number of days').min(1, 'must be at least 1').default(30),
  JOB_TIMEOUT_SECONDS: wholeNumber('seconds').min(1, 'must be at least 1').default(30),
  // A document of 50 KB makes the heap of its thread hold about 110 MB once it is read: less than this would end the job of most documents.
  JOB_MEMORY_LIMIT_MB: wholeNumber('megabytes').min(256, 'must be at least 256').default(2048),
  QUEUE_MAX_LAG_SECONDS: wholeNumber('seconds').min(1, 'must be at least 1').default(60),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),
})

const ACCOUNT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/

/**
 * Reads `name:password-hash` pairs separated by commas. A password is a hash
 * everywhere but in development, where plain text is tolerated (FR-U8). A
 * message never repeats a password, so it can be shown in a log.
 */
function parseBasicUsers(
  value: string,
  issues: ConfigIssue[],
  isProduction: boolean,
): readonly BasicUser[] {
  const users: BasicUser[] = []
  for (const entry of value.split(',')) {
    const trimmed = entry.trim()
    if (trimmed === '') continue
    const separator = trimmed.indexOf(':')
    const name = separator === -1 ? '' : trimmed.slice(0, separator)
    const passwordHash = separator === -1 ? '' : trimmed.slice(separator + 1)
    if (separator === -1) {
      issues.push({
        name: 'AUTH_BASIC_USERS',
        message: `entry "${trimmed}" is not a name and a password hash joined by a colon`,
      })
      continue
    }
    if (!ACCOUNT_NAME.test(name)) {
      issues.push({
        name: 'AUTH_BASIC_USERS',
        message: `the name "${name}" of an entry must match ${ACCOUNT_NAME}`,
      })
      continue
    }
    if (passwordHash === '') {
      issues.push({ name: 'AUTH_BASIC_USERS', message: `the password of "${name}" is empty` })
      continue
    }
    const stored = parseStoredPassword(passwordHash)
    if (stored.kind === 'malformed') {
      issues.push({
        name: 'AUTH_BASIC_USERS',
        message: `the password of "${name}" starts like a hash and is not well formed; hash it again with bun run hash-password`,
      })
      continue
    }
    if (isProduction && stored.kind === 'plaintext') {
      issues.push({
        name: 'AUTH_BASIC_USERS',
        message: `the password of "${name}" is in plain text; production starts only with hashed passwords (bun run hash-password)`,
      })
      continue
    }
    users.push({ name, passwordHash })
  }
  return users
}

/**
 * Validates the environment. Outside production, the variables of the local
 * stack have defaults, so `bun run dev` needs no `.env` file. Production has
 * to state what the defaults would guess.
 */
export function parseConfig(env: Record<string, string | undefined>): ConfigResult {
  const given = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ''),
  )
  const parsed = schema.safeParse(given)
  if (!parsed.success) {
    return {
      issues: parsed.error.issues.map((issue) => ({
        name: issue.path.join('.'),
        message: issue.message,
      })),
    }
  }

  const value = parsed.data
  const isProduction = value.NODE_ENV === 'production'
  const issues: ConfigIssue[] = []
  if (isProduction) {
    if (value.DATABASE_URL === undefined) {
      issues.push({ name: 'DATABASE_URL', message: 'is required in production' })
    }
    if (value.S3_BUCKET === undefined) {
      issues.push({ name: 'S3_BUCKET', message: 'is required in production' })
    }
    if (value.PUBLIC_BASE_URL === undefined) {
      issues.push({
        name: 'PUBLIC_BASE_URL',
        message: 'is required in production: resolved links are built from it',
      })
    }
    // NFR-7: in production, embeddings are computed by AWS Bedrock and never by the local model.
    if (value.AI_PROVIDER === 'fastembed') {
      issues.push({
        name: 'AI_PROVIDER',
        message:
          'must be bedrock in production, because the local embedding model stays on the development machine',
      })
    }
  }

  const basicUsers = parseBasicUsers(value.AUTH_BASIC_USERS, issues, isProduction)
  if (issues.length > 0) return { issues }

  const endpoint = value.S3_ENDPOINT ?? (isProduction ? undefined : LOCAL_S3_ENDPOINT)
  const localCredentials = !isProduction && endpoint !== undefined

  return {
    config: {
      nodeEnv: value.NODE_ENV,
      isProduction,
      role: value.ROLE,
      port: value.PORT,
      databaseUrl: value.DATABASE_URL ?? LOCAL_DATABASE_URL,
      s3: {
        endpoint,
        region: value.S3_REGION,
        bucket: value.S3_BUCKET ?? 'blueprint',
        accessKeyId: value.S3_ACCESS_KEY_ID ?? (localCredentials ? LOCAL_S3_CREDENTIAL : undefined),
        secretAccessKey:
          value.S3_SECRET_ACCESS_KEY ?? (localCredentials ? LOCAL_S3_CREDENTIAL : undefined),
        forcePathStyle: value.S3_FORCE_PATH_STYLE ?? endpoint !== undefined,
        checksumMode: value.S3_CHECKSUM_MODE,
        // NFR-4 relies on bucket versioning, so production requires it unless told otherwise.
        requireVersioning: value.S3_REQUIRE_VERSIONING ?? isProduction,
      },
      gcMode: value.GC_MODE,
      ai: {
        provider: value.AI_PROVIDER,
        bedrock: {
          region: value.BEDROCK_REGION,
          embedModel: value.BEDROCK_EMBED_MODEL,
          embedDimensions: value.BEDROCK_EMBED_DIMENSIONS,
          maxRpm: value.BEDROCK_MAX_RPM,
        },
      },
      embeddingCacheDir: value.EMBEDDING_CACHE_DIR,
      chat: { provider: value.CHAT_PROVIDER, zhipuApiKey: value.ZHIPU_API_KEY },
      auth: { basicUsers },
      publicBaseUrl: value.PUBLIC_BASE_URL ?? `http://localhost:${value.PORT}`,
      portal: { enabled: value.PORTAL_ENABLED, apiBaseUrl: value.PORTAL_API_BASE_URL ?? '' },
      limits: {
        documentBytes: value.MAX_DOCUMENT_BYTES,
        assetBytes: value.MAX_ASSET_BYTES,
      },
      retentionDeletedDays: value.RETENTION_DELETED_DAYS,
      job: {
        timeoutSeconds: value.JOB_TIMEOUT_SECONDS,
        memoryLimitMb: value.JOB_MEMORY_LIMIT_MB,
      },
      queueMaxLagSeconds: value.QUEUE_MAX_LAG_SECONDS,
      logLevel: value.LOG_LEVEL,
      logFormat: value.LOG_FORMAT,
    },
  }
}

/** Loads the configuration of the process, or stops it with every problem listed. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = parseConfig(env)
  if ('issues' in result) throw new ConfigError(result.issues)
  return result.config
}
