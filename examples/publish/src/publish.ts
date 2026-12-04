// Publishes the Markdown files of a folder as documents of a collection, and
// finds them again: the smallest application that works with Blueprint.
//
//   bun examples/publish/src/publish.ts publish checkout ./examples/publish/notes
//   bun examples/publish/src/publish.ts search "nightly sweep"
//   bun examples/publish/src/publish.ts show applications/checkout/handbook/2026-11.md
//
// It reads the address of the service and its token from BLUEPRINT_URL and
// BLUEPRINT_TOKEN. Every call is typed from the OpenAPI document
// (src/api.d.ts), and every error is read as the problem document it is.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { blueprint, type Client, explain } from './client'

const USAGE =
  'Usage: bun examples/publish/src/publish.ts publish <collection slug> <folder> | search <query> | show <path>'

const [command, argument, folder] = process.argv.slice(2)

/** The collection the documents live in, made when it is not there yet. */
async function collectionOf(client: Client, slug: string): Promise<string> {
  // A kind is written as its segment in a URL (`applications`) and as itself in JSON (`application`).
  const found = await client.GET('/v1/collections/{kind}/{slug}', {
    params: { path: { kind: 'applications', slug } },
  })
  if (!found.error) return found.data.collection.address
  if (found.response.status !== 404) throw new Error(explain(found.error))
  const made = await client.POST('/v1/collections', {
    body: { kind: 'application', slug, name: slug, owners: ['handbook'] },
  })
  if (made.error) throw new Error(explain(made.error))
  return made.data.collection.address
}

/** Writes one file to its path: a creation when nothing is there, and a replacement that names the revision it read when a document is. */
async function publishOne(client: Client, path: string, content: string): Promise<string> {
  const found = await client.GET('/v1/resolve', { params: { query: { reference: path } } })
  if (found.error) {
    if (found.response.status !== 404) throw new Error(explain(found.error))
    const created = await client.POST('/v1/documents', { body: { path, content } })
    if (created.error) throw new Error(explain(created.error))
    return 'created'
  }
  // The answer said which revision is current, in its ETag. The replacement
  // names it: if another write landed in between, this one is a 412 and not
  // a change written over. A file that is the same makes no version.
  const etag = found.response.headers.get('ETag')
  if (etag === null) throw new Error(`The answer of /v1/resolve carried no ETag for ${path}`)
  const before = found.data.document.revision
  const replaced = await client.PUT('/v1/documents/{id}/content', {
    params: { path: { id: found.data.document.id }, header: { 'If-Match': etag } },
    body: { content, change_note: 'Published from the handbook' },
  })
  if (replaced.error) throw new Error(explain(replaced.error))
  const after = replaced.data.document.revision
  return after === before ? 'unchanged' : `replaced, at revision ${after}`
}

async function main(): Promise<void> {
  const client = blueprint()
  if (command === 'publish' && argument !== undefined && folder !== undefined) {
    const address = await collectionOf(client, argument)
    for (const name of (await readdir(folder)).sort()) {
      if (!name.endsWith('.md')) continue
      const content = await readFile(join(folder, name), 'utf8')
      const path = `${address}/handbook/${name}`
      console.log(`${path}: ${await publishOne(client, path, content)}`)
    }
    return
  }
  if (command === 'search' && argument !== undefined) {
    const found = await client.GET('/v1/search', { params: { query: { q: argument } } })
    if (found.error) throw new Error(explain(found.error))
    for (const { document, score } of found.data.results) {
      console.log(`${document.path}  ${score}`)
    }
    return
  }
  if (command === 'show' && argument !== undefined) {
    const resolved = await client.GET('/v1/resolve', {
      params: { query: { reference: argument } },
    })
    if (resolved.error) throw new Error(explain(resolved.error))
    const read = await client.GET('/v1/documents/{id}', {
      params: { path: { id: resolved.data.document.id } },
    })
    if (read.error) throw new Error(explain(read.error))
    const { header, revision } = read.data.document
    console.log(`${header.title}  (${header.status}, revision ${revision})`)
    return
  }
  throw new Error(USAGE)
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
