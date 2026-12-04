# A typed client

Every operation of the API, with every path and query parameter, every body and every answer, is described in one OpenAPI document, which the service itself serves. From that document a generator writes the types of TypeScript, and a small library makes the calls with them: a path that does not exist, a parameter that is misspelt and a body of the wrong shape are then errors of the compiler, found before anything is sent.

This page shows how, and walks through the smallest application that works with Blueprint. It publishes the Markdown files of a folder as documents of a collection, and finds them again. The application is in the repository, as `examples/publish`, and every file of it is shown here. Every answer and every output shown is the one the service gives: a test sends the request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. The document

The document needs no credentials:

```http
GET /v1/openapi.json
```

```http
200 OK
Content-Type: application/json

{
  "openapi": "3.1.0",
  "info": {
    "title": "Blueprint API",
    "version": "<version>"
  }
}
```

It has six parts: `openapi`, `info`, `servers`, `tags`, `components` and `paths`. Each operation in `paths` names the schema of its parameters, of its body and of each of its answers, and every schema is in `components`. One schema is there for every operation: `Problem`, the [problem details document](errors.md#2-the-shape-of-an-error) that every error is, which is what lets a typed client read an error as what it is, and not as a failure to parse.

The reference at `/docs` of a running service is shown from the same document. When no service is running, the document as this release serves it is in the repository, as [openapi.json](../../test/contract/snapshots/openapi.json).

## 2. A project of one's own

Two packages make the client. Both are on npm, and neither is tied to Blueprint:

| Package | What it does | In the project |
|---|---|---|
| `openapi-typescript` | Writes the types from the document | A dev dependency: it runs when the types are generated, and never in the application |
| `openapi-fetch` | Makes the calls, typed by the generated file | A dependency: it is what the application calls |

A new project starts with `bun init`, which writes a `package.json`, a `tsconfig.json` with the settings the type checker of Bun needs, and a script named `typecheck` that runs it. It asks for a name and an entry point; `-y` takes its defaults. In the folder of the project:

```sh
bun init -y
```

```sh
bun add openapi-fetch
```

```sh
bun add --dev openapi-typescript 'typescript@^5'
```

The types are checked from then on by `bun run typecheck`, the script `bun init` wrote: it runs `bun check` over the project, and it is what says that a path, a parameter or a body is not what the document has. The application of this page passes it without a comment.

`openapi-typescript` 7 reads the document with TypeScript 5, as its own package says. A project made with `bun init` on Bun 1.4 names TypeScript 7 as a peer instead, and under it the generator stops before it writes anything, with `Cannot read properties of undefined (reading 'createKeywordTypeNode')`. The dev dependency of TypeScript 5 in the third command is what keeps it running there.

This page is checked with `openapi-typescript` 7.13.0 and `openapi-fetch` 0.17.0, which the repository names for its own copy of the application. A later version may write the types a little differently; what they say of the API is the same, since the document is what says it.

## 3. Generate the types

Tell the shell where the service is. On the local stack of the [quick start](quick-start.md) that is:

```sh
export BLUEPRINT_URL=http://localhost:3000
```

Then, in the folder of the project, read the document from the service and write the types:

<!-- check: { "cwd": "examples/publish" } -->
```sh
bunx openapi-typescript "$BLUEPRINT_URL/v1/openapi.json" -o src/api.d.ts --default-non-nullable false
```

```output
✨ openapi-typescript 7.13.0
🚀 <base>/v1/openapi.json → src/api.d.ts [<ms>ms]
```

The file is `src/api.d.ts`. It exports `paths`, with every operation, and `components`, with every schema: `paths` is what the client is made from, and `components['schemas']['Problem']` is the type of every error.

Generate it again whenever the service changes. The same command with `--check` at the end says whether the file is out of date, writes nothing, and ends with the code 1 when it is; that is what a pipeline runs.

The last option makes one line of the file different. The document gives `labels` of a new collection a default, an empty set, which is what the service stores when the field is not sent. By default the generator writes a field that has a default as one that must be sent. With `--default-non-nullable false` it is optional, as it is for the service.

## 4. A client and its token

The application needs a service client. This one may read and write documents, create the collection, and search:

```sh
bun run create-client --name publish-bot --scopes docs:read,docs:write,collections:admin,search
```

```output
{
  "client": {
    "id": "<publish-bot.id>",
    "name": "publish-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin",
      "search"
    ],
    "created_at": "<publish-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

Give the token to the shell as well:

```sh
export BLUEPRINT_TOKEN=<token>
```

[Credentials and scopes](credentials.md) says what a client is, what the scopes allow, and how to revoke one.

## 5. The client

Three lines make a client, typed from the generated file. The rest of this file reads the two settings of the shell, and turns a problem details document into one line:

```ts path=examples/publish/src/client.ts
import createClient from 'openapi-fetch'
import type { components, paths } from './api'

/** The address of the service, from `BLUEPRINT_URL`: `http://localhost:3000` for a local stack. */
export function serviceUrl(): string {
  const url = process.env.BLUEPRINT_URL
  if (url === undefined || url === '') {
    throw new Error('Set BLUEPRINT_URL to the address of the service, as http://localhost:3000')
  }
  return url
}

/**
 * A client of the API. Its calls are typed from the OpenAPI document: a path,
 * its parameters and its body are checked before it runs.
 */
export function blueprint() {
  const token = process.env.BLUEPRINT_TOKEN
  if (token === undefined || token === '') {
    throw new Error('Set BLUEPRINT_TOKEN to the token of a service client')
  }
  return createClient<paths>({
    baseUrl: serviceUrl(),
    headers: { Authorization: `Bearer ${token}` },
  })
}

export type Client = ReturnType<typeof blueprint>

/** Every error of the API is a problem details document. This is its shape, as the document gives it. */
export type Problem = components['schemas']['Problem']

/** One line that says what went wrong, and the identifier to quote when reporting it. */
export function explain(problem: Problem): string {
  const said = problem.detail === undefined ? problem.title : `${problem.title}: ${problem.detail}`
  const fields = (problem.errors ?? [])
    .map((issue) => ` [${issue.path}: ${issue.message}]`)
    .join('')
  return `${problem.status} ${said}${fields} [request ${problem.request_id}]`
}
```

## 6. The application

The application is one file. It has three commands: `publish` writes every Markdown file of a folder to its path in a collection, creating the collection when it is not there yet; `search` runs a keyword search; `show` resolves a path to a document and prints its title:

```ts path=examples/publish/src/publish.ts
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
```

What a call looks like is the same everywhere. The path is the key of `paths`, and it is checked as one: a path the document does not have is an error of the compiler. Its parameters are typed where the document puts them, in `path`, in `query` and in `header`. What a call answers is an object with `data` and with `error`: one of the two is there, by whether the status was a success, and the compiler makes the code tell them apart, as `if (found.error)` does. The type of `error` is `Problem`, with the fields of the document.

Three things in the application are worth reading twice:

- **A replacement names the revision it read.** `/v1/resolve` answers with the current revision of a document, in its `ETag` header. The replacement sends it as `If-Match`. When another write landed in between, the service answers `412` and writes nothing, instead of writing over a change nobody read. [Versions](versions.md) says what a version is and how to list them.
- **A file that is the same makes no version.** A replacement whose file is the one already stored is answered with the document as it is, at the revision it has: the application prints `unchanged`, and the history of the document is not filled with a version per run.
- **A collection is made once.** The application reads the collection first, and creates it only on a `404`. A second run finds it there. The kind of a collection is written as its segment in a URL, `applications`, and as itself in JSON, `application`. For a collection of another kind, two things change, and both together: the segment, as `initiatives` in `/v1/collections/{kind}/{slug}`, and the kind in the body, `initiative`. The folder the files go under, `handbook` here, is the start of their path.

## 7. Two files to publish

The folder `notes` holds two release notes. Each is a Markdown document whose first lines are its header:

```markdown path=examples/publish/notes/2026-11.md
---
title: "Release notes of 2026-11"
type: guide
owners: [payments-platform]
tags: [release-notes]
summary: >-
  What changed in the checkout service in November.
guide: {}
---

# Release notes of 2026-11

- Payments that arrive late are reconciled against the ledger.
- A release is signed off from the pipeline, and approved by a person.
```

```markdown path=examples/publish/notes/2026-12.md
---
title: "Release notes of 2026-12"
type: guide
owners: [payments-platform]
tags: [release-notes]
summary: >-
  What changed in the checkout service in December.
guide: {}
---

# Release notes of 2026-12

- A nightly sweep clears the suspense balances overnight.
- The runbooks of the collection are linked from every release.
```

The header names what a document needs, and two fields more. It needs a `title`, a `type`, its `owners` and the block of its type, `guide: {}`: the block is there even when it is empty, and a header that leaves it out is refused. The two more are a `tags` list, which a search and a listing filter on, and a `summary`, which the service would otherwise take from the first paragraph of the body. What a path may hold, and where the collection comes from, is in [Documents](documents.md#6-a-path-names-one-document): the collection is not named in the header, since it is read from the path the file is written to. [The header](header.md) goes through every field.

## 8. Run it

From the folder of the project:

<!-- check: { "cwd": "examples/publish" } -->
```sh
bun src/publish.ts publish checkout ./notes
```

```output
applications/checkout/handbook/2026-11.md: created
applications/checkout/handbook/2026-12.md: created
```

The collection `checkout` was not there, so the application made it, and wrote each file under its `handbook` folder. Run it again, and nothing is written:

<!-- check: { "cwd": "examples/publish" } -->
```sh
bun src/publish.ts publish checkout ./notes
```

```output
applications/checkout/handbook/2026-11.md: unchanged
applications/checkout/handbook/2026-12.md: unchanged
```

Every write makes a job for the worker, which indexes the document: [Jobs and the index](jobs.md) says what it does. A local stack started with `bun run dev` runs the worker in the same process, and the two documents are indexed within moments; there `bun run worker` finds nothing left to do. Where the service runs without a worker (`ROLE=api`), empty the queue from a shell, once:

```sh
bun run worker
```

```output
2 jobs: 2 done.
```

Now the documents are found by search:

<!-- check: { "cwd": "examples/publish" } -->
```sh
bun src/publish.ts search "nightly sweep"
```

```output
applications/checkout/handbook/2026-12.md  <score>
```

A result is the document itself, as a read of it shows it, with its `score` and its `snippets`, the excerpts that hold what was looked for. [Search](search.md) says what a query may hold, how the excerpts of a result are chosen, and how a page of results is walked.

And a path is resolved to the document, with its title and the state of its header:

<!-- check: { "cwd": "examples/publish" } -->
```sh
bun src/publish.ts show applications/checkout/handbook/2026-11.md
```

```output
Release notes of 2026-11  (draft, revision 1)
```

A document that is not there is an error of the API, and the application says which:

<!-- check: { "cwd": "examples/publish", "exitCode": 1 } -->
```sh
bun src/publish.ts show applications/checkout/handbook/nope.md
```

```output
404 Not found: No document exists at this path or identifier. [request <request.id>]
```

The identifier at the end is the one the service gave the request, in `X-Request-Id` and in the body: it is what to quote when reporting a failure. [Errors](errors.md) goes through every status and what to do about it. Without a token in the shell, nothing is sent:

<!-- check: { "cwd": "examples/publish", "exitCode": 1 } -->
```sh
env -u BLUEPRINT_TOKEN bun src/publish.ts show applications/checkout/handbook/2026-11.md
```

```output
Set BLUEPRINT_TOKEN to the token of a service client
```

## 9. What the types check, and what they leave to the caller

The types come from the document, and the document says what is true of every request. What it does not say is not checked, and three things are worth knowing:

| Where | What the type says | What to do |
|---|---|---|
| The header of a document whose file is not Markdown, in `POST /v1/documents` and in `PUT /v1/documents/{id}/content` | `header` is `unknown`: the header has a field per kind of document, and the service checks it by its rules | Send the fields [the header](header.md) names. A document whose header breaks a rule is answered with a `422` whose `errors` name the field and say what is wrong with it, as [Documents](documents.md#8-what-is-refused) shows |
| A query parameter that is a boolean, as `count` of a listing | A string, `"true"` or `"false"`, since that is what a URL carries | Send the string |
| A body of `multipart/form-data`, as an upload of an asset | A plain object with the fields of the form | Build a `FormData`, and give it as the body with `bodySerializer: (body) => body`; a cast is needed, since the type is the object |

A service client never approves a document, whatever it sends: that is a rule of the service, and no type says it. [Credentials and scopes](credentials.md#9-only-a-person-may-approve) says what happens when one tries.

## Where to go from here

The application writes Markdown only. [Documents](documents.md) shows a document of another file type, with its header as JSON, and what the service refuses. [Search](search.md) shows the syntax of a query, the highlighted excerpts of a result, and the filters a search shares with a listing. The reference of every operation is at `/docs` of the service, <http://localhost:3000/docs>.
