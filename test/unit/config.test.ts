import { describe, expect, test } from 'bun:test'
import { type Config, ConfigError, loadConfig, parseConfig } from '../../src/config'

function configOf(env: Record<string, string | undefined>): Config {
  const result = parseConfig(env)
  if ('issues' in result) throw new Error(JSON.stringify(result.issues))
  return result.config
}

function issuesOf(env: Record<string, string | undefined>): string[] {
  const result = parseConfig(env)
  return 'issues' in result ? result.issues.map((issue) => issue.name) : []
}

describe('parseConfig outside production', () => {
  test('defaults to the local stack, so no .env file is needed', () => {
    const config = configOf({})
    expect(config.nodeEnv).toBe('development')
    expect(config.isProduction).toBe(false)
    expect(config.role).toBe('all')
    expect(config.port).toBe(3000)
    expect(config.databaseUrl).toBe('postgres://blueprint:blueprint@localhost:5432/blueprint')
    expect(config.s3).toEqual({
      endpoint: 'http://localhost:9000',
      region: 'us-east-1',
      bucket: 'blueprint',
      accessKeyId: 'rustfsadmin',
      secretAccessKey: 'rustfsadmin',
      forcePathStyle: true,
      checksumMode: 'WHEN_SUPPORTED',
      requireVersioning: false,
    })
    expect(config.gcMode).toBe('soft')
    expect(config.ai).toEqual({
      provider: 'fastembed',
      bedrock: {
        region: 'us-east-2',
        embedModel: 'amazon.titan-embed-text-v2:0',
        embedDimensions: 512,
        maxRpm: 300,
      },
    })
    expect(config.embeddingCacheDir).toBeUndefined()
    expect(config.chat).toEqual({ provider: undefined, zhipuApiKey: undefined })
    expect(config.auth.basicUsers).toEqual([])
    expect(config.publicBaseUrl).toBe('http://localhost:3000')
    expect(config.portal).toEqual({ enabled: false, apiBaseUrl: '' })
    expect(config.limits).toEqual({ documentBytes: 2 * 1024 * 1024, assetBytes: 25 * 1024 * 1024 })
    expect(config.retentionDeletedDays).toBe(30)
    expect(config.job).toEqual({ timeoutSeconds: 30, memoryLimitMb: 2048 })
    expect(config.queueMaxLagSeconds).toBe(60)
    expect(config.logLevel).toBe('info')
    expect(config.logFormat).toBe('json')
  })

  test('reads the variables it is given', () => {
    const config = configOf({
      PORT: '4000',
      ROLE: 'api',
      S3_BUCKET: 'documents',
      S3_REQUIRE_VERSIONING: 'true',
      GC_MODE: 'hard',
      AI_PROVIDER: 'bedrock',
      BEDROCK_EMBED_DIMENSIONS: '256',
      BEDROCK_MAX_RPM: '60',
      MAX_ASSET_BYTES: '1024',
      RETENTION_DELETED_DAYS: '7',
      JOB_TIMEOUT_SECONDS: '5',
      JOB_MEMORY_LIMIT_MB: '512',
      QUEUE_MAX_LAG_SECONDS: '5',
      LOG_LEVEL: 'debug',
      LOG_FORMAT: 'pretty',
      PORTAL_ENABLED: 'true',
      PORTAL_API_BASE_URL: 'https://api.example.com',
    })
    expect(config.role).toBe('api')
    expect(config.port).toBe(4000)
    expect(config.publicBaseUrl).toBe('http://localhost:4000')
    expect(config.s3.bucket).toBe('documents')
    expect(config.s3.requireVersioning).toBe(true)
    expect(config.gcMode).toBe('hard')
    expect(config.ai.provider).toBe('bedrock')
    expect(config.ai.bedrock.embedDimensions).toBe(256)
    expect(config.ai.bedrock.maxRpm).toBe(60)
    expect(config.limits.assetBytes).toBe(1024)
    expect(config.retentionDeletedDays).toBe(7)
    expect(config.job).toEqual({ timeoutSeconds: 5, memoryLimitMb: 512 })
    expect(config.queueMaxLagSeconds).toBe(5)
    expect(config.logLevel).toBe('debug')
    expect(config.logFormat).toBe('pretty')
    expect(config.portal).toEqual({ enabled: true, apiBaseUrl: 'https://api.example.com' })
  })

  test('the portal is off by default, and its address is read when it is given alone', () => {
    expect(configOf({ PORTAL_API_BASE_URL: 'http://localhost:4000' }).portal).toEqual({
      enabled: false,
      apiBaseUrl: 'http://localhost:4000',
    })
  })

  test('reads the worker role, which runs the queue and opens no port (R1.9)', () => {
    expect(configOf({ ROLE: 'worker' }).role).toBe('worker')
  })

  test('treats an empty value as unset', () => {
    expect(configOf({ PORT: '', LOG_LEVEL: '   ' }).port).toBe(3000)
  })

  test('reads the usual spellings of true and false', () => {
    for (const value of ['false', '0', 'no', 'off']) {
      expect(configOf({ S3_REQUIRE_VERSIONING: value }).s3.requireVersioning).toBe(false)
      expect(configOf({ PORTAL_ENABLED: value }).portal.enabled).toBe(false)
    }
    for (const value of ['true', '1', 'yes', 'on']) {
      expect(configOf({ S3_REQUIRE_VERSIONING: value }).s3.requireVersioning).toBe(true)
      expect(configOf({ PORTAL_ENABLED: value }).portal.enabled).toBe(true)
    }
  })

  test('reads human accounts as name and password hash', () => {
    const config = configOf({ AUTH_BASIC_USERS: 'alice:$hash1, bob:$hash2' })
    expect(config.auth.basicUsers).toEqual([
      { name: 'alice', passwordHash: '$hash1' },
      { name: 'bob', passwordHash: '$hash2' },
    ])
  })
})

describe('parseConfig in production', () => {
  const production = { NODE_ENV: 'production' }
  const valid = {
    ...production,
    DATABASE_URL: 'postgres://service:secret@db.internal:5432/blueprint',
    S3_BUCKET: 'blueprint-documents',
    PUBLIC_BASE_URL: 'https://blueprint.example',
    AI_PROVIDER: 'bedrock',
  }

  test('requires the database, the bucket and the public base URL', () => {
    expect(issuesOf(production)).toEqual([
      'DATABASE_URL',
      'S3_BUCKET',
      'PUBLIC_BASE_URL',
      'AI_PROVIDER',
    ])
  })

  test('refuses the local embedding provider, which must not leave the development machine', () => {
    expect(issuesOf({ ...valid, AI_PROVIDER: 'fastembed' })).toEqual(['AI_PROVIDER'])
  })

  test('guesses nothing about the object store: the SDK credential chain applies', () => {
    const config = configOf(valid)
    expect(config.isProduction).toBe(true)
    expect(config.s3).toEqual({
      endpoint: undefined,
      region: 'us-east-1',
      bucket: 'blueprint-documents',
      accessKeyId: undefined,
      secretAccessKey: undefined,
      forcePathStyle: false,
      checksumMode: 'WHEN_SUPPORTED',
      requireVersioning: true,
    })
    expect(config.publicBaseUrl).toBe('https://blueprint.example')
    expect(config.ai.provider).toBe('bedrock')
  })

  test('lets a deployment say that its bucket is not versioned', () => {
    expect(configOf({ ...valid, S3_REQUIRE_VERSIONING: 'false' }).s3.requireVersioning).toBe(false)
  })
})

describe('invalid configuration', () => {
  test('names every variable that is wrong, not only the first', () => {
    const names = issuesOf({
      PORT: 'abc',
      S3_CHECKSUM_MODE: 'sometimes',
      S3_ENDPOINT: 'ftp://files.example',
      BEDROCK_EMBED_DIMENSIONS: '300',
      LOG_LEVEL: 'loud',
      ROLE: 'indexer',
      JOB_TIMEOUT_SECONDS: '0',
      JOB_MEMORY_LIMIT_MB: '128',
      QUEUE_MAX_LAG_SECONDS: 'soon',
    })
    expect(names.sort()).toEqual(
      [
        'ROLE',
        'PORT',
        'S3_ENDPOINT',
        'S3_CHECKSUM_MODE',
        'BEDROCK_EMBED_DIMENSIONS',
        'LOG_LEVEL',
        'JOB_TIMEOUT_SECONDS',
        'JOB_MEMORY_LIMIT_MB',
        'QUEUE_MAX_LAG_SECONDS',
      ].sort(),
    )
  })

  test('rejects a database URL that is not PostgreSQL', () => {
    expect(issuesOf({ DATABASE_URL: 'mysql://db.internal/blueprint' })).toEqual(['DATABASE_URL'])
  })

  test('rejects a bucket name that S3 would reject', () => {
    expect(issuesOf({ S3_BUCKET: 'Blueprint Documents' })).toEqual(['S3_BUCKET'])
  })

  test('refuses a switch that is not spelled as a boolean, and a backend address that is not a URL', () => {
    expect(issuesOf({ PORTAL_ENABLED: 'maybe' })).toEqual(['PORTAL_ENABLED'])
    for (const address of ['api.example.com', 'ftp://api.example.com', 'postgres://x@y/z']) {
      expect(issuesOf({ PORTAL_API_BASE_URL: address })).toEqual(['PORTAL_API_BASE_URL'])
    }
  })

  test('reports a malformed human account', () => {
    const result = parseConfig({ AUTH_BASIC_USERS: 'alice:$hash, bob' })
    expect(result).toMatchObject({
      issues: [{ name: 'AUTH_BASIC_USERS', message: expect.stringContaining('"bob"') }],
    })
  })

  test('refuses a password hash that is not well formed, and does not repeat it', () => {
    const result = parseConfig({ AUTH_BASIC_USERS: 'alice:scrypt$65536$8$1$oops' })
    expect(result).toMatchObject({
      issues: [{ name: 'AUTH_BASIC_USERS', message: expect.stringContaining('not well formed') }],
    })
    expect(JSON.stringify(result)).not.toContain('oops')
  })

  test('refuses an empty password and an account name that is not a slug', () => {
    const result = parseConfig({ AUTH_BASIC_USERS: 'alice:, Alice:pw' })
    expect('issues' in result && result.issues.map((issue) => issue.message)).toEqual([
      'the password of "alice" is empty',
      expect.stringContaining('"Alice"'),
    ])
  })

  test('accepts a plain password outside production, for the local stack', () => {
    expect(configOf({ AUTH_BASIC_USERS: 'alice:correct horse' }).auth.basicUsers).toEqual([
      { name: 'alice', passwordHash: 'correct horse' },
    ])
  })

  test('loadConfig stops start-up with every problem in the message', () => {
    let thrown: unknown
    try {
      loadConfig({ PORT: '-1', LOG_LEVEL: 'loud' })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ConfigError)
    const message = (thrown as Error).message
    expect(message).toContain('PORT:')
    expect(message).toContain('LOG_LEVEL:')
  })
})
