# Blueprint API

Blueprint stores, versions, indexes and searches R&D documents and their
files. The requirements are in [docs/prd.md](docs/prd.md), the design in
[docs/architecture.md](docs/architecture.md).

Runtime and package manager: [Bun](https://bun.sh) 1.4.5. The tests and the
container stack need Docker.

## Run it locally

```sh
bun install                 # installs exactly what bun.lock records
bun run compose:infra       # PostgreSQL and RustFS in containers
bun run migrate             # creates the schema
bun run dev                 # the service on the host, with hot reload
```

The service listens on <http://localhost:3000>. `/docs` shows the API, and
`/readyz` says whether the database and the object store answer.

To run everything in containers instead, `bun run compose:app` builds the
image and syncs source changes into it. `bun run compose:down` stops the stack.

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
  main.ts          entry: configuration, the Hono application, Bun.serve
  config.ts        environment validated with Zod
  app.ts           middleware and routes
  routes/          HTTP adapters
  domain/          types, errors
  storage/         database, blob store, readiness
  obs/             logging
scripts/           bootstrap (bucket), migrate, download-model
drizzle/           migrations
test/              unit, contract, integration
Dockerfile         one image for every role
compose.yaml       profiles "infra" and "app"
```
