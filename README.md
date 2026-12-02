# Blueprint API

Blueprint stores, versions, indexes and searches R&D documents and their
files. The requirements are in [docs/prd.md](docs/prd.md), the design in
[docs/architecture.md](docs/architecture.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/reference-dark.png">
  <img alt="The API reference at /docs: the server, the authentication and the groups of operations" src="docs/images/reference.png">
</picture>

Runtime and package manager: [Bun](https://bun.sh) 1.4.5. The tests and the
container stack need Docker.

## Run it locally

Everything runs in Docker containers:

```sh
bun install                 # installs exactly what bun.lock records
bun run dev                 # the whole stack, in the foreground; Ctrl-C stops it
```

The service listens on <http://localhost:3000>. An edit to a source file
restarts it. `/docs` shows the API, and `/readyz` says whether the database and
the object store answer, and whether the queue of indexing jobs is keeping up.

Every route under `/v1` needs a service token or an account, except
`GET /v1/openapi.json`, which serves the reference. Make the first token, and
an account, in another terminal while the stack runs:

```sh
bun run create-client --name my-pipeline --scopes docs:read,docs:write
bun run hash-password --name alice
```

The API takes the account entry from the environment: start it with
`AUTH_BASIC_USERS='alice:scrypt$…' bun run dev`, or put the entry in a `.env`
file, in the same single quotes. Without them the shell and Docker Compose
read the `$` of the hash as variables, and the account gets another password.
`bun run compose:infra` starts only the database and the object store,
and `bun run compose:down` removes the containers and keeps their volumes.

## Documentation

- [The developer guide](docs/guide/index.md) is for those who build on the API
  or on MCP. It starts with the [quick start](docs/guide/quick-start.md), from
  an empty checkout to the first calls, and has pages on
  [collections](docs/guide/collections.md), [documents](docs/guide/documents.md),
  [versions](docs/guide/versions.md), [listing](docs/guide/listing.md),
  [search](docs/guide/search.md), [links](docs/guide/links.md),
  [assets](docs/guide/assets.md), [lifecycle](docs/guide/lifecycle.md),
  [jobs](docs/guide/jobs.md), [templates](docs/guide/templates.md) and
  [the audit log](docs/guide/audit.md).
- [The user manual](docs/manual/index.md) is for the people who use the portal.
  It is written with the portal, screen by screen.
- The API reference describes every operation with an example of a request and
  of its answer. It is at `/docs` of a running service,
  <http://localhost:3000/docs>, and needs no credentials. The document it is
  shown from is [openapi.json](test/contract/snapshots/openapi.json).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/reference-create-document-dark.png">
  <img alt="An operation of the reference, “Create a document”: its request, the fields of its body and the example of its answer" src="docs/images/reference-create-document.png">
</picture>

The guide's examples are checked with the code: a test sends every request of
the guide to the service and runs every command whose output is shown.

## Check it

```sh
bun run lint            # Biome: lint and format
bun run typecheck       # bun check
bun test                # all tests; integration and contract tests start their own containers
bun run test:unit       # unit tests only
bun run test:coverage   # with coverage, below 90 % the run fails
```

## Layout

```
src/
  main.ts          entry: configuration, the Hono application, Bun.serve, and the worker
  config.ts        environment validated with Zod
  app.ts           middleware and routes
  routes/          HTTP adapters
  domain/          types, errors; auth/ with scopes, password hashes and tokens
  services/        auth/ (service clients and tokens), collection/ (collections),
                   document/ (documents), asset/ (assets), job/ (jobs),
                   search/ (search); templates and audit follow
  search/          keyword search (semantic and fusion follow in R2)
  indexing/        the Markdown pipeline, and the worker that indexes documents
  storage/         database, blob store, readiness
  obs/             logging
scripts/           bootstrap (bucket), migrate, hash-password, create-client, worker
drizzle/           migrations
test/              unit, contract, integration
docs/              requirements, architecture, portal design, plan and task list;
                   guide/ the developer guide; manual/ the user manual;
                   images/ the screenshots of this page
Dockerfile         one image for every role
compose.yaml       profiles "infra" and "app"
```
