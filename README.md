# Blueprint API

Blueprint stores, versions, indexes and searches R&D documents and their
files. The requirements are in [docs/prd.md](docs/prd.md), the design in
[docs/architecture.md](docs/architecture.md).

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
the object store answer.

Every route under `/v1` needs a service token or an account. Make the first
token, and an account, in another terminal while the stack runs:

```sh
bun run create-client --name my-pipeline --scopes docs:read,docs:write
bun run hash-password --name alice
```

The API takes the account entry from the environment, so start it with
`AUTH_BASIC_USERS=alice:scrypt$… bun run dev`, or put the entry in a `.env`
file. `bun run compose:infra` starts only the database and the object store,
and `bun run compose:down` removes the containers and keeps their volumes.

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
  domain/          types, errors; auth/ with scopes, password hashes and tokens
  services/        auth/ (service clients); documents, search and more follow
  storage/         database, blob store, readiness
  obs/             logging
scripts/           bootstrap (bucket), migrate, hash-password, create-client
drizzle/           migrations
test/              unit, contract, integration
docs/              requirements, architecture, portal design, plan and task list
Dockerfile         one image for every role
compose.yaml       profiles "infra" and "app"
```
