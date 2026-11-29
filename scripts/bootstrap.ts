import { loadConfig } from '../src/config'
import { createLogger } from '../src/obs/logger'
import { defaultLifecycleRules } from '../src/storage/blob/lifecycle'
import { S3BlobStore } from '../src/storage/blob/s3'
import { createS3Client } from '../src/storage/blob/s3-client'

// `bun run bootstrap`: makes sure the bucket exists and carries the settings every
// bucket of the service must have (architecture, section 5.3). Safe to repeat.
// The Compose stack runs it as the `s3-init` job, before the API starts.
const config = loadConfig()
const logger = createLogger(config)
const store = new S3BlobStore({
  client: createS3Client(config.s3),
  bucket: config.s3.bucket,
  region: config.s3.region,
  logger,
})

const created = await store.ensureBucket()
await store.enableVersioning()
await store.setLifecycle(defaultLifecycleRules())
const { versioning } = await store.describeBucket()

logger.info(
  {
    bucket: config.s3.bucket,
    created: created === 'created',
    versioning,
    lifecycleRules: defaultLifecycleRules().map((rule) => rule.ID),
  },
  'bucket is ready',
)
