import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { scopes } from '../../src/domain/auth/scopes'
import { etagOf } from '../../src/domain/documents'
import { ifMatch, SCOPES } from '../../web/src/api/client'
import { SIGNING_IN, USER_MANUAL } from '../../web/src/links'

const REPOSITORY = join(import.meta.dir, '..', '..')
const SNAPSHOT = 'test/contract/snapshots/openapi.json'
const TYPES = 'web/src/api/schema.d.ts'

/**
 * Says whether the types the client of the portal is typed from are the ones
 * the document of the snapshot writes: `--check` compares, and writes nothing.
 * The same call as `bun run types` in `web/`.
 */
async function checkTypes(): Promise<void> {
  const generated = Bun.spawn(
    [
      'bunx',
      'openapi-typescript',
      SNAPSHOT,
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
  if (code !== 0) {
    throw new Error(
      `${TYPES} is not what the snapshot writes. Run \`bun run --cwd web types\`. openapi-typescript said: ${said}`,
    )
  }
}

describe('the portal is held to the API', () => {
  test('its client is typed from the document the service is held to', async () => {
    await checkTypes()
  })

  test('the scopes it knows are those of the service, and those its document lists', async () => {
    const document = (await Bun.file(join(REPOSITORY, SNAPSHOT)).json()) as {
      components: {
        schemas: { Principal: { properties: { scopes: { items: { enum: string[] } } } } }
      }
    }
    const listed = document.components.schemas.Principal.properties.scopes.items.enum
    expect([...SCOPES]).toEqual([...scopes])
    expect([...SCOPES].map(String)).toEqual(listed)
  })

  test('names a revision of a document as the service does, in If-Match', () => {
    for (const [id, revision] of [
      ['d_01', 1],
      ['a'.repeat(64), 42],
      ['doc-with-dashes_and.dots', 9_007],
    ] as const) {
      expect(ifMatch({ id, revision })).toBe(etagOf({ id, revision }))
    }
    expect(ifMatch({ id: 'd_01', revision: 3 })).toBe('"d_01-r3"')
  })

  test('links to pages of the manual that are in the repository, at the address the product is one repository at', () => {
    for (const link of [USER_MANUAL, SIGNING_IN]) {
      const { origin, pathname } = new URL(link)
      expect(origin, link).toBe('https://github.com')
      // Read on GitHub at `main`, as the portal links to it (plan.md, decision 11).
      expect(pathname, link).toMatch(
        /^\/hacking-robot\/blueprint\/blob\/main\/(docs\/manual\/[a-z-]+\.md)$/,
      )
      const page = /\/blob\/main\/(.+)$/.exec(pathname)?.[1]
      if (page === undefined) throw new Error(`${link} names no page`)
      expect(
        existsSync(join(REPOSITORY, page)),
        `${link} names a page that is not in the repository`,
      ).toBe(true)
    }
    // The manual is where R1.D1 put it.
    expect(USER_MANUAL).toBe(
      'https://github.com/hacking-robot/blueprint/blob/main/docs/manual/index.md',
    )
  })
})
