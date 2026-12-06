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
file as `AUTH_BASIC_USERS="alice:scrypt\$65536\$8…"`, in double quotes with a
backslash before each `$`. Otherwise the shell, Docker Compose, or Bun, which
reads that file for what it runs on the host, take the `$` of the hash for
variables, and the account gets another password.
`bun run compose:infra` starts only the database and the object store,
and `bun run compose:down` removes the containers and keeps their volumes.

The portal is switched on with `PORTAL_ENABLED=true bun run dev`: the command
then also starts the portal's dev server on <http://localhost:5173>, which
serves the files of `web/` as you edit them and forwards the paths of the API
to the API's container; and the API itself answers the portal's entry page at
`/`. `/v1`, `/docs`, `/mcp`, `/healthz` and `/readyz` stay the API's. Without
the switch, `/` answers `404` and nothing of the portal runs. The portal has
its sign-in page and its frame, and no screen yet: sign in there with an
account of `AUTH_BASIC_USERS`, as [the user manual](docs/manual/signing-in.md)
says.

## Documentation

- [The developer guide](docs/guide/index.md) is for those who build on the API
  or on MCP. It starts with the [quick start](docs/guide/quick-start.md), from
  an empty checkout to the first calls, and has pages on
  [credentials and scopes](docs/guide/credentials.md),
  [collections](docs/guide/collections.md), [documents](docs/guide/documents.md),
  [the header](docs/guide/header.md),
  [versions](docs/guide/versions.md), [listing](docs/guide/listing.md),
  [search](docs/guide/search.md), [links](docs/guide/links.md),
  [assets](docs/guide/assets.md), [lifecycle](docs/guide/lifecycle.md),
  [jobs](docs/guide/jobs.md), [templates](docs/guide/templates.md),
  [the audit log](docs/guide/audit.md), [errors](docs/guide/errors.md) and
  [a typed client](docs/guide/client.md), with the smallest application that
  works with the API, in `examples/publish`.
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
the guide to the service, runs every command whose output is shown, and holds
every file the guide shows whole equal to the file in the repository.

## Check it

```sh
bun run lint            # Biome: lint and format
bun run typecheck       # bun check
bun test                # all tests; integration and contract tests start their own containers
bun run test:unit       # unit tests only
bun run test:coverage   # with coverage, below 90 % the run fails
bun run test:browser    # the portal in Chrome: built first, served by the application, no container to start
```

The browser tests open the portal as a person does, in the Chrome of the machine. For a test that failed they leave in `test/browser/.output/` the page as a tree, a screenshot and a trace.

## Contributing

Changes are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says what a change holds, how to send it and how to agree to the [contributor agreement](CLA.md): the author of a pull request agrees by adding their GitHub account to `contributors.json`, and a check on the pull request asks for it.

## Layout

```
src/
  main.ts          entry: configuration, the Hono application, Bun.serve, and the worker
  config.ts        environment validated with Zod
  app.ts           middleware and routes
  routes/          HTTP adapters
  portal/          what the API does for the portal: serves its files when PORTAL_ENABLED is on
  domain/          types, errors; auth/ with scopes, password hashes and tokens
  services/        auth/ (service clients and tokens), collection/ (collections),
                   document/ (documents), asset/ (assets), job/ (jobs),
                   search/ (search), audit/ (the audit log)
  markdown/        the Markdown file: header, outline, links and rewriting
  indexing/        what is derived from a file for the index, and the worker that does it
  search/          keyword search (semantic and fusion follow in R2)
  storage/         database, blob store, readiness
  obs/             logging
packages/schemas/  the header of a document found, validated and written (a workspace package)
web/               the portal, a package of the workspace built by Vite into web/dist:
                   the sign-in page, the frame and the routing; the screens come next
scripts/           bootstrap (bucket), migrate, download-model, hash-password, create-client, worker, seed, measure;
                   dev (what `bun run dev` runs), portal-dev (the portal's dev server for it),
                   contributor-agreement (the check CI makes on a pull request)
examples/publish/  the sample application of the guide (a typed client)
drizzle/           migrations
test/              unit, contract, integration
docs/              requirements, architecture, portal design, plan and task list;
                   guide/ the developer guide; manual/ the user manual;
                   images/ the screenshots of this page
Dockerfile         one image for every role, with the files of the portal
compose.yaml       the stores without a profile; the migrations and the API under "app";
                   the portal's dev server under "portal"
CONTRIBUTING.md    what a change holds, and how to send it
CLA.md             the contributor agreement; contributors.json holds who agreed to it
```

## License

Blueprint is free software under the [GNU Affero General Public License,
version 3 or later](LICENSE). Anyone may run it, change it and build on it,
including as a network service, as long as what is shared or served carries
the same license and offers its source.

Copyright (C) 2026 Hacking Robot
