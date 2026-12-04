import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { LOCAL_S3_CREDENTIALS, LOCAL_S3_REGION, startRustFS } from '../helpers/containers'
import { filesShown } from '../helpers/guide'
import { runGuide } from '../helpers/guide-stack'

/** Every page of the guide, by its name. A page that is added is listed here, so that one that is missing is seen. */
const PAGES = [
  'docs/guide/assets.md',
  'docs/guide/audit.md',
  'docs/guide/client.md',
  'docs/guide/collections.md',
  'docs/guide/credentials.md',
  'docs/guide/documents.md',
  'docs/guide/errors.md',
  'docs/guide/header.md',
  'docs/guide/index.md',
  'docs/guide/jobs.md',
  'docs/guide/lifecycle.md',
  'docs/guide/links.md',
  'docs/guide/listing.md',
  'docs/guide/quick-start.md',
  'docs/guide/search.md',
  'docs/guide/templates.md',
  'docs/guide/versions.md',
]

const REPOSITORY = join(import.meta.dir, '..', '..')
const TYPES = 'examples/publish/src/api.d.ts'

/**
 * Says with its exit code whether the types the sample application is typed
 * from are the ones the document of the snapshot writes: `--check` compares,
 * and writes nothing.
 */
async function checkTypes(): Promise<number> {
  const generated = Bun.spawn(
    [
      'bunx',
      'openapi-typescript',
      'test/contract/snapshots/openapi.json',
      '-o',
      TYPES,
      '--default-non-nullable',
      'false',
      '--check',
    ],
    { cwd: REPOSITORY, stdout: 'pipe', stderr: 'pipe' },
  )
  const said =
    (await new Response(generated.stdout).text()) + (await new Response(generated.stderr).text())
  const code = await generated.exited
  if (code !== 0) throw new Error(`openapi-typescript --check ended with ${code}: ${said}`)
  return code
}

describe('the files a page shows whole', () => {
  test('are the files of the repository', async () => {
    const shown = await Promise.all(
      PAGES.map(async (page) => ({
        page,
        files: filesShown(await Bun.file(join(REPOSITORY, page)).text()),
      })),
    )
    expect(
      shown.flatMap(({ page, files }) => files.map((file) => `${page}: ${file.path}`)),
    ).toEqual([
      'docs/guide/client.md: examples/publish/src/client.ts',
      'docs/guide/client.md: examples/publish/src/publish.ts',
      'docs/guide/client.md: examples/publish/notes/2026-11.md',
      'docs/guide/client.md: examples/publish/notes/2026-12.md',
    ])
    const differ = shown.flatMap(({ page, files }) =>
      files
        .filter((file) => file.code !== readFileSync(join(REPOSITORY, file.path), 'utf8'))
        .map((file) => `${page}:${file.line}: ${file.path} is shown otherwise than it is`),
    )
    expect(differ).toEqual([])
  })
})

describe('the developer guide', () => {
  // Before the pages run: the page of the typed client writes the file of the
  // types in place, which would hide a file that is behind the document.
  test('the types the sample application is typed from are the ones the document writes', async () => {
    expect(await checkTypes()).toBe(0)
  }, 60_000)

  test('every page gets the answers it shows, from the service and from its scripts', async () => {
    // A page about documents stores files, so the pages have an object store too.
    const [container, store] = await Promise.all([
      new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg18-trixie').start(),
      startRustFS(),
    ])
    const typesBefore = readFileSync(join(REPOSITORY, TYPES), 'utf8')
    try {
      const results = await runGuide({
        postgresUrl: container.getConnectionUri(),
        s3: {
          endpoint: store.endpoint,
          region: LOCAL_S3_REGION,
          accessKeyId: LOCAL_S3_CREDENTIALS.accessKeyId,
          secretAccessKey: LOCAL_S3_CREDENTIALS.secretAccessKey,
        },
      })
      expect(results.map((result) => result.page)).toEqual(PAGES)
      expect(results.filter((result) => result.faults.length > 0)).toEqual([])
    } finally {
      await container.stop()
      await store.stop()
    }
    // What the page reads from its own service, and writes with the command
    // it shows, is the file that is committed.
    expect(readFileSync(join(REPOSITORY, TYPES), 'utf8')).toBe(typesBefore)
  }, 180_000)
})
