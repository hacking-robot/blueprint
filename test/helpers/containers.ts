import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers'

export const RUSTFS_IMAGE = 'rustfs/rustfs:1.0.7'

/** Root credentials of the throwaway store of a test. */
export const LOCAL_S3_CREDENTIALS = { accessKeyId: 'rustfsadmin', secretAccessKey: 'rustfsadmin' }

/** The region both sides must agree on: RustFS rejects a bucket in another region. */
export const LOCAL_S3_REGION = 'us-east-1'

export interface LocalObjectStore {
  endpoint: string
  container: StartedTestContainer
  stop(): Promise<void>
}

/** A fresh RustFS, reached by its mapped port. RustFS is the local S3 of the development stack. */
export async function startRustFS(): Promise<LocalObjectStore> {
  const container = await new GenericContainer(RUSTFS_IMAGE)
    .withEnvironment({
      RUSTFS_ACCESS_KEY: LOCAL_S3_CREDENTIALS.accessKeyId,
      RUSTFS_SECRET_KEY: LOCAL_S3_CREDENTIALS.secretAccessKey,
      RUSTFS_REGION: LOCAL_S3_REGION,
      RUSTFS_CONSOLE_ENABLE: 'false',
    })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp('/health', 9000))
    .withStartupTimeout(60_000)
    .start()
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(9000)}`
  return {
    endpoint,
    container,
    stop: async () => {
      await container.stop()
    },
  }
}
