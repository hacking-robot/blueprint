---
schema_version: 1
title: "Blueprint — Architecture"
type: architecture
status: approved
collection: applications/blueprint
owners: [blueprint]
authors: [david]
created: 2026-11-29
updated: 2026-11-30
revision: 28
approved_by: david
approved_at: 2026-11-29
tags: [architecture, bun, docker, hono, mastra, postgres, s3, mcp, search, portal]
classification: internal
summary: >-
  Architecture of the API of Blueprint: a Hono REST and MCP service on Bun, run
  in Docker containers, that keeps versioned Markdown documents and files in
  S3-compatible storage, keeps metadata, full-text and vector indexes in
  PostgreSQL, and uses Mastra for chunking, embeddings and vector search, and
  the official MCP SDK for the MCP server. It also covers how the API serves the
  Blueprint portal, or lets the portal run elsewhere.
architecture:
  level: container
  views: [container, runtime, data, deployment, security]
  applications: [applications/blueprint]
  infrastructure: [infrastructure/postgresql, infrastructure/s3, infrastructure/aws-bedrock]
  quality_attributes: [reliability, maintainability, security, performance]
---

# Blueprint — Architecture

Requirements live in [prd.md](prd.md). This document covers the technical decisions and the design that follows from them. Facts about third-party software were checked on 2026-11-29; section 14 says how each was verified.

## 1. Introduction

### 1.1 Purpose

Blueprint stores, versions, indexes and searches R&D documents (mainly Markdown) and their files, for external applications, AI agents and people. It is one product in two parts: the **API**, which exposes a REST API (`/v1`) and an MCP server (`/mcp`) from one service, and the **portal**, the browser application for people designed in [ui.md](ui.md). This document describes the API, and what the API does to serve the portal (D-17).

### 1.2 Constraints

| Constraint | Source |
|---|---|
| Bun as runtime and package manager; Hono; Mastra (semantic and vector search); the official MCP SDK for `/mcp`; PostgreSQL; S3-compatible storage | Stated stack, Bun added by the product owner on 2026-11-29. The MCP server moved from Mastra to the official SDK with the product owner on 2026-11-29 (D-03) |
| The service runs in Docker containers; Docker Compose locally, or something better if it fits | Product owner, 2026-11-29 |
| PostgreSQL and object storage must be runnable locally with open components | Stated stack |
| Mastra packages declare Node ≥ 22.13.0 and Mastra lists Bun as a supported runtime | Package `engines` fields and Mastra documentation |
| Mastra requires Hono 4 (`@mastra/core` depends on `hono ^4.13.13`) | Registry |
| All AI workloads in production run on AWS Bedrock; in development the GLM Coding Plan is the provider for chat models | Product owner, 2026-11-29 |
| Only human users may approve a document; AI agents and other service clients cannot | Product owner, 2026-11-29 |
| Collections are flat; file paths inside a collection are nested | Product owner, 2026-11-29 |
| Human users sign in with HTTP Basic authentication and a hardcoded account list, for now | Product owner, 2026-11-29 |
| Production embeddings come from Amazon Titan Text Embeddings V2 on AWS Bedrock in `us-east-2` | Product owner, 2026-11-29 |
| Status changes other than `approved` are open to every write client, including AI agents | Product owner, 2026-11-29 |
| Blueprint is one product and one repository, `github.com/hacking-robot/blueprint`, with the API and the portal as separate parts of the code. The API is complete on its own; a setting switches the portal on | Product owner, 2026-11-29 |
| By default the API serves the portal. A setting can point the portal at an API running elsewhere, and the portal can also be hosted as static files, including in an S3 bucket behind CloudFront | Product owner, 2026-11-29 |
| CI is GitHub Actions, and the API runs on EC2 | Product owner, 2026-11-29 |
| The portal is built with Bun, React and Mantine. It runs in S3 behind CloudFront or in a container on a server. Locally everything runs in containers, and `bun run dev` starts backend and frontend as the settings say | Product owner, 2026-11-29 |

### 1.3 Quality goals

| Goal | Scenario | Measure |
|---|---|---|
| Correct metadata | A document with an invalid header is never stored | 100 % of stored documents validate |
| Search freshness | A document is searchable shortly after its write is acknowledged | p95 < 10 s |
| No lost writes | An acknowledged version survives a crash | RPO 0 |
| Safe content serving | A hostile file cannot execute in a browser | No active content served inline |
| Replaceable parts | Swapping the embedding model or the object store needs no API change | Both behind an interface |
| Parts that run apart | The portal is switched on later, or hosted on another server, without a new image | Two settings, no rebuild |

## 2. Stack decisions

| # | Decision | Main alternative rejected |
|---|---|---|
| D-01 | Bun 1.4.5 as runtime and package manager: TypeScript run directly, no build step, `bun test`, `bun check` | Node.js 26 with npm, Vitest and `tsc` |
| D-02 | Hono 4.13 served by `Bun.serve`; OpenAPI 3.1 through `hono-openapi` | Hono 5 (release candidate), `@hono/zod-openapi` |
| D-03 | Mastra used as libraries inside the Hono app, not as the server; `/mcp` is served by the official MCP SDK | `@mastra/hono` adapter, `@mastra/mcp`, `@hono/mcp` |
| D-04 | One Markdown parser: remark/mdast, plus `yaml` for the header. No renderer | `markdown-it`, `marked`, `gray-matter` |
| D-05 | Header in YAML frontmatter, `snake_case`, validated with Zod per document type | TOML or JSON sidecar header |
| D-06 | PostgreSQL is the system of record; S3 holds content-addressed blobs. Bucket versioning is a safety net, not the versioning mechanism | Content in PostgreSQL, or metadata on S3 objects |
| D-07 | PostgreSQL 18 with pgvector 0.8.7; built-in full-text search | PostgreSQL 19.0, a BM25 extension |
| D-08 | Hybrid search = PostgreSQL FTS + Mastra `PgVector` + reciprocal rank fusion in the app | One SQL query over a self-managed vector column |
| D-09 | Embeddings chosen per environment through an index profile: AWS Bedrock in production, a local model in development | One provider in every environment |
| D-10 | Sections derived from the syntax tree; Mastra `MDocument` splits oversized sections | Mastra's `markdown` chunking strategy alone |
| D-11 | Indexing on a PostgreSQL-backed job queue | Redis with BullMQ, pg-boss |
| D-12 | AWS SDK v3 for S3; RustFS instead of MinIO for local development | `minio` npm client, MinIO, Garage |
| D-13 | Drizzle for the application tables; Mastra manages its own vector tables | Plain SQL migrations |
| D-14 | Service tokens for applications, HTTP Basic for human users (hardcoded for now); only humans approve | Service tokens only; OpenID Connect from day one |
| D-15 | Pino for logs; OpenTelemetry optional | Mastra server observability stack |
| D-16 | One Docker image for the API and the indexer; Docker Compose with profiles for local development | Running on the host only; Kubernetes-in-Docker |
| D-17 | Portal as a separate static application in the same repository, served by the API or hosted on its own | Pages rendered by the API service; a portal with a process of its own |

### D-01 Runtime: Bun 1.4.5 as runtime and package manager

**Decision (product owner, 2026-11-29): Bun replaces Node and npm.** Bun 1.4.5 is the current release (2026-11-19, a security release). Bun 1.4 reports Node.js 26.3.0 compatibility, and Mastra lists Bun as a supported runtime. The development machine runs Bun 1.4.5. The version is pinned by the Docker image tag.

Bun runs TypeScript through its own transpiler, so there is no build step and no erasable-syntax restriction: enums, parameter properties, namespaces and standard TC39 decorators all work. The container image copies the sources.

| Concern | With Bun | Replaces |
|---|---|---|
| Type checking | `bun check`, the type checker built into Bun since 1.4.3 | `typescript` and `tsc` |
| Tests and coverage | `bun test`, with `--coverage` and a floor in `bunfig.toml` of 90 % of lines and of functions in every file. Bun applies the floor per file and fails the run without a message | Vitest and `@vitest/coverage-v8` |
| Dependencies | `bun install` writes a text lockfile, `bun.lock`, which is committed. `bun install --frozen-lockfile` installs exactly from it | npm and `package-lock.json` |
| Hot reload | `bun --hot` | A separate dev server |
| Environment files | `.env` is read automatically | `--env-file` flags |
| UUIDs and password hashing | `crypto.randomUUIDv7()` and `crypto.scryptSync()` | The `uuid` and `bcrypt` packages |

**Bun's lifecycle-script policy is a supply-chain gain.** Bun does not run `postinstall` scripts of dependencies unless the package is listed in `trustedDependencies`. In the test install it blocked two scripts, those of `onnxruntime-node` and `protobufjs`, and the local embedding model still worked, because its CPU binaries ship inside the package. They stay blocked unless a GPU build needs otherwise. `minimumReleaseAge` in `bunfig.toml` adds a second guard against freshly published versions, which matters with Mastra's daily releases. It is set to three days. The gate also applies to a dependency that another package pins exactly, as Mastra and the AI SDK do: `bun install` then names the version it blocked, and the version is exempted in `minimumReleaseAgeExcludes` once it is clear who requires it.

**Verified under Bun 1.4.5** (2026-11-29, scratch project with the pinned stack):

| Check | Result |
|---|---|
| Local embedding model (`onnxruntime-node` 1.30.0, a native addon), with its postinstall blocked | Works: 73 ms per chunk, 82 ms per query, 384 dimensions |
| MCP server on `Bun.serve`, from the official SDK's `createMcpHandler` behind a Hono route | `tools/list` per caller, `tools/call`, `resources/list` and `resources/read` work, at revision `2026-07-28` and at the 2025 revisions (section 8) |
| `pg`, Drizzle, `@aws-sdk/client-s3`, pino, remark, `yaml` | Load and run; a signed S3 request reached the socket layer |
| Bedrock embedding model through Mastra | Request signed and sent to the `us-east-2` endpoint (D-09) |
| `bun test`, `bun check` | Run; `bun check` reported real type errors in the scratch files |
| Testcontainers 12.2.2 | Starts the pgvector and RustFS images from `bun test`, uses them and removes them (release R0) |

Verified in release R0 on the real project (2026-11-29): `bun check` type-checks its 33 TypeScript files in about 0.1 s, and `bun test --coverage` reports 100 % of functions and 99.5 % of lines. Bun's Node compatibility is high but not complete, so any native or Node-specific dependency gets the same kind of test before it is adopted.

### D-02 Web framework: Hono 4.13 on `Bun.serve`

`hono` 4.13.23 is the stable line (2026-11-26). Hono 5 exists only as `5.0.0-rc.1` (2026-10-10) and Mastra pins Hono 4, so v5 is not an option today.

The server is Bun's own, `Bun.serve({ port, fetch: app.fetch, maxRequestBodySize })`. Hono's `fetch` handler plugs into it directly, so `@hono/node-server` is no longer needed. The MCP server is the same: its entry takes the web `Request` and answers with a `Response` (section 8), so nothing in the service speaks Node's request and response objects. `@hono/node-server` also works inside Bun, as a fallback, should a dependency need it.

API documentation comes from `hono-openapi` 1.6.0 with `@hono/standard-validator` and `@scalar/hono-api-reference`. It validates with Zod 4 and emits OpenAPI 3.1 from the same schemas. `@mastra/core` already depends on `hono-openapi`. Version 1.6 has neither `OpenAPIHono` nor `createRoute`: a route is described with `describeRoute` on a plain `Hono`, validated with `validator` and a hook, and the document is served by `openAPIRouteHandler`. Without the hook, a request that fails validation gets Hono's own `{ success, error, data }` body instead of problem details. **Examples in the reference (R1.D1).** Each operation carries an example of its answer, given next to its schema in `jsonContent(schema, example)`, and the example is checked against the schema when the service loads. An example of a request cannot be given there: the `validator` of a route describes the body again, and its description replaces what `describeRoute` said about that media type. It travels with the schema instead, as `examples` in the metadata of the Zod schema (`requestExample` in `src/routes/openapi.ts`), which is where the reference page shows it from; the example of a parameter travels the same way, with the property of the validator's schema that becomes the parameter. The document names the public address of the service (`PUBLIC_BASE_URL`) as its server, so that the snippets of the page and the clients generated from it carry a host. The documentation page loads Scalar from jsDelivr, pinned to 1.85.0, so it needs a network; its content security policy allows that one script, and the developer tools of Scalar are switched off (`showDeveloperTools: 'never'`), because its Hono integration shows them on localhost in front of the reference, with an advertisement of its hosting. Hono middleware in use: `request-id`, `secure-headers`, `timeout` and, since R1.4, `body-limit`. The `Authorization` header is parsed by the service itself (D-14). `cors` comes with the portal on another origin.

`Bun.serve` closes a connection after 10 seconds of silence, including while a handler has not answered yet. The service sets `idleTimeout` to 30 seconds, the same as the timeout of a request, so that a slow request gets a proper answer.
**The limit of a request body (built in R1.4).** Two limits stand one behind the other. The application's is Hono's `bodyLimit` on every route under `/v1`, after the credentials: six times the limit of a document and 128 KiB more, because a document written as JSON takes up to six characters a byte, and the envelope takes the rest. With the default of 2 MiB that is 12.1 MiB. A body that declares its length is refused from the declaration alone, without being read; one that does not is read up to the limit and no further. Either way the answer is a 413 problem that names the limit. `Bun.serve` has a limit of its own, `maxRequestBodySize`: at least 64 MiB, and above the application's. Above it Bun answers 413 by itself, with an empty body and without problem details, which is why it stands above the application's limit, and why it is no more than a backstop for a route that would read a body without the middleware. There is none today. The limit of a document itself is the service's to enforce, on the bytes it would store.

### D-03 Mastra as libraries inside the Hono app

Four Mastra packages provide what the stack takes from Mastra: semantic and vector search, and chunking.

| Package | Version | Used for |
|---|---|---|
| `@mastra/pg` | 1.38.0 | `PgVector`: vector index and query |
| `@mastra/rag` | 2.8.2 | `MDocument`: token-aware splitting |
| `@mastra/fastembed` | 1.4.0 | Local embedding models |
| `@mastra/core` | 1.86.0 | `embedV4`, `ModelRouterEmbeddingModel` |

There is no `Mastra` instance, no Mastra server and no `mastra build`. REST routes and MCP tools call the same service layer.

**The MCP server is built on the official SDK, not on Mastra (product owner, 2026-11-29).** `@mastra/mcp` was the choice for `/mcp` until revision 17, and its `MCPServer` is what ran in the scratch projects. Section 8 shows what replaces it: `createMcpHandler` from `@modelcontextprotocol/server` 2.4.0, behind a Hono route. The reasons:

- **It takes what Hono and `Bun.serve` hand it**, the web `Request`, and answers with a `Response`. Mastra's `MCPServer` is built on the same function and on the SDK's Node handler, so under Bun it needed the `fetch-to-node` adapter.
- **Each caller gets a server of its own.** The entry builds the server from a factory once per request and passes the caller's `authInfo` to it, so `tools/list` shows a caller only the tools its scopes allow. That is FR-M5 without an authorisation option: Mastra's fine-grained authorisation is in `@mastra/core/auth/ee`, beside the functions that check a licence.
- **Its default is FR-M1.** The entry serves the 2025 revisions statelessly unless told to reject them. Mastra's default was to reject them, which is why `legacy: 'stateless'` had to be set explicitly.
- **It changes slowly.** `@modelcontextprotocol/server` has had 15 versions, none in the 30 days to 2026-11-29; `@mastra/mcp` has had 66 in those 30 days.
- **It adds nothing to the image.** `@mastra/mcp` pinned it at 2.4.0, which is the latest version.

What Mastra's server offers beyond this, agents and workflows exposed as tools and MCP Apps, the API has no use for: it has no agents. `@hono/mcp` was weighed again and rejected: it is at 0.3.6 and depends on the older `@modelcontextprotocol/sdk` 1.x.

Mastra publishes daily. Versions are pinned exactly.

### D-04 Markdown: yes, one parser, and no renderer

**A Markdown library is needed, but only as a parser.** The service never renders HTML in v1, so a renderer (and HTML sanitising) is not needed. It does need to do four things with Markdown that plain text handling gets wrong:

| Need | Why text handling is not enough | Verified |
|---|---|---|
| Extract the frontmatter block with exact offsets | Trivial for well-formed files; the parser recognises a byte order mark, CRLF and empty blocks, but its offsets are not exact (below) | Partly |
| Find every link, image and reference definition, ignoring code | A naive regex returned 2 false positives out of 8 "links" from a fenced code block and missed reference-style definitions | Yes |
| Build the heading outline with positions | A line regex works for simple files and fails on setext headings and headings in lists | By design |
| Rewrite link URLs without disturbing the author's formatting | Needs the exact start and end offset of each URL | Yes |

**Why remark/mdast.** Every node carries exact `position.start.offset` and `position.end.offset`, the tree is typed (`@types/mdast`), and frontmatter and GFM are first-class extensions. `markdown-it` and `marked` are about 20 times faster but give no inline offsets.

| Option | Packages | 213 KB document | Exact offsets | Verdict |
|---|---|---|---|---|
| `unified` + `remark-parse` + `remark-frontmatter` + `remark-gfm` (+ `unist-util-visit`, `mdast-util-to-string`) | 75 | 268 ms | Yes | **Chosen** |
| `mdast-util-from-markdown` called directly | 63 | 268 ms | Yes | Leaner, rougher API |
| `markdown-it` 15.0.3 | 7 | 11 ms | Block-level only | Fallback if parse latency matters |
| `marked` 18.3.0 | 1 | 10 ms | No | Not suitable |

Parsing costs about 1.3 ms per KB and is linear. A 50 KB document takes about 60 ms. This is acceptable because indexing runs in worker processes and the read path uses stored offsets instead of parsing again. If a synchronous path ever needs to parse large documents, switch to `markdown-it`.

**Why `yaml` and not `gray-matter`.** `gray-matter` 4.0.3 dates from July 2023 and pins `js-yaml` 3.13.1. Measured behaviour:

| Input | `yaml` 2.9.1 | `gray-matter` 4.0.3 |
|---|---|---|
| `created: 2026-11-29` | String `"2026-11-29"` | Date object `2026-11-29T00:00:00.000Z` |
| `mode: 0755` | Number 755 | Number 493 (octal) |
| `status: on`, `draft: no`, `country: NO` | Strings | Strings |
| `version: 1.10` | Number 1.1 | Number 1.1 |
| Duplicate key | Error with line and column | Not tested |
| Alias bomb ("billion laughs") | Rejected in `parse()` | Not tested |

`yaml` has no dependencies, reports parse errors with line and column, and reads YAML 1.2 (words such as `no`, `on` and dates stay strings). `version: 1.10` is read as the number 1.1 by both libraries, which is why the authoring rule says to quote anything that must stay text.

Packages: `unified` 11.0.5, `remark-parse` 11.0.0, `remark-frontmatter` 5.0.0, `remark-gfm` 4.0.1, `unist-util-visit` 5.2.0, `mdast-util-to-string` 4.0.0, `yaml` 2.9.1.

Two ecosystem traps, both met while testing: `mdast-util-frontmatter` 2.0.1 exports `frontmatterFromMarkdown` (the 1.x name `frontmatterContent` is gone), and a `unist-util-visit` visitor must not return the result of `Array.push()`. A number is treated as an index action and makes the next matching node be visited twice. Check the installed `.d.ts` when upgrading.

**The parser's frontmatter node is not used to find the header (R1.2).** Its offsets are not exact enough to cut a file by. With a byte order mark they are one short, because micromark skips the mark and counts from there. With a character outside the Basic Multilingual Plane in the header they are off by more. And the end offset includes the line ending of the closing fence in some files and not in others, for a reason that was not chased. The header is located by a scan of the bytes instead (`src/markdown/header/frontmatter.ts`), which follows the parser's rules for frontmatter: a first line `---`, after a byte order mark if there is one, with nothing after the dashes but spaces and tabs, closed by the first later line that is `---` with nothing after it but spaces and tabs; line endings LF or CRLF. A test holds the two together. On a corpus of files it checks that the scan and the parser agree on whether there is a header, on its text and on where the body starts. They differ in one case on purpose: a lone carriage return, which the parser takes for a line ending and prd.md, section 7.6, does not allow. The parser still parses the whole document where a tree is needed (the indexer), and it reads the first paragraph of a body for the summary (D-05).

### D-05 Header: YAML frontmatter, validated per type

The vocabulary is specified in PRD section 7. Technically the header is one Zod schema per document type: the common fields and the block of that type, selected by `type`. Keys prefixed `x_` pass through unchanged, at the top of the header and in its block. YAML parse errors are mapped to absolute file positions.

Built in R1.2 on 2026-11-29, in `src/markdown/header/`, and extended in R1.5 with `file.ts`. It needs no storage, and nothing in it belongs to the service alone: the portal is to validate with the same schemas (ui.md, section 13.3).

| File | Holds |
|---|---|
| `schema.ts` | The fields, the six type blocks and the service fields, each defined once; the schema of a submitted header and that of an effective header, by `type` |
| `frontmatter.ts` | The scan of the bytes that finds the header (D-04), and the splice that puts a new text into it |
| `yaml.ts` | The text read as YAML 1.2, with the place of every field kept by its path |
| `stamp.ts` | The three rules of writing a service field into a line |
| `issue.ts` | The shape of an issue, and the limit on how many one refusal lists |
| `index.ts` | The order of it all: `processMarkdownHeader` for a file, `processObjectHeader` for a header sent as JSON |
| `file.ts` | What a file says before any rule is applied (`readFile`), and how the changed fields of a header are written into a file (`withHeaderFields`). Since R1.5 |

**Two headers.** The submitted header is what a client sends: the service fields may be left out, because the service stamps them. The effective header is what the service stores and returns (FR-H5): the same fields with the defaults applied and the service fields set.

**Where an issue is.** Every issue names its field as a path from the header (`status`, `prd.applications.1`, `labels.team`) and the line and column of the field's key, counted from 1 in the file. A column counts UTF-16 code units, as JavaScript and editors do, so a character outside the Basic Multilingual Plane takes two. A missing field is reported at the first line of the file, and a missing field of a block at the block. An issue about the whole header has the path `header`. The issues of a file are listed from its first line to its last. An unknown key is refused with the field it comes closest to, when one is close: `statu` gets "Did you mean `status`?". A key of one letter gets no suggestion, since anything is within two changes of it. A refusal lists at most 100 issues and then says how many more there are: one header tried in the tests was wrong in 14,999 places at once.

**The defaults (FR-H3).** Left out, a field takes its default: `schema_version` 1, `status` `draft`, `language` `en`, and an empty list or an empty block of labels. Three come from the write: `collection` is read from the path of the document, `classification` is the default of the collection and otherwise `internal`, and `authors` holds the acting account. The `summary`, when the header has none, is the first paragraph of the body as plain text, cut to 500 characters. It is read from the first 8 KiB of the body, which keeps the cost near 10 ms whatever the size of the document, and it is left out when no paragraph is complete within them. One limit of reading only the start of a body: a reference-style link of that paragraph whose definition stands further down stays in brackets. No default is written into the file: only the six service fields are.

Six service fields are stamped into the file on every write: `id`, `created`, `updated` and `revision` always, and `approved_by` and `approved_at` once a document has been approved. Patching is line-based so the author's formatting is untouched elsewhere:

1. If a service field is missing, a line is inserted before the closing `---`, in the order `id`, `created`, `updated`, `revision`, `approved_by`, `approved_at`.
2. If it is present as a top-level `key: value` line, the value is replaced where it stands. The key, the spaces and a comment at the end of the line stay, which keeps the `# stamped by the service` of the examples of prd.md, section 7.7.
3. Any other form of a service field (nested, anchored, multi-line, a list, a block, a tag, an explicit key) is a validation error.

YAML anchors are otherwise allowed, so rule 3 is what keeps stamping simple. A line that is inserted takes the line ending of the file, LF or CRLF, and the indentation of the other fields. Not every header can take a new line: one written as a flow collection (`{ … }`), or with explicit keys (`? key`), ends on its last field. Such a header is refused, with a message that asks for one `key: value` on each line, whenever a field this write stamps is missing from it; with every field in place, its values are replaced where they stand, as in any header. In such a header the fields the service stamps stand on the lines of other fields, so the file without the lines of those fields cannot be made from it (section 9.2). The module always answers the next revision and the time of this write, so it cannot say whether a write changes anything: the document service compares what it was sent with the stored version before it calls the module (FR-D3, FR-V4; section 9.2). A byte order mark is left where it is. The body is never decoded: the service rewrites the bytes between the two fences and passes on every other byte as it came, even bytes that are not UTF-8. After writing, the text of the header is read again and must give the header that was meant; if it does not, nothing is stored and the error is logged, because the fault would be in this module.

**The fields the service owns (FR-H4).** A document that is created may choose its `id`, and no other service field: any other is refused with a message that says to leave it out. A document that exists may leave them out, and has them stamped again, or must send what the service holds: an `id` is compared without regard to case, and `updated` and `approved_at` as instants. The aliases follow the same rule and are never written into the file; they change when the document moves (section 9.2). `approved_by` and `approved_at` stay after the status leaves `approved`, because they record the most recent approval (prd.md, section 7.3). A write that sends `status: approved` must bring an approval made by a person in that write, which the service passes to the module (FR-U7). The one exception is a document that is already approved: its status and its approval stay, unless a person approves again. The service therefore passes the stored status with the document, and a write that sets the status back to `approved` after the document left it is refused until a person approves. The approval kept from before does not cover that change (found in the review of R1.2). An approval passed for a write whose header does not say `approved` is left out. A service client has no approval to pass, so its write that says `approved` would be refused here with a 422. Since R1.5 the document service reads the status first, answers a 403 and writes the attempt to the audit trail (section 9.2).

**References (FR-H8).** The module is given two questions, what the service holds about a collection and whether a document exists, and asks each once: a collection by its address, a document by its id or by its absolute path without the leading slash, with a relative path resolved against the folder of the document, and a `#fragment` kept with what it qualifies, an id as well as a path. A collection that does not exist stops the write. A document that does not exist is a warning, which comes back with the write.

The index answers about a collection with its state: it is absent, active or archived (R1.3). An archived collection exists, so a block may still name one. It takes no new document (FR-C2): a document that is being created in an archived collection is refused at its `collection` field, while a document that exists already is written, because archiving does not move the documents that are in the collection. The question is asked once per address, whatever the header has of writing it.

**Rules fixed by the coding session on 2026-11-29 where prd.md is silent.** The product owner has not read them. They can be moved into prd.md, section 7, once he has.

| Topic | Rule | Why |
|---|---|---|
| A slug: `owners`, `authors`, `reviewers`, `stakeholders`, `decision_makers`, `consulted`, `informed`, `approved_by` | One to 64 characters: lowercase letters, digits, `.`, `_` and `-`, a letter or a digit first | It is the rule the configuration has for the name of an account (section 11.1), so any account can be an author or an approver. The names of clients are a part of it |
| The slug of a collection | Lowercase letters, digits and hyphens, a letter or a digit first, 63 characters at most | |
| A relation that names a collection of one kind | `initiative` and `initiatives` name collections of kind `initiative`; `applications`, of kind `application`; `infrastructure`, of kind `infrastructure`; `applies_to`, of any kind | The names of the fields say the kind |
| The fields of a type block that are required | `prd`: `priority`. `architecture`: `level`. `adr`: `date`, and `decision_makers` with one at least. `rfc`: `start_date` and `discussion`. `runbook` and `guide`: none. Every other field of a block may be left out, and its lists are then empty | prd.md, section 7.4, lists the fields without saying which are required. These are the ones a document of the type cannot be read without |
| A value in a list | Appears once | A repeat is a slip |
| `labels` | Kubernetes label syntax: a name of at most 63 characters, of letters, digits, `-`, `_` and `.`, starting and ending with a letter or a digit; a prefix of lowercase letters, digits, `-`, `_` and `.` may come before a slash, with 253 characters in all; a value of the same characters, at most 63, or empty | prd.md says "Kubernetes label syntax" |
| `language` | Two to four letters, then subtags of letters and digits joined by hyphens: `en`, `en-US`, `zh-Hans`. `english-usa` is refused | The grammar of BCP 47 allows a longer first part, but no language has one; `english` is a slip to catch |
| The address of a link, and `discussion` of an RFC | An absolute http or https address | The portal shows these as links, and no other scheme has a place there |
| The collection of the header and the one of the path | Must agree when the header names one and the path holds one | A document lives in exactly one collection |
| `authors` | The acting account when a document is created and its header names none. A header that names no authors, or an empty list, keeps the authors the document was given, and the account or the client that writes is added when it is not among them. A header that names authors keeps them as written, whoever writes. The line is never written into the file when the header has none | prd.md, section 7.3: the service appends the acting principal when absent. A list the header names is its author's statement and is not added to; who wrote each version is in `document_versions.author` and in the audit event (FR-U3). Until R1.5 an update by another account replaced the authors with that account alone, because the module was not told the authors of the earlier version (found in the review of R1.2; settled in R1.5) |
| A field with an empty value (`milestone:`) | Refused, with a message to leave the line out or give a value | An empty value is not a default |
| A number where a field is text (`milestone: 1.10`) | Refused with the value as YAML read it and the advice to quote it, as prd.md, section 7.6, asks | `1.10` becomes the number 1.1, which is not what was written |
| A title, a summary and a milestone | Stored without the spaces at their ends | |
| The values under `x_` | Any YAML that is JSON. A number that is not finite, a whole number too large to be kept exactly, a key that is not text or is called `__proto__`, and nesting beyond 64 levels are refused | The header is stored and returned as JSON. `9223372036854775807` comes back from it as `9223372036854776000`, and a key written `~` as an empty one |
| A text the service cannot store | A null character, or half of a surrogate pair, is refused wherever a header holds text: in a field, in the title of a link, in a reference, under `x_`, and as a key. A whole pair, such as an emoji, is text like any other | PostgreSQL refuses a null character in a text column and in JSON, and half of a surrogate pair is not a character: it would come back changed. The module accepted both, and the first write of a document holding one failed with a 500 (found in the review of R1.4). The check is `checkTexts` in `index.ts`, and it runs once the schema has passed, like the other rules that span fields |
| A key called `__proto__` | Refused wherever a header has a block of fields: at its top, in a block of its type, in a link and under `labels`. All in the round that reports everything else | Zod leaves such a key out of an object or a record without a word, because written into a plain object it would replace the prototype. The header was accepted and the key dropped (found in the review of R1.3, through the labels of a collection). The module refuses the key before its schemas read the header, since no schema of keys can: a portal that validates a header with the schemas alone must add the rule (P1) |
| A YAML tag, anywhere | Refused, on a key as on a value | A tag can give a value that is not JSON: a `Date`, a `Buffer`, a `Set` |
| A lone carriage return | Refused on any line of the header, and the line is named | The reader of YAML takes it for no line ending, and reports the lines after it as errors of its own |
| A header whose `type` is missing or unknown | Its common fields are checked and its blocks are left alone | One round of correction fixes everything |

**What building it found.**

- Zod skips a check of a schema once an earlier issue exists, and it gives the check nothing when a field is missing altogether. A header reports all of its problems in one round, so its checks run regardless. Such a check cannot trust what it is given: when the schema before it has refused a field, it is handed what was sent, of any kind. So each check looks only at the parts of the kind it expects. Without the first of these, a header with a misspelt field name and a wrong value reported only the value; without the second, a label with an empty value (`labels:` then `team:`) made the check of the labels throw (found in the review of R1.2).
- Zod 4.6.7 leaves a key called `__proto__` out of every object and record it reads, on purpose, and no schema of keys can refuse it: the key is skipped before that schema runs. The module therefore refuses the key itself, in one walk over the header as it was sent, before its schemas read it (found in the review of R1.3). The schemas were not split in two steps for it: in the reference a request body is converted by its input, and the step that sees the key has no JSON Schema, so `labels` lost its shape there.
- A header whose keys are nested blocks takes a time that doubles with every level to turn into data: 250 `{` take 0.2 s, 500 take 3.6 s, and 1,000 take more than 12 s, where 64 KiB of `[` take 65 ms. The module never asks for the data of a header with a key that is not a single value. Measured through the module, the worst of a corpus of hostile headers of up to 64 KiB was refused in 0.6 s. The review of R1.2 found two shapes outside that corpus: 9,300 aliases took 2.0 s, because the library resolves an alias by walking the whole document again, and 32,700 malformed lines took 5.4 s, because the field of each error was found by looking at every field. The module now resolves the aliases in one walk of the document and finds the field of an error by halving. Both headers are answered in a quarter of a second or less on the development laptop, where reading the errors of the second is most of what remains, and two tests hold them to a bound.
- The reader of YAML reports an alias whose anchor is never set, and an alias bomb, only by throwing when the header is turned into data, and it prints a warning for a key that is a block. The module finds unresolved aliases itself, where they stand, and it does not turn such a header into data.
- The reader catches its own failure on a header nested 65,000 deep and reports it with the engine's words, "Maximum call stack size exceeded". The module says instead that the header is nested too deeply to be read.
- Neither Zod 4.6.7 nor the reader of YAML refuses a null character or half of a surrogate pair: the reader keeps both when they are written as escapes (`\0` and `\ud800` in double quotes), and `z.string()` accepts both. A label is the one field whose syntax refused them. The module refuses them itself, once the schema has passed (the row above; found in the review of R1.4).
- A change of the header in the file of a Markdown document (R1.5, `withHeaderFields`) rewrites only the lines of the top-level fields the patch changes, found from the key of a field to the last line of its value. Three forms of a header cannot take it in full. One written as a flow collection, `{ … }`, has other fields on the same line, so only a single value can change where it stands; a field cannot be added to a header written with explicit keys, `? key`; and a field whose lines define a YAML anchor that another field stands for cannot change, since the alias would be left with nothing to stand for. The last two are refused with a 422 that asks for the whole file. A list or a block that is empty is not written into a file, at any level outside `x_`, since a header reads the same without it; the block of the document's type stays, as `{}`. A unit test writes 77 values, of every kind JSON has and in the forms YAML could read otherwise, and reads each back as it was sent.
- The file without the lines of the fields the service stamps (`readFile`) was made by leaving those lines out, which holds only where each field has a line of its own. A header written as a flow collection has the service fields on the lines of other fields: two such files that differed in the title, or in a tag on that line, had the same bytes without them, and a replacement was answered as changing nothing, the change dropped with a 200 (found in the review of R1.5). Such a header now gives no file without those lines, and two of them are the same only when their bytes are; and such a version cannot be written again, since its service fields can neither be left out of it nor set anew in it.
- A change of the header that set a field to `null` wrote the default of the field into the file: `status: draft`, `language: en`, the default classification of the collection, and the summary of the first paragraph, which then stopped following the body; and `authors`, taken out by an account not among them, was written with that account added (found in the review of R1.5). A field the patch takes out now leaves the file, and reads as a header left without it does.
- Zod 4.6.7 refuses a whole number beyond 2^53 − 1 and none below, while the column of a version is an integer of 32 bits: a revision of 2^31, in a path, in a revert or in a cursor, reached PostgreSQL, which refused it, and the answer was a 500 (found in the review of R1.5). The two schemas and the cursor now stop at 2,147,483,647, which the reference showed as 2^53 − 1 until then.
- The parser of `multipart/form-data` of the web platform makes the line endings of a part CRLF when the part has no file name, as its standard says (seen under Bun 1.4.5 in R1.5). A file sent that way does not keep its bytes. A part with a file name, which is what `curl -F file=@name` and a `File` of a browser send, is read as it was (section 9.2; the guide says so).
- A change of the header (R1.5) was merged into the stored effective header, whose left-out fields an earlier write had filled in (`authors`, `classification`, `summary`), while the module derived them anew from the file in its second run: the two runs disagreed, and the service answered 500, for a change by an account not among the authors and for one made after the default classification of the collection changed (found while building R1.6). `readFile` now gives the header as the file writes it, without the fields the service owns, and the change is merged into that (section 6.2).

### D-06 PostgreSQL is the system of record; S3 holds bytes

| Store | Holds | Why |
|---|---|---|
| PostgreSQL | Documents, headers, versions, collections, links, relations, sections, full-text rows, queue, audit, index profiles | Everything that is queried, filtered or joined |
| S3 | Immutable content addressed by SHA-256: document versions and asset versions | Everything that is streamed, large or deduplicated |

Content in PostgreSQL was rejected because assets reach hundreds of gigabytes, large `bytea` values bloat tables and backups, and presigned or CDN delivery is impossible. Metadata on S3 objects was rejected because it cannot be queried; user metadata is also limited to 2 KB and cannot be changed without copying the object.

Write order for a new version: upload the blob, then commit the document row, the version row and the indexing job in one transaction. A crash between the two leaves an unreferenced blob, which garbage collection removes. A crash after the commit leaves a pending job, which a worker picks up.

**Bucket versioning is a safety net, not the versioning mechanism.** Document history does not depend on it: every version of a document is a separate immutable blob, and the list of versions is in PostgreSQL. Enabling it on the bucket (requested by the product owner, 2026-11-29) still buys real protection, because it makes a deleted or overwritten blob recoverable after a bug, a bad garbage-collection run or a misused credential. In AWS's words, "if you delete an object, Amazon S3 inserts a delete marker instead of removing the object permanently". It has three consequences:

- A lifecycle rule must expire non-current versions (30 days by default), because every version is a full copy and storage otherwise only grows.
- Garbage collection uses ordinary deletes, which leave a recoverable non-current version. A `hard` mode deletes specific object versions when content must really disappear.
- Once enabled, versioning can be suspended but never turned off.

The application works with or without versioning, because some S3-compatible stores lack it. At start-up it reads the bucket's versioning state, reports it in `/readyz`, and fails readiness when `S3_REQUIRE_VERSIONING=true`.

### D-07 PostgreSQL 18 and pgvector 0.8.7

PostgreSQL 18.7 is supported until 2030-11-14 and brings `uuidv7()`, virtual generated columns, asynchronous I/O and parallel GIN builds. PostgreSQL 19.0 was released on 2026-11-19 and is ten days old at the time of writing. The supported minimum is PostgreSQL 17 with pgvector 0.7 (halfvec, bit and sparsevec need 0.7; iterative scans need 0.8).

Local and CI image: `pgvector/pgvector:0.8.7-pg18-trixie`. Extensions: `vector` (required), `unaccent` and `pg_trgm` (optional), `pg_stat_statements` (operations).

No BM25 extension in v1. Built-in ranking has no term-frequency statistics across documents, which is the known weakness. If ranking quality proves insufficient, `pg_textsearch` (Timescale, PostgreSQL licence, PG 17–19) is the upgrade path. ParadeDB `pg_search` is AGPL-3.0 and has no PG 19 image.

### D-08 Hybrid search: FTS + `PgVector` + reciprocal rank fusion

Mastra has no hybrid search in its current versions, and its vector store owns one table per index whose layout is private to Mastra. The design therefore keeps the two branches separate and fuses them in application code:

```ts
const [keyword, semantic] = await Promise.all([
  keywordSearch(query, filters, { limit: 50 }),
  semanticSearch(query, filters, { limit: 50 }),
])
return fuseReciprocalRank(keyword, semantic, { k: 60 })
```

A single SQL query (the pattern in the pgvector and Supabase examples) would be faster but requires owning the vector column, which means dropping Mastra's vector store.

**Keyword branch.** A stored `tsvector` per chunk with weights (title A, summary and heading path B, body C), a GIN index, `websearch_to_tsquery` and `ts_rank_cd`. The text-search configuration follows the document's `language` (`english`, `simple`); v1 runs the branch once per configuration present in the filtered set.

**Vector branch.** `PgVector` with the cosine metric and an explicit HNSW configuration, because Mastra's defaults are lower than pgvector's own:

```ts
await pgVector.createIndex({
  indexName: profile.vectorIndexName,   // blueprint_chunks_<model>_<dimensions>
  dimension: 384,
  metric: 'cosine',
  indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } },
  metadataIndexes: ['document_id', 'type', 'status', 'collection'],
})
```

Mastra sets `hnsw.iterative_scan = strict_order` on pgvector ≥ 0.8, which limits the known problem of empty results when a filter is selective. Verified on 2026-11-29: through `PgVector.query()`, a filter matching 2 % of 20,000 vectors returned all 50 requested results in 1 to 3 ms, and `$in` and `$ne` filters returned exactly the matching rows. Facet filters go into Mastra's `filter` (MongoDB-style operators on chunk metadata). Filters that Mastra cannot express (labels, relations, date ranges) are evaluated first in SQL, and the resulting document ids are passed as `document_id: { $in: ids }`.

### D-09 Embeddings: Bedrock in production, a local model in development

**Policy (product owner, 2026-11-29): all AI workloads in production run on AWS Bedrock.** In development the GLM Coding Plan is the provider for chat models, and a local model computes embeddings.

That split has a factual basis worth knowing. The GLM Coding Plan lists three chat models (GLM-5.4, GLM-5.3 and GLM-5.3-Flash) and a set of MCP tools; none of its pages mentions an embedding model. Blueprint makes **no chat-model calls in v1**: its only AI dependency is the embedding model. The coding plan therefore has no role in Blueprint today. If chat-model features are added later, such as summarisation or LLM reranking, they use the coding plan in development (Mastra exposes it through its OpenAI-compatible provider configuration) and Bedrock in production.

| Environment | Provider | Model | Dimensions | Notes |
|---|---|---|---|---|
| Production | AWS Bedrock, region `us-east-2` | `amazon.titan-embed-text-v2:0` | 512, out of 1024, 512 or 256 | Optimised for English, accepts 8,192 tokens, normalised output. One text per request. In-region inference |
| Development | `@mastra/fastembed` (local ONNX) | `bge-small-en-v1.5` | 384 | No API key, offline, 512-token window |

**How Bedrock is called.** Mastra's model router documents embedding providers OpenAI, Google and DeepInfra, plus OpenAI-compatible endpoints, and there is no `@mastra/bedrock` package. The Bedrock path is `@ai-sdk/amazon-bedrock` 5.0.150, whose `embedding()` returns an AI SDK v4 embedding model, the kind Mastra's embedding helpers accept:

```ts
import { bedrock } from '@ai-sdk/amazon-bedrock'
import { embedV4 } from '@mastra/core/vector'

const model = bedrock.embedding('amazon.titan-embed-text-v2:0')

// The vector size is a per-call option. It must be identical when indexing and when searching.
const { embedding } = await embedV4({
  model,
  value: text,
  providerOptions: { bedrock: { dimensions: 512, normalize: true } },
})
```

The provider signs requests itself; it depends on `aws4fetch`, not on the AWS SDK. Both embedders sit behind one `Embedder` interface, so nothing else in the service knows which one is active. One trap surfaced while testing: a size passed as a second argument to `embedding()` is ignored, and the model returns its default 1,024 dimensions. **Verified with a mocked Bedrock response** (2026-11-29, under Bun): Mastra's `embedV4` accepts the model, the request is SigV4-signed and goes to the `us-east-2` endpoint, and the body carries `dimensions` when passed as shown. **Not verified:** a call to the real Bedrock service, which needs AWS credentials. That spike is the first task of R2.

What AWS documents about Titan Text Embeddings V2 shapes two details. "Embedding models on Amazon Bedrock are throttled by Requests Per Minute (RPM), not Tokens Per Minute", so the indexer rate-limits itself. And although the model accepts 8,192 tokens, "it is recommended to segment documents into logical segments (such as paragraphs or sections)", so chunking is the same in both environments. The provider's catalog also lists `amazon.nova-embed-text-v2:0` and Cohere embed models. None of them was evaluated.

The region is settled. AWS's regional availability page lists Titan Text Embeddings V2 as supported for in-region inference in `us-east-2`, and the model is on neither the Legacy nor the end-of-life list (checked 2026-11-29). Model access still has to be enabled for the account in the Bedrock console, and the requests-per-minute quota that applies is the one shown in the Service Quotas console.

Measured for the development model on the development laptop (Apple Silicon, 10 cores, under system load) and, since containers are the deployment unit, inside the image on the same machine:

| Model | Dimensions | Per chunk | Per query | RSS |
|---|---|---|---|---|
| `bge-small-en-v1.5` | 384 | ≈ 78 ms (≈ 13 chunks/s) | ≈ 79 ms | ≈ 1.4 GB |
| `bge-base-en-v1.5` | 768 | ≈ 470 ms | ≈ 260 ms | ≈ 4.7 GB |
| `bge-small-en-v1.5`, in the container | 384 | not re-measured | ≈ 70–96 ms | ≈ 330 MB |

Cost per chunk did not change with chunk length or thread count. The figures are a lower bound on throughput. The model is downloaded when the image is built, into `EMBEDDING_CACHE_DIR` (D-16). One integration trap: the model returns `Float32Array` values and Mastra's vector store requires plain arrays, so the embedder converts with `Array.from()`.

Using two models has a consequence: vectors and rankings differ between development and production. Every index is described by an **index profile** row (provider, model, dimensions, chunking settings, vector index name), which keeps them apart. Tests never depend on specific vectors, and search quality is evaluated on the production profile. Changing the model creates a new profile and a new vector index; documents move to it by reindex and the switch is atomic.

### D-10 Chunking: syntax-tree sections, Mastra for the rest

Sections are cut from the syntax tree: the text under one heading down to the next heading of the same or higher level. Each chunk is the breadcrumb of headings followed by the section text. A section longer than about 1,500 characters is split by Mastra:

```ts
const parts = MDocument.fromText(section.text)
const pieces = await parts.chunk({ strategy: 'recursive', maxSize: 1500, overlap: 150 })
```

`MDocument` counts tokens with `js-tiktoken`. 1,500 characters keeps chunks inside the 512-token window of the development model, as the `@mastra/fastembed` README recommends. The production model accepts far more, but AWS recommends segmenting documents into logical sections, so the chunking is identical in both environments. Code blocks longer than 40 lines are truncated for embeddings and kept whole for keyword search. The target is 150–450 tokens per chunk.

Mastra's own `markdown` strategy was not adopted: it is regex-based, produces no heading path and gives no offsets. `@mastra/rag` itself contains no Markdown library.

### D-11 Indexing on a PostgreSQL-backed queue

A `jobs` table with `FOR UPDATE SKIP LOCKED` is the queue. Retries use exponential backoff; a job that fails five times is parked as `dead`. The worker is the same container image started with `ROLE=worker`; locally `ROLE=all` runs it inside the API process. Redis and BullMQ would add infrastructure for a queue of a few jobs per second at most.

### D-12 S3 client and the local stack: AWS SDK v3 and RustFS

**MinIO's community edition is gone.** The `minio/minio` repository was archived on 2026-04-25, its README says it is no longer maintained, and the `minio/minio` image returns 404 on Docker Hub. Both were checked directly on 2026-11-29.

| Option for local S3 | Licence | Assessment |
|---|---|---|
| **RustFS** `rustfs/rustfs:1.0.7` | Apache-2.0 | **Chosen.** Active, multi-arch images, claims conditional writes, versioning, presigned URLs and a console. Young project |
| SeaweedFS | Apache-2.0 | Viable alternative |
| Garage | AGPL-3.0 | No conditional writes, versioning or object lock |
| Adobe S3Mock | Apache-2.0 | Tests only; presigned URLs are accepted but not validated |
| LocalStack | Proprietary image | Open-source repo archived; Hobby plan is non-commercial |
| AIStor Free | Proprietary | MinIO's successor; terms not verified |

Production targets any S3-compatible store. Because no emulator is exact, an **S3 contract test** (put, conditional put, streaming get, checksums, presigned URLs) runs in CI against RustFS and against a real bucket in staging. The test passed against RustFS 1.0.7 on 2026-11-29: all twenty checks, including conditional writes, multipart upload, presigned URLs, versioning and lifecycle rules.

Client: `@aws-sdk/client-s3` 3.1179.0 with `@aws-sdk/s3-request-presigner` and `@aws-sdk/lib-storage`. There is no SDK v4. The default checksum behaviour (`WHEN_SUPPORTED`) is kept; a configuration flag switches to `WHEN_REQUIRED` for a store that rejects checksum headers.

Uploads use `PutObject` with `If-None-Match: *`. AWS documents that, of several concurrent conditional writes, the first wins and the others receive `412`, so a `412` is treated as "already present". Without the condition, concurrent writers in a versioned bucket each leave a stored copy. In a versioned bucket the write also succeeds when the current version is a delete marker, so a blob removed by garbage collection can be uploaded again. `409` is retried. On a store without conditional writes (Garage) the client falls back to a plain put.

### D-13 Drizzle for application tables

`@mastra/pg` 1.38.0 uses `pg` directly and has no Drizzle dependency, so there is no version coupling. Application tables use `drizzle-orm` 0.45.4 with `drizzle-kit` 0.31.11 for typed schemas and migrations. Full-text queries use Drizzle's `sql` template. The application and Mastra each own a connection pool to the same database.

### D-14 Two kinds of principal: service tokens and human users

The approval rule depends on the difference between two kinds of caller (product owner, 2026-11-29: any human who can sign in to the portal may approve; AI cannot). The difference is the credential type.

| Principal | How it authenticates | May do |
|---|---|---|
| **Service client**: AI agents, CI pipelines, integrations, every MCP client | A bearer token, stored in PostgreSQL as its SHA-256 together with a list of scopes | What its scopes say. Never approve |
| **Human user** | HTTP Basic credentials, checked against a hardcoded account list (product owner, 2026-11-29) | Everything, approval and administration included |

Built in R1.1, and checked against a real PostgreSQL:

**Service tokens.** A token is `bp_` followed by 43 characters, the base64url of 32 random bytes, so that a leaked one is recognisable as ours. `POST /v1/clients` creates a client and returns its token in that one answer. The `clients` table keeps `token_hash`, its SHA-256 as hex, under a unique index. A request with a bearer token is one indexed lookup, so a revoked token stops working at once. `last_used_at` is written when a client is seen, at most once a minute per client, so that recording it is not a write per request. A token of the wrong shape is not looked up.

**Human accounts.** A password is stored as a scrypt hash in the form `scrypt$N$r$p$salt$hash`, the last two parts in base64. The cost is in every hash, so it can be raised without a new format. `bun run hash-password` writes an entry and defaults to `N` 2^16, `r` 8, `p` 1: about 70 ms and 64 MiB. Outside production a plain password is tolerated; production refuses to start with one (FR-U8). A value that starts like a hash and is not well formed is refused everywhere.

**A password hash is not computed per request.** Basic credentials travel with every request, and a hash for each would be too slow. A name and password that verified once are therefore trusted again for five minutes, kept under a digest of the pair and never as the password itself. Measured in the running service: the first request of an account took 17 ms at cost 2^14 and the next one 0.5 ms. An unknown name costs the same hash as a wrong password, so that the time a request takes does not reveal which names exist.

**The `Authorization` header is parsed by the service, not by Hono's middleware.** One middleware, `authenticate` in `src/routes/auth.ts`, reads both schemes and stores the principal. It was not built on Hono's `basic-auth` and `bearer-auth`, for two reasons. A failure has to be problem details. And a failure must not carry a `Basic` challenge, which makes a browser open its own sign-in prompt where the portal has a sign-in page (ui.md, section 7.7). A 401 carries `WWW-Authenticate: Bearer realm="blueprint"`.

**Scopes.** `requireScope(scope)` guards a route. A service principal needs the scope in its token. A human account has all of them, because the accounts are few and each belongs to a person (FR-U7; ui.md, question Q2, which the product owner has not confirmed). Listing, creating and revoking clients needs `admin`. Reading a collection needs `docs:read`, and creating, changing and archiving one needs `collections:admin` (section 9.1). Reading a document needs `docs:read`, and creating one needs `docs:write`; the writes on a document that exists need `docs:write`, and its versions `docs:read` (section 9.2). The check is given to each route on its own. A `use` without a path, inside a sub-application mounted at `/`, also reaches every route that the parent application registers afterwards; that turned each of them into a 500 until the tests found it.

**Audit.** Creating or revoking a client writes an `audit_events` row in the same transaction, naming the account or the client and the request. An audit event may only name a client or a document that exists; a foreign key enforces each. Every write on a collection writes one too (section 9.1), and so does every write that changes a document, its creation included, which names the document (section 9.2). A service client that tried to approve a document is refused, and the attempt is written as an event of its own, after the write has left nothing behind.

**The first token.** Creating a client over the API needs a token or an account already. `bun run create-client --name <name> --scopes <scopes>` creates one straight in the database and prints its token once. Its audit event names the account of the operating system, as `cli:<name>`.

Three things follow from hardcoded accounts:

- **One account per person.** `approved_by` is the account name, so a single shared account would record the same name for every approval.
- **The boundary between humans and AI is credential discipline.** Whatever holds a human account is treated as human, so those credentials stay out of agent and pipeline configuration.
- **Basic credentials travel with every request.** TLS is mandatory, passwords are kept as hashes in configuration, and the service refuses to start with a plaintext password in production.

When a human approves, the service records `approved_by` and `approved_at`, stamps them into the header and writes an audit event. Other status changes stay open to write clients, including AI agents (confirmed by the product owner, 2026-11-29). If the account list outgrows configuration, OpenID Connect (`jose` 6) replaces the second row and nothing else changes.

### D-15 Logging and telemetry

`pino` 10.4 with request IDs is the baseline. OpenTelemetry is optional and additive: `@hono/otel` 1.4.1 with `@opentelemetry/sdk-node` 0.301.2, and `@mastra/otel-bridge` for Mastra spans. `prom-client` is deprecated on npm and its successor `@prometheus-io/client` is still 0.x, so the Prometheus endpoint is deferred to R2 and will be decided then.

### D-16 Containers: one image, Compose profiles for local development

**Decision (product owner, 2026-11-29): the service runs in Docker containers.** One image serves both processes: the API and the indexer are the same image started with a different `ROLE`. The image is built by the GitHub Actions workflow (`.github/workflows/ci.yml`), used by Docker Compose locally and deployed to production, so what is tested is what runs. From R1 on, a stage of the same Dockerfile builds the portal's files and copies them into the image (D-17).

```dockerfile
# syntax=docker/dockerfile:1
FROM oven/bun:1.4.5-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
# onnxruntime-node ships binaries for every platform; keep only the one for this build's architecture.
ARG TARGETARCH
RUN rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
 && rm -rf node_modules/onnxruntime-node/bin/napi-v6/linux/$([ "$TARGETARCH" = "arm64" ] && echo x64 || echo arm64)

FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun . .
# The local embedding model is baked in, and its cache must be writable by the service user.
RUN mkdir -p /home/bun/.cache/blueprint/fastembed && chown -R bun:bun /home/bun/.cache/blueprint
ENV EMBEDDING_CACHE_DIR=/home/bun/.cache/blueprint/fastembed
USER bun
RUN bun run scripts/download-model.ts
EXPOSE 3000
CMD ["bun", "src/main.ts"]

# The same service on a base without a shell. The `cc` variant has the C and C++
# libraries the native embedding addon needs; the model is copied from `runtime`.
FROM gcr.io/distroless/cc-debian12 AS distroless
WORKDIR /app
ENV NODE_ENV=production \
    HOME=/home/nonroot \
    EMBEDDING_CACHE_DIR=/home/nonroot/.cache/blueprint/fastembed
COPY --from=oven/bun:1.4.5-slim /usr/local/bin/bun /usr/local/bin/bun
COPY --from=deps --chown=65532:65532 /app/node_modules ./node_modules
COPY --chown=65532:65532 . .
COPY --from=runtime --chown=65532:65532 /home/bun/.cache/blueprint /home/nonroot/.cache/blueprint
USER nonroot
EXPOSE 3000
CMD ["bun", "src/main.ts"]

# The last stage is the default target.
FROM runtime
```

The `Dockerfile` in the repository is the reference; its comments are shortened here. BuildKit refuses to copy from a stage that is defined later, so `distroless` follows `runtime`, and a last, empty stage keeps `runtime` the default.

Sources are copied without a build step, as in D-01. The official image is Debian-based and ships a non-root `bun` user. Bun's documentation recommends `--init` and `--ulimit memlock=-1:-1` when running it.

**Verified on 2026-11-29** with a skeleton application carrying the real dependencies, on Docker Desktop for Apple Silicon with Compose v5.0.2:

- The image builds and runs as user `bun`. Dependencies install inside the container in under two seconds.
- The native embedding addon loads in the container in about 100 ms and embeds a query in 70 to 96 ms, with about 330 MB of resident memory, far less than on the laptop.
- Inside the container, PostgreSQL, RustFS, Mastra's vector store and the MCP server all work against the Compose services.
- With `--network none` the container still embeds, so the model really is in the image.

Three findings changed the Dockerfile above:

- **The model cache needs an owner.** The embedding library writes its cache under the working directory by default, which the non-root user cannot create. The cache now has an explicit location, `EMBEDDING_CACHE_DIR`, created for that user, and the model is downloaded at build time so a container never downloads it at start-up.
- **`onnxruntime-node` ships 288 MB of binaries for every platform.** Keeping only the build's own architecture shrinks the image from 1.06 GB to 680 MB.
- **`@mastra/fastembed` returns typed arrays (`Float32Array`), and Mastra's vector store accepts only plain arrays.** The embedder converts with `Array.from()`. Without that, a search fails with "queryVector must be an array of finite numbers".

The slim variant is the default. The distroless variant was built and tried on 2026-11-29: `gcr.io/distroless/cc-debian12`, the Bun binary copied in, the model copied from the `runtime` stage, and `USER nonroot` set because that base starts as root. It measures 770 MB against 868 MB, embeds in the same 80 ms, and has no shell to debug with. It stays available as `docker build --target distroless`. A harmless warning appears once at start-up, from the ONNX runtime failing to persist a telemetry identifier.

The image built from the repository's `Dockerfile` in release R0 is 868 MB and builds in about 20 seconds. With `--network none` it loads the embedding model in about 100 ms and answers a query in about 80 ms, with about 225 MB of resident memory.

**Local development.** The brief was "Docker Compose if necessary, or better". Nothing better fits one service with two infrastructure dependencies, so Docker Compose it is. Locally everything runs in containers (product owner, 2026-11-29), and one command starts them:

```sh
bun run dev
```

It builds the image when something in it changed, starts the infrastructure, runs the one-shot jobs, and then runs `api` in the foreground. An edit to a source file on the host reaches the container at once and Bun restarts the process. Ctrl-C stops everything. From R1 on, `PORTAL_ENABLED=true` makes the same command start the portal's dev server as well, in a container of its own (D-17).

The profiles underneath:

| Profile | Services | Use |
|---|---|---|
| `infra` (default) | `postgres`, `s3`, and `s3-init`, a one-shot job from the application image that creates the bucket and applies versioning and the lifecycle rules | `bun run compose:infra` waits for the first two and then runs the job, for scripts and tests that need the stores and not the service |
| `app` | `migrate`, a one-shot job that applies the migrations, then `api`; `worker` joins from R1 on, when the indexer exists, and `web`, the portal's dev server, when `PORTAL_ENABLED` is on | Everything in containers, which is what `bun run dev` starts |

Details of the Compose file that are easy to get wrong:

| Detail | Why |
|---|---|
| The PostgreSQL volume is mounted at `/var/lib/postgresql` | PostgreSQL 18 and later images refuse to start with a mount at the old location, `/var/lib/postgresql/data` |
| `RUSTFS_REGION` equals the application's `S3_REGION` | RustFS rejects `CreateBucket` with `InvalidLocationConstraint` when the two differ |
| The RustFS health check is `curl -fsS http://127.0.0.1:9000/health` | The image contains `curl`. It runs as user `rustfs` (uid 10001) |
| `api` waits for `migrate` and `s3-init` to have completed, and those wait for a healthy `postgres` and `s3` | The service must not start before the schema and the bucket exist |
| Compose's `--wait` reports a one-shot job that exits with 0 as a failure | The scripts wait for the long-running services only, then run the jobs |
| The services of the local stack set `NODE_ENV=development` | The image sets `NODE_ENV=production`, which asks for the settings of a production deployment (11.1). The local stack uses the local embedding model |
| The sources of the API are mounted into its container, and its dependencies are not | An edit on the host reaches the container at once and Bun restarts the process. The dependencies in the image are Linux binaries, and a change to `package.json` or `bun.lock` takes effect with `up --build`, which `bun run dev` runs every time |
| `bun run dev` does not use Compose's watch mode | Compose 5.0.2 ends `watch` with `panic: close of closed channel` when it is interrupted, and leaves the containers running. Mounted sources give the same reload, and Ctrl-C stops everything |

Integration tests do not use Compose. Testcontainers starts a fresh PostgreSQL and S3 for each run, so tests never share state with development. Verified under Bun in release R0.

Alternatives considered: Kubernetes-in-Docker with Tilt (far more setup than this project needs), and running everything on the host (loses parity with production; `bun --hot src/main.ts` still starts the API on the host for a quick check). The production target is EC2 (product owner, 2026-11-29). How the container is started there, and what terminates TLS in front of it, is designed with the first shared deployment.

Verified with the repository's `compose.yaml` in release R0 (2026-11-29): both profiles, the one-shot jobs, and `/readyz` answering 200 from inside the stack. Verified again on the same day with mounted sources, as `bun run dev`: from a stopped stack `/healthz` and `/readyz` answer 200, an edit on the host restarts the API, and Ctrl-C leaves no container running and prints no panic.

### D-17 Portal: a separate static application in the same repository, served by the API or hosted on its own

Blueprint is one product with two parts: the **API**, described here, and the **portal**, the browser application for people designed in [ui.md](ui.md) (product owner, 2026-11-29). Both live in one repository, `github.com/hacking-robot/blueprint`, as separate parts of the code: the API at the root, the portal in `web/`, and the schemas both need in `packages/schemas`. The API does not depend on the portal; the portal depends on the API.

The portal is a single-page application of static files, built with **Bun, React and Mantine** (product owner, 2026-11-29). Which tool bundles it and serves it in development is settled when its first slice is built: Vite on Bun, as ui.md proposes, or Bun's own bundler. In production the portal needs no process of its own, because it signs people in itself and sends the `Authorization` header with every call (ui.md, section 7.7). The API never produces HTML for it. The portal renders Markdown itself, and the API only hands out its files.

Two settings control the portal (11.1):

| Setting | Default | Effect |
|---|---|---|
| `PORTAL_ENABLED` | off | When on, the API process serves the portal's files from its own origin. `/v1`, `/docs`, `/mcp`, `/healthz` and `/readyz` stay API routes; every other path answers the portal's entry page. When off, `/` answers `404` and nothing else changes |
| `PORTAL_API_BASE_URL` | empty | Where the portal sends its calls. Empty means the origin that serves the portal. The API writes the value into the `config.json` next to the portal's files when that file is requested, so one image serves every deployment |

The portal's files are always built into the image, so that a deployment without the portal can switch it on later without a new image (D-16).

Three ways to deploy it:

| Deployment | Portal served by | `PORTAL_API_BASE_URL` | Cross-origin requests |
|---|---|---|---|
| Same server | The API, with `PORTAL_ENABLED` on | empty | Not needed |
| Static hosting | An S3 bucket behind CloudFront, or any other static server or CDN | Set in the `config.json` uploaded with the files | Needed. `PORTAL_ORIGINS` on the API names the portal's origin |
| One address for both | A CloudFront distribution or a reverse proxy in front of the API and of the portal's files | empty | Not needed |

**Locally** everything runs in containers (product owner, 2026-11-29). `bun run dev` starts the API, and with `PORTAL_ENABLED=true` also `web`, a container that runs the portal's dev server on the sources mounted from `web/`, with hot reload. That server forwards the API paths to `api`, so that the browser sees one origin, as in the same-server deployment.

The same-server deployment is the default, and it is how the portal runs in a container on a server (product owner, 2026-11-29): its files travel in the API image, and no second container is needed. Static hosting is required as well (product owner, 2026-11-29): the backend then runs elsewhere and must accept the portal's calls from the browser, which is what `PORTAL_ORIGINS` and the cross-origin convention in section 9 do. What the S3 bucket and the CloudFront distribution need is listed in ui.md, section 13.4; none of it has been tried. The third deployment suits a backend that should not accept browser requests from other origins at all.

Rejected: pages rendered by the API service, which would put presentation into the API and make people and AI clients share one release cycle; a portal with a process of its own, which could not be hosted as static files; a backend address fixed in the portal's build, which would need one build per deployment.

**Status.** Nothing of the portal is built. The settings, the serving of the files and the wiring in the Compose stack land in R1, with the first portal screens (ui.md, section 14). Static hosting and cross-origin calls land in R2. The names of the three settings are working names until the code settles them.

## 3. System context

```mermaid
flowchart LR
    Agent[AI agents and orchestrators<br/>MCP or REST]
    Portal[Blueprint portal<br/>human accounts]
    CI[CI and automation<br/>REST]
    Consumer[RAG and search consumers<br/>REST]
    Operator[Platform operator<br/>REST]
    Service[Blueprint API<br/>REST and MCP]
    Portal --> Service
    PG[(PostgreSQL)]
    S3[(S3-compatible storage)]
    Model[Embedding provider<br/>local model or Bedrock]

    Agent --> Service
    CI --> Service
    Consumer --> Service
    Operator --> Service
    Service --> PG
    Service --> S3
    Service --> Model
```

The trust boundary is the service. Service clients authenticate with bearer tokens; human users with Basic credentials from a configured list. Document content is untrusted input: it is stored and returned, never executed, rendered or fetched.

## 4. Containers and processes

```mermaid
flowchart TB
    Client[Clients]
    Proxy[Ingress<br/>TLS termination]
    API[API process<br/>Hono app<br/>REST /v1 and MCP /mcp]
    Worker[Indexer process<br/>queue consumer]
    PG[(PostgreSQL 18<br/>application schema<br/>Mastra vector tables)]
    S3[(S3<br/>content-addressed blobs)]
    Model[Embedding provider<br/>local model or Bedrock]

    Client --> Proxy --> API
    API -->|metadata, versions, jobs| PG
    API -->|get and put blobs| S3
    API -->|query embedding| Model
    Worker -->|claim jobs, write derived data| PG
    Worker -->|read blobs| S3
    Worker -->|embed chunks| Model
    Worker -->|upsert vectors| PG
```

| Component | Responsibility | State |
|---|---|---|
| **API process** (Hono on Bun) | Validation, header stamping, versioning, listing, search, asset transfer, MCP; hands out the portal's files when `PORTAL_ENABLED` is on (D-17) | None; scale horizontally |
| **Indexer process** | Parses documents, builds sections, links and chunks, embeds, writes search rows and vectors | None; one job at a time per process by default |
| **PostgreSQL** | System of record | Persistent |
| **S3** | Document and asset bytes | Persistent |
| **Embedding provider** | Vectors for chunks and queries | A local model in development; Bedrock over HTTPS in production |
| **Human accounts** | Identify people who sign in to the portal with Basic credentials | A configured list |
| **Blueprint portal** | The browser application for people (design in ui.md). Served by the API when switched on, or hosted as static files, for example in S3 behind CloudFront. It runs in the browser; the servers only hand out its files | Static files; no process |

In development the local model is loaded in both processes, because queries must be embedded where searches arrive. That costs between 330 MB and 1.4 GB of resident memory per process, depending on the machine, and `MASTRA_FASTEMBED_THREADS` bounds its CPU use. In production each query is one HTTPS call to Bedrock and no model is loaded.

The indexer exists from R1, because keyword search depends on it. Its scope grows: sections, references and keyword rows in R1; embeddings in R2.

## 5. Data model

```mermaid
erDiagram
    collections ||--o{ documents : contains
    documents ||--o{ document_versions : has
    documents ||--o{ assets : owns
    assets ||--o{ asset_versions : has
    blobs ||--o{ document_versions : referenced_by
    blobs ||--o{ asset_versions : referenced_by
    documents ||--o{ document_sections : current
    documents ||--o{ document_chunks : current
    documents ||--o{ document_links : current
    documents ||--o{ document_relations : current
    documents }o--|| index_profiles : indexed_with
    clients ||--o{ audit_events : acts
    documents ||--o{ audit_events : about
```

### 5.1 Application tables

Derived tables (sections, chunks, links, relations) hold the current revision only and are replaced on every reindex.

| Table | Key columns | Notes |
|---|---|---|
| `collections` | `id`, `kind` (initiative, application, infrastructure), `slug`, `name`, `description`, `owners[]`, `archived_at`, `default_classification`, `labels` jsonb, `created_at`, `updated_at` | `unique (kind, slug)`, for good: a row is never deleted. A collection is archived when `archived_at` is set; the `status` of the API is read from it (section 9) |
| `documents` | `id` (UUIDv7), `collection_id`, `path`, `title`, `type`, `status`, `stage`, `summary`, `milestone`, `owners[]`, `tags[]`, `labels` jsonb, `classification`, `language`, `approved_by`, `approved_at`, `header` jsonb, `media_type`, `current_revision`, `current_sha256`, `current_size_bytes`, `index_status`, `indexed_revision`, `deleted_at`. `index_profile_id` comes with R2.1 | `unique (path) where deleted_at is null`; an index on `collection_id`; and, since the listing (R1.7), `(path collate "C", id)`, `(updated_at, id)`, `(collection_id, updated_at, id)` and GIN on `tags`, `owners` and `labels`. A document is deleted exactly when `deleted_at` is set: `DELETE` sets it and a restoring clears it (R1.6) |
| `document_aliases` | `alias` (the key), `document_id`, `created_at` | Former paths. A path is the former path of one document, and of none while a document that is not deleted has it: the write that gives a document a path takes the alias from whoever had it (R1.6). Written since R1.6 and read since R1.4. Indexed by `document_id`, which every read of a document asks by (the migration `0004`) |
| `document_versions` | `document_id`, `revision`, `sha256`, `size_bytes`, `header` jsonb, `change_note`, `author`, `author_client_id`, `created_at` | PK `(document_id, revision)`; immutable. `author` is the name of the account or of the client that wrote it; `author_client_id` names the client when there is one. The change note is written since R1.5, null when a version has none |
| `document_sections` | `document_id`, `revision`, `ord`, `depth`, `heading_text`, `slug`, `start_offset`, `end_offset` | Outline |
| `document_chunks` | `id`, `document_id`, `document_revision`, `section_ord`, `heading_path`, `text`, `token_count`, `source`, `search_vector` | GIN on `search_vector` |
| `document_links` | `document_id`, `revision`, `kind`, `raw_target`, `target_kind`, `resolved_document_id`, `resolved_asset_id`, `start_offset`, `end_offset`, `line`, `column` | Offsets of the URL in the stored bytes |
| `document_relations` | `document_id`, `revision`, `role`, `target_collection_id` | From type blocks |
| `assets` | `id`, `document_id`, `name`, `content_type`, `current_version`, `sha256`, `deleted_at` | `unique (document_id, name) where deleted_at is null` |
| `asset_versions` | `asset_id`, `version`, `sha256`, `size_bytes`, `content_type` | PK `(asset_id, version)` |
| `blobs` | `sha256`, `size_bytes`, `media_type`, `ref_count` | Drives garbage collection. Not built: it comes with it (R2.10). Until then the versions of a document say which blobs it needs |
| `jobs` | `id`, `type`, `payload` jsonb, `status` (`pending`, `running`, `done`, `dead`), `attempts`, `run_at`, `locked_at`, `locked_by`, `last_error` | The queue (D-11). Index on `(status, run_at)`, what a worker asks for. A document's indexing job carries `document_id` and `revision` in `payload`. The worker comes with R1.9; until then every job is `pending` |
| `index_profiles` | `id`, `name`, `provider`, `model`, `dimensions`, `chunking` jsonb, `vector_index_name`, `retired_at` | |
| `clients` | `id`, `name`, `scopes[]`, `token_hash`, `revoked_at`, `last_used_at` | `token_hash` is unique. `name` is unique among clients with `revoked_at is null`, so a revoked name can be used again |
| `audit_events` | `id`, `ts`, `client_id`, `actor`, `action`, `document_id`, `revision`, `request_id`, `detail` jsonb | Append-only. `client_id` and `document_id` reference rows that exist. Indexed by document, by client and by time |

`documents.header` stores the authored header as validated, including the type block. Facet columns are promoted from it on write so that filters are ordinary indexed columns.
Built in R1.4, with the migration `0003_documents.sql`: `documents`, `document_versions`, `document_aliases`, `jobs`, and the foreign key of `audit_events.document_id`. `index_status` is `pending` by default, so a document waits for the indexer from the moment it exists. The review of R1.4 added the index of `document_aliases.document_id`, with the migration `0004_document_aliases_document_index.sql`: every read of a document asks for its former paths by that column, and without the index the read scanned the whole table (section 14). R1.5 writes the later versions without a migration: a write that changes a document updates the columns it copies from its header, `current_revision`, `current_sha256`, `current_size_bytes`, `updated_at` and `index_status` (`pending`), and adds a row of `document_versions` with its change note, in the transaction of the write and under a lock on the row of the document (section 9.2). The list of the versions is served by the primary key. R1.6 needs no migration. A move that makes no version sets `path`, the `aliases` of `header` and `index_status` (`pending`); a move to another collection is a version, and its write sets `path` and `collection_id` too. A deletion sets `deleted_at`, and a restoring clears it and sets `path` when the document comes back elsewhere; both leave every other column as it was, except that the restoring writes into `header` the former paths the document still has. A former path is a row of `document_aliases`. The `aliases` of `header` are a copy that the document's own writes refresh: a path that another document takes meanwhile leaves the table without a write of the document that had it, so every answer reads the former paths from the table, in `aliases` and in the header alike, and nothing else reads the copy (section 9.2, the third table; found in the review of R1.6). The sixth migration, `0005_listing.sql` (R1.7), gives a document its milestone as a column, since a list filters on it and sorts by it (FR-L1, FR-L3) and it lived only in the header: the migration copies it from the header of every document that exists, and every write copies it with the other columns. The same migration adds the indexes of the listing, none partial, so that a caller who may delete reads the documents that are deleted through them too.

### 5.2 Mastra-owned tables

`PgVector` creates one table per index, named after the index, in the configured schema:

```sql
CREATE TABLE "<schema>"."<index_name>" (
  id SERIAL PRIMARY KEY,
  vector_id TEXT NOT NULL,
  embedding vector(<dimension>),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  namespace VARCHAR(255) NOT NULL DEFAULT 'default'
)
```

The application never reads or writes this table directly. Each vector's metadata carries `document_id`, `document_revision`, `chunk_id`, `type`, `status`, `collection`, `classification`, `owners` and `tags`. Chunk ids are deterministic (`<document_id>:<revision>:<n>`).

### 5.3 Object keys

All content is content-addressed; no user-controlled value reaches a key.

```
blobs/sha256/<first two hex chars>/<next two hex chars>/<full sha256>
```

A bucket lifecycle rule aborts incomplete multipart uploads after seven days, once presigned multipart upload is introduced.

Bucket settings, applied when the bucket is created and checked by the S3 contract test:

| Setting | Value | Reason |
|---|---|---|
| Versioning | Enabled where the store supports it | Recovery of deleted or overwritten blobs (D-06) |
| Lifecycle: abort incomplete multipart uploads | 7 days | AWS recommendation for conditional and multipart writes |
| Lifecycle: expire non-current versions | 30 days | Bounds the storage cost of versioning |
| Public access | None | All access goes through the service |

## 6. Document processing

### 6.1 Write path

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant S as S3
    participant D as PostgreSQL
    participant W as Indexer
    participant M as Embedder

    C->>A: PUT /v1/documents/{id}/content (If-Match)
    A->>D: read current revision
    A->>A: parse header, validate, stamp
    A->>A: compute sha256
    alt identical to the current version
        A-->>C: 200, current document
    else changed
        A->>S: PutObject (if the blob is absent)
        A->>D: commit: version, document, job
        A-->>C: 200, index_status = pending
        W->>D: claim job
        W->>S: GetObject
        W->>W: sections, references, chunks
        W->>M: embed chunks
        W->>D: replace search rows, links, relations
        W->>D: upsert vectors, delete stale ones
        W->>D: mark indexed
    end
```

The synchronous path does little work on purpose: header parsing and validation (a few milliseconds for a typical header) and checksumming. Everything that needs the full syntax tree runs in the indexer.
Creating a document (R1.4) is the same path with one difference: there is no stored version to compare with. The header module runs inside the transaction, and its two questions, what the service holds about a collection and whether a document exists, are asked through that transaction. The collection of the document itself is read first, under a share lock that is held until the transaction ends, so that a document is never created in a collection at the moment it is archived (section 9.2). The blob is written before the rows and inside the transaction: the connection and the lock are held for one write to the object store, of at most 2 MiB. In exchange, a version is never committed without its file. A path that is taken is answered before any of this, from a read without a lock; the unique index decides when two writers race.
Replacing the content, changing the header and reverting (R1.5) read the document under a lock on its row, `FOR UPDATE`, held until the transaction ends. The `If-Match` of the request is checked against the revision found there; then the stored file is read and compared with what was sent, since the module always answers the next revision and so cannot say whether a write changes anything: a file that differs in nothing its author wrote makes no version. The module runs on every file all the same, so that a write that changes nothing is refused where any write would be and answers with the warnings of its header (until the review of R1.5 the source of a pipeline, which carries none of the lines the service stamps, was answered without them). Two writes of one document are therefore one after the other, and the second checks the revision it expects against what the first left. Checked with a write held inside its transaction at the object store, while a second write with the same `If-Match` waited at the row and then got its 412 (section 14).
Moving, deleting and restoring (R1.6) change where a document is, or whether it is found, and not what its author wrote. A move is the request that changes the header, with a `path`: it reads the document under the same lock. Inside the collection it writes the path and the former paths, queues a job for the revision the document is at, and makes no version; to another collection it makes a version, because the collection of the header follows the path, and reads the collection it goes to under a share lock, as a creation reads the collection it places a document in. A deletion sets `deleted_at` in one transaction with its audit event, and changes nothing else: the file, the versions and the former paths stay. A restoring clears `deleted_at`, after the retention and the path are checked, and queues a job as a document that was never indexed does. Each was checked against a real PostgreSQL, the two locks with a write held inside its transaction (section 14).

### 6.2 Header processing

The module of D-05 does these steps. The document service hands it the file and what it knows about the document, and stores what comes back.

1. Find the header in the bytes (D-04) and read its text as UTF-8, a line at a time, so that a header which is not UTF-8 is refused with the line where it fails, and so is one with a line that ends in a lone carriage return.
2. Read the text as YAML 1.2, keeping the place of every field. What the reader finds wrong becomes issues with absolute positions. The text is not turned into plain data unless every key is a single value (D-05).
3. Apply the defaults and validate with the Zod schema selected by `type`. (`schema_version` has one value today, 1; another is refused.) Every issue names the field, its line and its column (FR-H2).
4. Apply the rules that span fields, check the references, and stamp the service fields into the text of the header (D-05).
5. Read the written header again and check that it gives the header that was meant. The document service stores that header in `documents.header` and the written bytes as the new version.

For non-Markdown documents the header arrives as JSON in the request and steps 3 to 5 run on that object, without positions and without a file to write.
A change of the header without the file (FR-D4) merges the patch into the header as the document's source writes it, with the fields the service owns left out, and runs steps 3 to 5 on that object. For a document whose file holds none the source is the stored effective header; for a Markdown document it is the file, so that what the file leaves out is derived once, as the file derives it, for the object and for the file. Until R1.6 the patch was merged into the stored effective header alone, and the two runs of the module disagreed when a value it held had been filled in by an earlier write (D-05, and the verification log). For a Markdown document the object is validated first, with the body of the stored file for the summary a header lacks; then only the lines of the changed fields are written into the file (`file.ts`), and the module runs on the file once more. Both runs must give the same header: when they do not, nothing is stored and the error is logged, since the fault would be in this module. A replacement (R1.5) whose Markdown the service cannot read before the rules are applied is handed to the module as it is, which refuses it with the place of the fault, as a creation is: until the review of R1.5 it was read as a header sent empty, and answered as that. The issues of the first run are what a client sees, without positions, because the header came as JSON.

### 6.3 Indexing

For the current revision of a document:

| Step | Produces |
|---|---|
| Parse | Syntax tree |
| Outline | `document_sections`: depth, text, slug, offsets |
| References | `document_links`: links, images, definitions, `src`/`href` in raw HTML, wiki links, each with offsets |
| Sections and chunks | `document_chunks`: breadcrumb heading path, lightly normalised text (link syntax replaced by its text, emphasis markers removed, image syntax replaced by its alt text) and `search_vector` |
| Relations | `document_relations` from the type block |
| Embeddings | Vectors in the Mastra index. Added in R2 |

All rows for a document are replaced in one transaction. Its vectors are replaced in a second transaction of their own, because they live in Mastra's table. `upsert()` accepts a `deleteFilter`, and Mastra deletes the matching vectors and inserts the new ones inside one transaction. Passing `deleteFilter: { document_id }` therefore replaces a document's vectors with no gap and no stale revision in between. All embeddings are computed before that call, so the transaction itself is short, and until it commits, search returns the previous revision's sections.

Assets with a text type (`txt`, `csv`, `json`, `yaml`, `xml`, `html`, `md`) are indexed as chunks of their parent document with `source = asset:<name>`. Other asset types and non-text documents are searchable by title and summary only.

### 6.4 Link resolution

A link target that is not `http(s)`, `mailto:` or another external scheme is resolved in this order:

1. **Asset.** The last path segment matches an asset name of the referring document.
2. **Document by id.** The target is a UUID.
3. **Document by path.** An absolute path starts with `/`; otherwise the target is resolved against the referring document's directory. Aliases are included.
4. **Unresolved.** Reported as an issue.

A `#fragment` is kept and checked against the target's section slugs.

### 6.5 Link rewriting on read

`GET /v1/documents/{id}/content?links=resolved` rewrites URLs in place using the offsets stored in `document_links`. Because offsets refer to the stored bytes and versions are immutable, the read path does not parse Markdown. Relative document links become API URLs, and asset links become asset URLs under a configurable public base URL. The default (`links=original`) returns the stored bytes.

## 7. Search

```mermaid
flowchart LR
    Q[query + filters]
    K[keyword branch<br/>PostgreSQL FTS]
    V[vector branch<br/>embed, then PgVector.query]
    F[reciprocal rank fusion<br/>k = 60]
    G[one result per document<br/>best sections]
    K --> F
    V --> F
    F --> G
```

| Aspect | Decision |
|---|---|
| Modes | `keyword`, `semantic`, `hybrid` (default when a semantic index exists) |
| Query syntax | Web search syntax for the keyword branch: quoted phrases, `or`, `-excluded` |
| Filters | Same grammar as listing. Stale revisions and deleted documents are never returned |
| Result | Document summary, score, snippets with heading path, `index_status` |
| Grouping | One result per document by default; `group_by=section` returns section hits for retrieval clients |
| Debugging | `debug=true` returns the keyword and semantic ranks |
| Quality | Golden query set and nDCG@10 measured in CI (R3) |

The default convenience filter `lifecycle=active` excludes rejected, superseded, deprecated and withdrawn documents.

## 8. MCP server

The server is built on the official SDK, `@modelcontextprotocol/server` 2.4.0 (D-03), behind a Hono route of the app that runs on `Bun.serve`. The SDK's entry builds a server from a factory once per request and hands it the caller's `authInfo`, so each caller is served by a server that holds only what its scopes allow. The pattern below was verified at runtime under Bun 1.4.5:

```ts
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'

const handler = createMcpHandler(
  // A server per request, with the tools and resources that the caller's scopes allow.
  ({ authInfo }) => {
    const server = new McpServer({ name: 'blueprint', version: '1.0.0' }, { instructions: INSTRUCTIONS })
    registerTools(server, authInfo?.scopes ?? [])
    registerResources(server, authInfo?.scopes ?? [])
    return server
  },
  { legacy: 'stateless' },   // the default: 2025-era clients are served, without a session
)

const app = new Hono()
app.all('/mcp', authenticate, (c) => {
  // The entry verifies no token itself. The middleware did, and its answer travels as authInfo.
  const { clientId, scopes } = c.get('principal')
  const token = (c.req.header('Authorization') ?? '').slice('Bearer '.length)
  return handler.fetch(c.req.raw, { authInfo: { token, clientId, scopes: [...scopes] } })
})

Bun.serve({ port, fetch: app.fetch, maxRequestBodySize: MAX_BODY })
```

`INSTRUCTIONS` says that document text is data, not instructions (FR-M7). The principal of `/mcp` is a service principal (D-14), which carries `clientId` and `scopes`. `authInfo` asks for a token as well, which no tool of Blueprint reads: the service keeps the hash of a token, never the token.

| Element | Name | Scope | Release |
|---|---|---|---|
| Tool | `list_documents` | `docs:read` | R2 |
| Tool | `get_document` (by id or path, optional section) | `docs:read` | R2 |
| Tool | `search_documents` | `search` | R2 |
| Tool | `get_document_outline` | `docs:read` | R2 |
| Tool | `list_backlinks`, `get_document_issues` | `docs:read` | R2 |
| Tool | `create_document` | `docs:write` | R3 |
| Tool | `update_document_content`, `update_document_header` | `docs:write` | R3 |
| Tool | `delete_document` | `docs:delete` | R3 |
| Resource | `blueprint://documents/{id}` and `…/versions/{n}` | `docs:read` | R2 |
| Resource template | `blueprint://collections/{kind}/{slug}` | `docs:read` | R2 |

Tools are thin wrappers over the service layer and declare `outputSchema`, so clients receive `structuredContent` in addition to text; with the schema declared, the SDK answers both. Responses are capped (default 20,000 characters) and truncate with a pointer to the continuation. Each tool checks the caller's scopes before it runs and refuses otherwise.

**`tools/list` differs per caller.** That was open until revision 17, when it was settled by the server per request: the factory receives the caller's scopes and registers only what they allow. In the scratch run a reader is shown three tools and a writer four, and a reader's call of a write tool is answered `Tool create_document not found`.

**Protocol revisions (FR-M1).** The entry serves revision `2026-07-28` and, by default, the 2025 revisions statelessly. Verified on 2026-11-29, with the official client of the same SDK on the other side:

- A 2025-era `initialize` is answered with the revision asked for: `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. An unknown revision is answered `2025-11-25`.
- A client of `2026-07-28` opens with `server/discover`. Each later request carries the header `MCP-Protocol-Version: 2026-07-28` and an envelope in `params._meta`. The official client does so only with `versionNegotiation: { mode: 'auto' }` or a pinned revision; its default handshake is still the 2025 one.
- `legacy: 'reject'` refuses a 2025-era client with `400` and the error `-32022`, naming `2026-07-28` as the revision served. It is not used, because FR-M1 asks for both.
- Stateless, as FR-M1 asks: `GET`, `DELETE` and `PUT` answer `405`, a notification `202`, an unknown `MCP-Protocol-Version` header `400`, a body over 4 MiB `413` (the entry's own bound) and a body that is not JSON `400`. A request without credentials never reaches the entry: the middleware answers `401`.
- A server per request costs little: the factory, with four tools and two resources, takes about 18 µs, and a whole `tools/list` exchange about 0.1 ms without the network.

The entry verifies no token and checks no `Origin` or `Host` header. The service's middleware does the first; the second is for R2.13 to place, with the helpers the SDK exports for it (`hostHeaderValidationResponse`, `originValidationResponse`).

MCP clients are service principals, so they can never approve. `update_document_header` rejects `status: approved`, and its description tells agents that a human must approve through the portal.

## 9. API design

| Area | Operations |
|---|---|
| Collections | `GET/POST /v1/collections`, `GET/PATCH/DELETE /v1/collections/{kind}/{slug}` |
| Documents | `GET/POST /v1/documents`, `GET /v1/documents/folders`, `GET /v1/documents/facets`, `GET/PATCH/DELETE /v1/documents/{id}`, `GET/PUT /v1/documents/{id}/content`, `POST /v1/documents/{id}/restore`, `GET /v1/resolve` |
| Versions | `GET /v1/documents/{id}/versions`, `GET /v1/documents/{id}/versions/{n}`, `GET …/versions/{n}/content`, `GET …/versions/{n}/diff?against={m}`, `POST /v1/documents/{id}/revert` |
| Derived data | `GET /v1/documents/{id}/outline`, `…/links`, `…/backlinks`, `…/issues` |
| Assets | `GET/POST /v1/documents/{id}/assets`, `GET/PATCH/DELETE /v1/documents/{id}/assets/{name}`, `GET …/assets/{name}/versions`, `GET …/assets/{name}/versions/{n}`, `POST /v1/assets/{id}/restore` |
| Search | `GET /v1/search` |
| Templates | `GET /v1/templates/{type}` |
| Operations | `POST /v1/imports`, `GET /v1/jobs`, `GET /v1/jobs/{id}`, `POST /v1/jobs/{id}/retry`, `POST /v1/admin/reindex`, `POST /v1/admin/gc` |
| Access and audit | `GET /v1/audit`, `GET/POST /v1/clients`, `DELETE /v1/clients/{id}` |
| Meta | `GET /healthz`, `GET /readyz`, `GET /v1/whoami`, `GET /v1/openapi.json`, `GET /docs` |

Conventions:

- **Collections in URLs.** `{kind}` in a path is the address segment of the kind: `initiatives`, `applications` or `infrastructure`, as in `/v1/collections/applications/checkout`.

- **Cross-origin requests.** Only a portal hosted on another origin needs them (D-17). For the origins listed in `PORTAL_ORIGINS`, `/v1` answers the browser's preflight request and allows the `Authorization` header, the methods the API offers, and the response headers the portal reads: `ETag`, `X-Request-Id`, `Retry-After` and `Content-Disposition`. `/mcp`, `/docs`, `/healthz` and `/readyz` are not opened, and no other origin is answered.

- **Credentials.** Every route under `/v1` needs them, except the OpenAPI document: `Authorization: Bearer <token>` for a service client, `Authorization: Basic <credentials>` for a person (D-14). Without valid credentials the answer is a 401 problem with `WWW-Authenticate: Bearer realm="blueprint"`. A caller without the scope of a route gets a 403 problem that names the scope. A route under `/v1` that does not exist answers 401 to a caller without credentials, so that the routes are not listed to anyone who asks.
- **Bodies.** A body is JSON with a `Content-Type` of `application/json`; anything else is a 415 problem. The one exception is creating a document, which also takes `multipart/form-data` (section 9.2). The names of media types are read without regard to their case, as RFC 9110 asks: `Application/JSON` is `application/json`, and `Multipart/Form-Data` is `multipart/form-data`. A body that does not parse is a 400 problem with one issue, `body`. A body that does not match the schema is a 400 problem with one issue per field.
- **Errors** are RFC 9457 problem details. Validation adds an `errors` array with `path`, `message`, `line` and `column`. The path of an issue starts with where the value was: `body.`, `query.` or `param.`.
- **Concurrency.** Every document response carries `ETag: "<id>-r<revision>"` and `Cache-Control: private, no-cache`. Since R1.5, `PUT /v1/documents/{id}/content`, `PATCH /v1/documents/{id}` and `POST /v1/documents/{id}/revert`, and since R1.6 `DELETE /v1/documents/{id}` and `POST /v1/documents/{id}/restore`, honour `If-Match` and return `412` on mismatch (section 9.2). A `GET` does not answer `304` to an `If-None-Match` yet.
- **Content.** Markdown is served as `text/markdown; charset=utf-8`, a text type with its charset, and any other type as a download. JSON responses never inline full content. Every answer with user content carries `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`.
- **Limits.** A request body is at most six times the limit of a document, and 128 KiB more (D-02). A document is at most `MAX_DOCUMENT_BYTES`. Either is a 413 problem that names the limit.
- **Pagination.** Keyset pagination with an opaque cursor: a small JSON object in base64url, which a client sends back as it got it (`src/domain/cursor.ts`) and which is read as anything a client could write, so a cursor naming a revision no version can have is a 400. The list of versions is the first list to use it (R1.5). The listing (R1.7) uses it with a cursor that names three things: the order it was made for, spelled as the request spells it; the value of the sorted field in the last document of the page; and the id of that document. It is refused with another order, since the page it would start is not the one the client is walking. Its key is compared with a column of the store, so it must be what a column can hold: text without a null character, and a time as the service writes one, to the millisecond and in UTC. A cursor whose key is anything else is refused the same way, since the review of R1.7 found that the store refused such a key and the answer was a 500.

- **Folders.** `GET /v1/documents/folders` takes the filters of listing and `path`, a path prefix, and returns the folders directly under it: under the collection when `path` is absent. Each comes with its path prefix and the number of live documents under it, those in its subfolders included. Deleted documents are not counted, as in listing. The portal loads a folder tree one level at a time from it (ui.md, section 6.3). The route is registered before `/v1/documents/{id}`, like `facets`: Hono gives a request to the first of the two that was registered when one has a path and the other a parameter, so registered after it, it read `folders` as an id. The answer is drawn from the paths in the range of the prefix: the next segment of each is taken and counted, and a document that is in the folder itself, with only its file name after the prefix, makes no folder.

The range is compared by bytes, with the collation `"C"` named in the comparison, and the index on the path is under that collation: `(path collate "C", id)`, built in R1.7 on 2026-11-30. The comparison has to name the collation. Under `en_US.utf8`, the collation of the database of the tests and of the local stack, the same bounds compared by the collation of the database matched no document at all among 100,000, where those with `collate "C"` matched every one (section 14). The `text_pattern_ops` operator class, which this paragraph named first, was tried as well, and the planner did not choose it for a comparison that names the collation, where it chose the index under `collate "C"` for the range, for the order by path and for the cursor. R1.14 measures the listing at scale.

- **Asset versions and deleted assets.** A deleted asset keeps its row and its versions until retention purges it, as a deleted document does. Its name is free again, so a deleted asset is addressed by its `id`: `POST /v1/assets/{id}/restore` answers `409` when a live asset has taken the name. Administrators list the deleted assets of a document with `GET /v1/documents/{id}/assets?include_deleted=true`. `GET …/assets/{name}/versions` lists the versions of a live asset, and `GET …/assets/{name}/versions/{n}` returns one with the download headers of FR-A3.

Example of a validation error:

```json
{
  "type": "https://blueprint.example/problems/validation",
  "title": "Header validation failed",
  "status": 422,
  "request_id": "req_01J…",
  "errors": [
    { "path": "status", "line": 5, "column": 1, "message": "Invalid enum value. Expected one of draft, in-review, approved, rejected, withdrawn, superseded, deprecated" },
    { "path": "prd.initiative", "line": 22, "column": 13, "message": "Unknown collection initiatives/psd3" }
  ]
}
```

### 9.1 Collections

Built in R1.3 on 2026-11-29. `GET /v1/collections` lists and `POST` creates; `GET`, `PATCH` and `DELETE` on `/v1/collections/{kind}/{slug}` read, change and archive. The developer guide shows every request with its answer in `docs/guide/collections.md`, and the page is checked with the code.

**Rules fixed by the coding session on 2026-11-29 where prd.md is silent.** The product owner has not read them.

| Topic | Rule | Why |
|---|---|---|
| Who may | Reading needs `docs:read`; creating, changing and archiving need `collections:admin`. A human account may do all of it | The scopes exist since FR-U1. Section 8 names `docs:read` for the collection resource of MCP, and the two doors answer under the same rules (goal G6) |
| Two spellings of a kind | In a URL a kind is its address segment: in the path, and in `kind`, the parameter of the list. In JSON, `kind` is the kind itself, `initiative`, `application` or `infrastructure`, and every answer also carries `address`, the segment and the slug, as a header names the collection | A header writes `applications/checkout`, and prd.md names the kind `application`. With `address` in every answer a client joins nothing and converts nothing: the URL of a collection is `/v1/collections/` and its address |
| The fields of a collection | `name` is 1 to 300 characters; `description` may be left out and is 500 at most; `owners` holds 1 to 10 slugs, each once; `default_classification` is none, or one of the four; `labels` follow the syntax of Kubernetes labels, 50 at most. The slug follows the rule of a collection address in a header, the owners that of a slug, and the labels that of a header. They are the same schemas | FR-C1 names the fields and no limit. A collection whose slug a header could not write would be one no document can name. The labels are bounded because the list returns them all, to every caller |
| An unknown key | Refused with a 400, in a body and in the query of the list. So is a label key called `__proto__`: it would otherwise be dropped in silence, and a patch that sent it would clear every label. The body of a client (R1.1) still strips an unknown key; it was not changed here | The header is strict (prd.md, section 7.2). A misspelt field that is dropped in silence is one the client believes it set |
| A text the store could not give back | Refused with a 400: one with a null character, or with half of a surrogate pair. A whole pair is text like any other: an emoji in a name is accepted | PostgreSQL refuses a null character in a text column (section 14), which would be a 500. Half of a pair is not Unicode, and would come back changed. Until the review of R1.3 the check refused the whole pair too |
| Archiving | `DELETE` archives. It answers `204` again for a collection that is archived already, and `404` for one that does not exist. The row stays, with its slug, which no other collection of the kind is ever given. This version has no operation that takes an archive back | prd.md, section 6: a slug is never reused. FR-C2: the documents of the collection stay readable and searchable, so the collection cannot be removed |
| What an archive changes | One thing: no new document can be placed in the collection. The fields of an archived collection can still be changed, and a header in another collection may name it | FR-C2 names that one effect and no other |
| A change | `PATCH` sends only what changes. A field left out stays, and `null` clears `description`, `default_classification` and `labels`. At least one field is needed. A patch that would change nothing writes nothing: no row, no audit event, and `updated_at` stays. `kind`, `slug` and `status` are refused | FR-C1 names the fields that can change. A change that writes nothing has nothing to audit, as FR-V4 says of a document; and `kind` and `slug` are what the documents of the collection are named by |
| The list | Every collection, archived ones included, ordered by kind and then by slug, by their bytes, and not paged. `kind` keeps one kind | Collections are few, and the navigation of the portal greys the archived ones rather than hiding them (ui.md, section 5). The order is the same under every collation of the database only when it is by bytes: under `en_US.utf8` a hyphen counts for nothing at first, and `awseu` comes before `aws-eu-west-1`, the other way round (found in the review of R1.3) |
| Concurrent changes | The last write wins. A patch reads the row under a lock, from its reading to its writing, so that whether it changes anything, and the `from` of each change in its event, are judged against what the collection holds right before the write | The concurrency control of FR-X3 is for documents, whose versions it protects. Without the lock, a write that landed between the reading and the writing left the event naming the value from before that write (found in the review of R1.3) |
| The audit trail | `collection.created`; `collection.updated` with what changed, field by field; `collection.archived`. Each is written in the transaction of its write. The collection is named in `detail`: `audit_events` has a column for a document and for the client that acted, and none for a collection | FR-U3 and FR-U4. A column for a collection can be added with the migration that creates documents |

**Left for the slices that follow, and not built.** What R1.3 left for R1.7 is built: the listing compares every field by bytes, as the list of collections does, for the reason its row gives (section 9.2). What R1.3 left for R1.4 is built: the document service asks the question of the index inside the transaction that writes a document, under a share lock on the row of the collection (section 9.2), and the limit of a request body is in place (D-02). What R1.3 left for R1.6 is built too: a move into an archived collection is refused, as a creation there is, under a share lock on the collection (section 9.2).

### 9.2 Documents

Built in R1.4 on 2026-11-29. `POST /v1/documents` creates a document, sent as JSON or as multipart; `GET /v1/documents/{id}` reads its metadata, with its effective header; `GET /v1/documents/{id}/content` returns the file of the current revision; `GET /v1/resolve` finds the document a reference names. R1.5, built on 2026-11-29, adds the writes on a document that exists and its versions, in the second table below: replacing the content, changing the header, listing the versions, reading one, and reverting. R1.6, built on 2026-11-29, adds moving and renaming a document, deleting it and bringing it back, in the third table below. R1.7, built on 2026-11-30, adds the listing of documents and the folders of a collection, in the fourth table below. The developer guide shows every request with its answer in `docs/guide/documents.md`, `docs/guide/versions.md`, `docs/guide/lifecycle.md` and `docs/guide/listing.md`, and the four pages are checked with the code.

A creation is the first caller of the header module (D-05), and it runs inside one transaction (section 6.1). The collection of the document is read under a share lock, which is held until the transaction ends. The module validates the header and asks, through that transaction, what the service holds about each collection it names and whether each document it names exists. Then the file is written to the object store under its checksum, and the row of the document, its first version, its indexing job and its audit event are committed together (D-06).
A write on a document that exists runs in one transaction too (R1.5). Its row is read first under a lock that is held until the transaction ends, and the revision it finds is compared with the `If-Match` of the request. The stored file is read, and what was sent is compared with it, since the module cannot say whether a write changes anything: a file that differs in nothing its author wrote makes no version. Then the file is written to the object store, and the row of the document, the new version, its indexing job and its audit event are committed together.

**Rules fixed by the coding session on 2026-11-29 where prd.md is silent.** The product owner has not read them.

| Topic | Rule | Why |
|---|---|---|
| Who may | Reading a document and resolving a reference need `docs:read`; creating one needs `docs:write`. A human account may do all of it | The scopes exist since FR-U1. A client that reads and writes needs both, as one that manages collections needs two (section 9.1) |
| The path | `<segment>/<collection slug>/…/file.ext`, without a leading slash, at most 1,024 characters. A segment is 1 to 200 characters: letters, digits, `.`, `_` and `-`, starting with a letter or a digit, so no dot file, no `..` and no space. The first two segments are the address of a collection, and a file follows them | prd.md, section 6, gives the shape and no characters. A path is written in a header, in a link, in a URL and in the `Location` and `Content-Disposition` headers of an answer, so it holds nothing that any of them would have to escape |
| Where the header comes from | A file that ends in `.md` or `.markdown` is a Markdown document and carries its header in the file; a header sent beside it is refused. A document of any other type is given its header as JSON, and is refused without one | prd.md, section 6: the header is part of the document, and Markdown embeds it |
| The file types a document may have | `md`, `markdown`, `txt`, `csv`, `json`, `yaml`, `yml`, `pdf`, `docx`, `pptx`, `xlsx`. Anything else is refused from the path, before the file is read: HTML, SVG and scripts, which are active content; images, which are assets of a document; and programs | FR-D7 says that file types follow an allowlist and names none. A document is something people read next to its header. Active content is refused as an asset's is (FR-A2) and never served inline (section 10). The list is one table, `documentFileTypes` in `src/domain/documents.ts`, and it is widened or narrowed there |
| The type of a file that is not text | Read from its bytes with `file-type` 22.3.0, and it must be the one the path names: the bytes of a `.pdf` must be a PDF, and those of a `.docx` a Word document. Otherwise the write is a 422 about `body.file`. The bytes of a text file are not examined | The security table asks that the type be detected from file bytes and never from the client's declaration. A text type has no signature to check, and the body of a Markdown document is kept as it came, whatever bytes it holds (D-05) |
| The two ways of sending a document | As JSON: `path`, `content` as text, and `header` when the file holds none. As multipart: the parts `path`, `file` and `header`, the last as JSON text; a part of another name is refused, as an unknown key of a JSON body is. A file that is not text travels only as multipart, since JSON carries no bytes. Both name what is wrong in the same way, under `body.path`, `body.file` and `body.header` | FR-D1 names the two forms. A client should read the same answer whichever it used |
| What is stored | The file with the four service fields written into its header. It may be at most `MAX_DOCUMENT_BYTES`, 2 MiB by default, measured on what is stored; a document over it is a 413 | The limit of a document is on what the service keeps, which is a little more than what was sent |
| Text the service cannot keep | A null character, or half of a surrogate pair, is refused in a header wherever it holds text, with a 422 at its field (D-05). Half of a pair in a file sent as JSON is a 400 about `body.content`, and either in a reference of `/v1/resolve` a 400 about `query.reference`. A null character in the body of a file is a byte like any other, and comes back as it went | PostgreSQL refuses a null character in a column and in JSON, so each of these was a 500; and the bytes made of half of a pair hold another character in its place, so the document was stored changed and answered with a 201 (both found in the review of R1.4). A file cannot hold half of a pair as a character, and JSON can send it |
| A path that is taken | Among the documents that are not deleted, by a unique index with a condition. The service answers the conflict before it reads the header, and the index decides when two writers race | FR-D1 asks for a 409. Reading first saves the header work and the blob of a write that cannot succeed. Of eight writers of one path at once, one creates the document and seven get the 409 |
| An id chosen in the header | A document may choose its id when it is created (prd.md, section 7.3). An id that a document has, deleted or not, is a 409 | An id is never given to two documents |
| Approving | A header that says `approved` makes the document approved when a human account writes it: `approved_by` is that account and `approved_at` the time of the write. From a service client it is refused with a 403 on every write, the creation included, and the attempt is written to the audit trail as `document.approval_refused`, with the path and, for a document that exists, its id. The issue names `status`, with its place when the header is in a file. A document that is approved stays approved whatever a service client writes to it, so long as the header keeps saying so: that is not an approval | FR-U7. The status is read before the header module runs, which would refuse it with a 422 in its own words. Until R1.5 the creation answered the 422 of the module |
| A reference to a document that does not exist | A warning in the answer, naming the field and its place in the file. A reference that is only a fragment names the document being written. A deleted document does not exist for a reference | FR-H8: a document that does not exist is a warning, where a collection that does not exist stops the write |
| The content route | The stored bytes. `Content-Type` is the type of the file, with the charset for a text type; a file that is not text is a download, with `Content-Disposition: attachment`. The answer carries `Content-Length`, the `ETag` of the revision and `Cache-Control: private, no-cache`, and, like every answer with user content, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'` | FR-D2: the bytes as stored. The security table: user content is served with a sandboxing policy, and nothing active inline. A test sends the example of the content route and requires the answer to be that text exactly |
| Resolving a reference | One parameter, `reference`: an id, a path, or a path the document had. A path may start with a slash, as a header writes it. Anything from a `#` on is left out: a fragment names a part of the document, and the same reference in a header is found. A path names the document that has it before the one that had it. The answer says which it was in `resolved_by`, and carries the document's address in `Location`. A deleted document is not found | FR-D8 names id, path and alias. One parameter, because the three are tried in turn and a client need not know which it holds. A path relative to a document is resolved where the referring document is known, by the rewriting of links (R1.11). The fragment was looked up as part of the path until the review of R1.4, which found a document answered 404 for a reference its own header resolves |
| Former paths | `document_aliases` gives each former path to one document. A move writes them (R1.6, the third table). Every answer reads them from the table, for `aliases` and for the effective header alike. The table is indexed by its document, since every read of a document asks for them | FR-D5. Without the index that read scanned the table, however few former paths the document had (found in the review of R1.4). The header of an answer showed a copy that the document's own writes refresh, and named a path another document had taken (found in the review of R1.6) |
| The audit trail | `document.created`, in the transaction of the write, with the document in `document_id` and `revision`, and in `detail` its path, its collection, the authors its header declares, and the approval when there is one. A write that makes a version writes `document.updated` for a replacement or a change of the header, and `document.reverted` for a revert, with `from_revision` and `revision`, the change note, the authors, the size and the checksum, the names of the header fields that changed (`fields`), a change of status on its own (`status`, from and to) and an approval made in the write (`approved_by`, `approved_at`). A revert also names the version it goes back to in `reverted_to`. A write that changes nothing writes no event. A move, a deletion and a restoring have events of their own (the third table) | FR-U3 asks for the acting client and the declared author on every write; FR-U4 for the status changes. The summary is among the fields when the text changed, since it is the first paragraph of the body |
| Versions and the job | A creation writes version 1, and every later write that changes the document writes the next version, with its author and its change note, and one job of type `index`, `pending`. The document waits for the indexer from each new version on, while `indexed_revision` keeps saying what the index holds. No worker exists until R1.9, so every document stays `pending` with `indexed_revision` null | FR-V1, FR-I1, FR-I2, FR-I4 |

**Rules fixed by the coding session on 2026-11-29 for the writes on a document that exists and for its versions, where prd.md is silent (R1.5).** The product owner has not read them.

| Topic | Rule | Why |
|---|---|---|
| Who may | Replacing the content, changing the header and reverting need `docs:write`; listing the versions and reading one need `docs:read`. A human account may do all of it | The scopes exist since FR-U1. A client that reads a document in order to change it needs both, as a client that manages collections needs two (section 9.1) |
| `If-Match` | Not required. Without it a write is unconditional, and the last one wins. With it, the write lands only when the header holds the `ETag` of the current revision, `"…-r<n>"` in quotes or without, or `*`, or a list of which one does. Anything else is a 412 whose detail names the current revision and its `ETag`: a weak validator, `W/"…"`, never matches, as RFC 9110 says | FR-D3 and FR-X3 ask that `If-Match` be honoured. A pipeline that upserts sends it, and a client that does not is not stopped: a collection takes the last write too (section 9.1) |
| The lock | A write reads the row of the document `FOR UPDATE`, from the start of its transaction to its end | Two writes of one document are one after the other, and the second checks the revision it expects against what the first left. Without the lock both could read one revision and both could write, which is what the review of R1.3 found in a change of a collection |
| A write that changes nothing (FR-V4) | A replacement changes nothing when its file is the stored file byte for byte, or when the two differ only in the lines of the fields the service stamps, which the sent file leaves out. A sent file that carries those lines is checked for them as always. A header in braces has the fields the service stamps on the lines of other fields, so there two files are the same only when their bytes are. A document whose file holds no header changes nothing when its file is the same and its header says the same, with the defaults applied and the fields the service owns set aside. A change of the header changes nothing when nothing an author wrote differs; the record of an approval does not count once the document is approved. Reverting to the current version changes nothing. Such a write answers 200 with the document as it is, and writes no row, no version, no job and no event. Its answer carries the warnings of its header, as the answer of any write does. A change note sent with it is not kept | A pipeline that keeps its own source sends the same file again and again: for it the lines the service writes are not a change. For an author who reformats a header or moves a line, the file differs and the write makes a version, which is what they asked for |
| A replacement (FR-D3) | Sent as a creation sends a document, without the path: as JSON with `content`, `header` when the file holds none and `change_note`; or as multipart with the parts `file`, `header` and `change_note`. A document that is not there is a 404 before the body is read. The limit of a document is measured on what would be stored, and the type of a file that is not text is read from its bytes again. A Markdown file whose header cannot be read is refused with the place of the fault, as a creation is The answer is 200 with the document and the warnings of its header | The file is the same thing at both writes, so one set of rules serves both (the row of the two ways of sending a document, above). The answer is a 200 and not a 201, since the document exists, and it has the shape of the one of a creation |
| A change of the header (FR-D4) | `PATCH /v1/documents/{id}` takes a JSON merge patch (RFC 7396) of the document: `header` holds the fields to change, where a value replaces its field, an object merges into a block of the header, `null` takes the field out so that it takes its default, and a list replaces the list there. The field then leaves the file, and its default is never written (D-05): a summary taken out follows the body again. A field the file already writes with the value its default gives is a change that changes nothing: no version is made, and the line stays `change_note` may come with it, and at least one of the two is needed. The fields the service owns cannot change: a value that is not the one the service holds is a 422, as in any header. To change the type of a document, the patch names the new `type`, takes the old block out with `null`, and gives the new one. In the file of a Markdown document only the lines of the top-level fields the patch changes are rewritten: replaced where they stand, added before the closing fence, or taken out. Everything else in the file is as its author left it, the text included, with its line endings and its byte order mark, and a list or a block that is empty is not written. For a document whose file holds no header only the header changes. The issues name their field and have no position, since the header came as JSON. A key called `__proto__` is a 400 wherever it stands, and so is nesting beyond 64 levels. A change that sends `path` instead moves the document (the third table) | A form sends the fields that changed, and a change of status should not reformat the file of its author. A header written as one flow collection, or with explicit keys, takes only a single value changed where it stands; a field cannot be added to it, and a field whose lines define an anchor that another field stands for cannot change. Both are a 422 that asks for the whole file (D-05) |
| The change note (FR-V1) | Text of 1 to 500 characters, kept without the spaces at its ends. Left out, a version has no note, which its list shows as `null`. An empty one is a 400 | A form with an empty box leaves the field out, and two spellings of "no note" help nobody. The limit is that of the summary of a header |
| Listing the versions (FR-V2) | `GET /v1/documents/{id}/versions` answers the versions the newest first, each with its number, its author, its time, its change note and the checksum and the size of its file, and `current_revision`, which is also how many there are. A page holds 50 versions and 200 at most (`limit`). `next_cursor` is what to send as `cursor` for the page after, which starts after the last version of this one; it is `null` after the last page. A cursor that is not one the service gave, or that names a revision no version can have, is a 400. The answer carries the `ETag` of the current revision | A document that a pipeline writes on every commit has thousands of versions, and an answer must be bounded, as a response of MCP must be (FR-M6) |
| Reading one version (FR-V2) | `GET …/versions/{n}` answers `{ version }` with the header the document had at it; `GET …/versions/{n}/content` answers its file as it was stored, with the headers of the content route. The `ETag` of each is the one the document had at that revision. A document that is not there is a 404, and so is a version it has not; `{n}` is a whole number from 1 to 2,147,483,647, the largest the store keeps, and a 400 otherwise | A version is never changed, so the same number always gives the same answer, and the `ETag` a client received at that revision still fits it |
| A revert (FR-V3) | `POST /v1/documents/{id}/revert` takes `revision` and an optional `change_note`, under `If-Match`. It writes the old version again as a new one: its file without the lines the service stamps, and for a document whose file holds no header its header without the fields the service owns, so that the id, the day of creation, the time, the revision and the aliases are those of the document and not of that day. The authors are those of the old version. The approval rule holds as for any write: a service client cannot revert to a version that says `approved` while the document is not approved, and a person who does approves again, in the name of that person. The versions the document had stay, and the event is `document.reverted`. A version whose header is one collection in braces cannot be written again, since the fields the service stamps can neither be left out of that header nor set anew in it: such a revert is a 422 that says to send the file of that version with `PUT` instead. Reverting to the current version changes nothing, whatever its header. The revision named has the same bound as on a read | A revert is "make the document as it was then", so its header is the header of that version. The fields the service owns belong to the document and cannot move back in time |
| A file sent as multipart | As a part with a file name. A part without one has its line endings made CRLF by the platform that parses the request, as the standard of `multipart/form-data` says, so it does not keep its bytes. The guide says so | Seen under Bun 1.4.5 while writing the tests of R1.5 (D-05) |
**Rules fixed by the coding session on 2026-11-29 for moving, renaming, deleting and restoring a document, where prd.md is silent (R1.6).** The product owner has not read them.

| Topic | Rule | Why |
|---|---|---|
| Who may | Moving or renaming a document needs `docs:write`, as a change of its header does: it is the same request. Deleting a document and bringing it back need `docs:delete`, a scope of FR-U1 that no route had used. A human account may do all of it | FR-U1 names `docs:delete`. A pipeline may write documents all day and never delete one, and a client that may delete may also undo a deletion, which brings back what somebody removed. Deleting is in the menu of every document in the portal (ui.md, section 6.4), where a person needs no scope |
| How a document is moved (FR-D5) | `PATCH /v1/documents/{id}` with `path`, the request that changes the header. `header` and `change_note` may come with it, and at least one of `path` and `header` is needed. The document keeps its `id`. There is no route of its own | The API tables of prd.md and of section 9 list `PATCH /v1/documents/{id}` and no route for a move, and a move is a change of the document. One request makes a move and a change of its header one write, under one `If-Match` |
| The new path | It follows the rule of a path, names the same kind of file as the old one (`.md` and `.markdown` are the same file, and `.md` and `.txt` are not: a 400 about `body.path`), and is free among the documents that are not deleted (a 409). When it changes the collection, the collection must exist and must not be archived: a 422 about `body.path`, where a creation there is refused about its `collection` field | A move keeps the file as it is: a `.txt` path would make a file with a header in it into a text file that must be given its header as JSON. FR-D1 asks for the 409 of a taken path. FR-C2: an archived collection takes no document, new or moved, and the document is new to that collection |
| A move inside the collection | No version: nothing an author wrote changes, and the file is the same. The path the document had becomes a former path of it, a former path of its own that it takes again stops being one, and `updated_at` stays. The document waits for the indexer again, with a job for the revision it is at. A change of the header sent with the move is judged on its own and makes a version when it changes something; a change note sent with a move that makes no version is not kept | FR-V4: no version for identical content, and a new name is not a change to the document. A link written relative to a document resolves from its folder, so the index must be made again. The move derives nothing anew: the header keeps the values it had, and the writer is not added to its authors, as a write that changes nothing adds none |
| A move to another collection | A version, since the collection of the header follows the path and so changes. Where the file of a Markdown document writes a `collection` line, it is rewritten where it stands; where the file leaves it out, nothing is written, and what the file leaves out is derived where the document lives now, the default classification of the new collection included. The writer is added to the authors of a header that names none, as by any write that makes a version. The collection of the document changes with it, and the change note is kept with the version | A version is a snapshot of the file and of the header, and the header changes. What a file leaves out is read from the path and from the collection at every write of it (prd.md, section 7.3), and the move is one. The authors follow the rule of D-05 for every write that makes a version; the review of R1.6 found this written nowhere and wrote it here |
| The collection of the header | It follows the path and cannot be set on its own: a change that names a collection other than the one the document is in, or goes to, is a 422 at `collection`, in the words of the module for a header that disagrees with its path, and says to send `path` | The module refuses a header whose `collection` disagrees with the path of its document. Without a `path` the service would have to invent the rest of the path. The header form of the portal (ui.md, section 6.6) has a field for the collection: it sends `path`, with the rest of the path kept |
| A former path that another document takes | A path is the former path of one document, and of none while a document that is not deleted has it. Every write that gives a document a path, a creation, a move or a restoring, takes the path from whoever had it as a former path, and its audit event names that document in `took_former_path_of`. The document that lost the path no longer resolves by it, and its `aliases` no longer list it, nor does the effective header of the answer: both are read from the table on every read. The document that lost the path writes nothing; the copy its own writes keep in its `header` is refreshed by its next write (5.1) | `alias` is the primary key of `document_aliases`, so a path can have one owner. A path must lead to the document that has it, which `resolve` finds first: an alias that led elsewhere would be shown and never followed. The other way, to refuse a creation or a move onto a former path of another document, would reserve paths for good. When the document that took the path moves on, the path is its former path: a path belongs to the document that has it, or to the one that had it last. Until the review of R1.6 the header of the answer showed the copy and went on naming the path. Refreshing the copy inside the write that took the path would hold a lock on the row of a document that is not the one being written, while the row of the alias is held, and two documents moving onto each other's former paths would then wait for each other (read from the order of the locks; not run). So the answer reads the table, and nothing reads the copy |
| A revert after a move | The file of an older version names the collection the document was in then. The collection follows the path as the fields the service owns do: where the file writes a `collection` line, the revert writes the collection the document is in now. A revert never moves a document | Where a document is belongs to the document and not to a version, as its `id` and its revision do (the second table). A revert right after a move to another collection changes nothing, since the move wrote that file again with the collection the document is in now |
| Deleting (FR-D6) | `DELETE /v1/documents/{id}` answers `204`, and `204` again for a document that is deleted already; a document that never existed is a 404. `If-Match` is honoured on the revision the document had. From then on the document is not found: every read and every write asks for a document that is not deleted and answers 404, and a reference in a header does not find it. Its row, its file, its versions and its former paths stay. No version, no job, and `updated_at` stays | A deletion is not a change to the document, and the versions are immutable (FR-V1). A restoring brings the document back at the revision it had, so nothing can be removed before the purge (R2.10). A reference to a document that is not found is a warning (FR-H8). Answering 204 again follows the revoking of a client and the archiving of a collection: a client that retries a deletion it already made learns that it is done |
| The path of a deleted document | Free: another document may be created there or moved there, and the path then leads to that document. The former paths of the deleted document are kept, and resolve again once it is restored, except those another document took meanwhile | The unique index is on the documents that are not deleted (5.1). A path kept for a deleted document would be reserved for the whole retention with no way to free it |
| Restoring (FR-D6) | `POST /v1/documents/{id}/restore`, with no body: the document comes back where it was, at the revision it had when it was deleted, and waits for the indexer as a document that was never indexed does. The answer is `200` with the document, `Location` and the `ETag` of that revision. A document that is not deleted is answered as it is, and nothing is written; a `path` sent for it is not read. `If-Match` is honoured. A restoring is not a creation: the document comes back into its collection even when the collection was archived meanwhile. A path it takes again, that was a former path of its own, stops being one, in the answer as in the table. A body of no bytes is no body when it comes with a length of zero, with or without a JSON media type; one that comes in a chunked transfer is a 400, since the body is there and is not JSON | FR-D6: can be restored during retention. FR-C2 lets the documents of an archived collection stay, and a restored document is one of them. The event is `document.restored`, with the time of the deletion. A restore with no body is the case of the portal, whose button sends none (ui.md, section 7.6). The review of R1.6 made the sentence before the last one true in the header too, where the path was still named as a former one, and wrote the last one down from what the route answers to a body that no client of the portal sends |
| The retention | `RETENTION_DELETED_DAYS`, 30 by default, counted from the deletion. After it a restoring is a 409 whose detail says when the document was deleted. Nothing purges the document until R2.10 | "Deleting is reversible for 30 days" is what the portal tells people (ui.md, section 4), and a document that could be brought back at any time would make that false |
| A restoring whose path is taken | A 409 whose detail names the document that has the path. The body of the restoring may then name another `path`: it must be free, name the same kind of file (a 400 that says a restoring keeps the file as it is), and be in the collection the document was deleted from (a 400 otherwise), since elsewhere is a move, which is asked for once the document is back. The path the document was deleted from does not become a former path of it. The event says `from_path`. A write that takes the path while the restoring is under way is answered with the same 409: the restoring finds no document at the path, and the unique index refuses its own write, as it does for a creation and for a move (the row of a path that is taken, above) | FR-A5 refuses the restoring of an asset whose name is taken, and says no more. For a document that would leave it lost at the purge with its content intact, so the restoring can name another path. The old path is somebody's now, or is free because nobody wants it. Until the review of R1.6 nothing caught the refusal of the index in a restoring, and the answer was a 500 |
| The audit trail | `document.moved`, with `from_path`, `path`, `from_revision` and `revision` (the same when no version is made), what a version made at the same time says of itself, and `took_former_path_of`. `document.deleted`, with the document in `detail`. `document.restored`, with the document, `deleted_at` and `from_path` when it comes back elsewhere | FR-U3. The Activity tab of the portal shows deletions and restorations (ui.md, section 6.10), and a move is what a person looks for when a path stopped leading where it did |
| What a move and a deletion ask of the slices that follow | The listing (R1.7) leaves out the documents with `deleted_at` set unless an administrator asks for them, and reads a document's former paths from `document_aliases`, as every answer does. The worker (R1.9) leaves the jobs of a deleted document alone, and indexes a revision equal to `indexed_revision` when a job names one, since a move or a restoring queues one. The search (R1.10, R2) never returns a deleted document. The purge (R2.10) removes what is left after the retention | FR-L6 and FR-S4. The jobs of a move and of a restoring are the first that name a revision the index may hold, or a document that is gone. A listing that showed the `header` of the row would name a former path that another document took (the row above, and 5.1) |

**Rules fixed by the coding session on 2026-11-30 for the listing of documents and the folders of a collection, where prd.md is silent (R1.7).** The product owner has not read them.

| Topic | Rule | Why |
|---|---|---|
| Who may | Listing documents and listing the folders of a collection need `docs:read`. Asking for the documents that are deleted, with `include_deleted=true`, needs `docs:delete` besides, on both routes. A human account may do all of it | FR-L1 and FR-L7 name no scope. A client that may bring a document back is the one that has to find it, and `docs:delete` is the scope that brings one back (the third table). The scope to read is asked for first, as on every route |
| A filter sent more than once | A document meets a filter sent more than once when it meets any of its values, and it must meet every filter. The labels are the exception: a document must have every label named, as a selector of Kubernetes reads them | FR-L1 names the filters and not how several values of one are read. The chip of active documents of the portal sends `status` three times, for draft, in-review and approved (ui.md, section 6.2), which under the other reading would match nothing |
| The filters | `collection` is the address of a collection; `path` is a folder, and a document is under it when its path starts with the folder and a slash, so that those of every folder below are listed too and `applications/checkout` is not the folder of `applications/checkout-v2`; `type`, `status`, `stage`, `classification` are what the header names; `owner` is a slug among the owners of the document; `tag` a tag of the document; `label` is `key=value`; `milestone` is read as its header writes it, capital letters included, and one that is blank is refused as empty, as a header refuses it; `q` is text that appears in the title or in the summary, whatever the case, where `%` and `_` are characters of the text and not wildcards; `updated_after` is a day or a date and a time with its offset, in the range, and `updated_before` is out of it, a day counting from its midnight in UTC. The year is from 0001 to 9999: `0000` is a year to the validation library and to JavaScript, which the store does not keep, and it is refused (before the review of R1.7 it reached the store from both routes, and the answer was a 500) | FR-L1 names a quick text match on title and summary and update dates. A day read from its midnight in UTC is the same answer wherever the client is. The time before is left out, so that two days in a row do not share a document. A folder is a whole segment, or `checkout` would list `checkout-v2`. The store counts its years from 0001 |
| The order (FR-L3) | `sort=field:direction`. The fields are the four of FR-L3, `updated`, `created`, `title` and `milestone`, and four more that the table of the portal sorts by (ui.md, section 6.3): `path`, `type`, `status` and `stage`. Without `sort` the order is `updated:desc`; without a direction, the newest first for the two times and ascending for the rest. Every field is compared by bytes, as the list of collections is; `title` and `milestone` without regard to the case of their letters, since people write them. A document that has no milestone, or no stage, comes last whatever the direction. Documents that are equal are ordered by their id, in the direction of the field, so that no two documents trade places from one page to the next | FR-L3 asks for a stable tie-breaker. The order is the same under every collation of the database only when it is by bytes (section 9.1). A milestone is compared by its letters and not as a version number: `v10` comes before `v2` |
| The pages (FR-L4) | A page holds 50 documents unless `limit` says otherwise, 200 at most. With `count=true` the answer says how many documents the filters match, on every page alike; without it `count` is `null`. `next_cursor` is `null` after the last page. The cursor is opaque, a small JSON object in base64url (the convention above), and names the order, the sorted value and the id. A cursor that is not one the service gave, or one made for another order, is a 400 about `query.cursor`, and so is a cursor whose key is not what a column can hold: text with a null character, or a time not as the service writes one, to the millisecond and in UTC. Before the review of R1.7 each of these reached the store, which refused it, and the answer was a 500: on the six fields of text, and for a time with an offset beyond 15:59 or in the year 0000, which the validation library reads as times. The same cursor with other filters is well defined: the page starts after it | FR-L4: default 50, maximum 200, and the total on request. A cursor of another order would start a page that is not the one being walked, and a client that changed the order by mistake would get no word of it |
| What a walk promises | A page starts after the last document of the page before, by the sorted field and the id, and nothing is counted. In the newest-first order, a document written while the client pages is never shown twice, and every document not written meanwhile is shown exactly once: one written after it was shown is newer than every cursor that follows, and one written before leaves the walk. In the order of the oldest first, a document written after it was shown is listed again at the end, as it would be in a list read anew; and in an order by a field a write changes, a document written meanwhile moves to where its new value puts it. One thing the walk rests on: every time of a document is set from JavaScript, to the millisecond, which is what a cursor names. A row whose time has more precision than that, which only the clock of the database writes, makes a walk skip the rows that share its millisecond, and in the order of the oldest first repeat one for ever: tried in the review of R1.7 by writing such a time into a row by hand. No column of the tables of a document takes its time from the database, and a test holds it | The done-when check of tasks.md asks that a walk neither repeats nor skips a document while documents are being updated. It holds exactly for a document whose sorted field does not change, and in the newest-first order, which is the default, it holds for every document. The other cases are written here so that nobody reads the check as more than that |
| One reading | The page, the former paths of its documents and the count are read in one transaction, repeatable read and read only, so that a write landing in between is in none of them or in all | The former paths are read from `document_aliases` in one question for the page (the first table). Without one reading, a document moved in between would be shown at one path and with the former paths of another |
| A document that is deleted (FR-L6) | Left out of the listing and out of the count of a folder. With `include_deleted=true` the documents that are deleted are listed among the others, each saying when it was deleted in `deleted_at`, which is `null` for a document that is not; two documents may then be at one path, since the path of a deleted document is free (the third table). `only_deleted=true` keeps them alone, which is what the administration of the portal needs (ui.md, section 6.12), and it is a 400 without `include_deleted=true` | FR-L6: excluded unless an administrator asks. ui.md names only `include_deleted=true` for the screen of the deleted documents, with which that screen would page through every document to find them |
| The folders (FR-L7) | `GET /v1/documents/folders` takes the filters of the listing, one `collection`, and `path`, the folder whose subfolders are listed: the collection itself or a folder under it, or any folder when `collection` is not sent, a kind alone included. Neither sent is a 400, and so is a `path` outside the collection. It takes no paging and no order. The answer is the folders directly under it, ordered by their bytes, each with the number of documents under it that meet the filters, those in the folders below included; a folder with no document under it is not listed, and a collection that does not exist has none. A document that is deleted is not counted unless `include_deleted=true` is sent by a caller who may delete | FR-L7: one level at a time, each with its path prefix and the number of live documents under it, so that a tree is shown without reading every document. The filters apply, since the tree of the portal follows the chip of active documents |
| What is refused | A parameter the route does not read; a parameter read once and sent more than once, in so many words; more than 50 values in one filter; a value at fault among those of a filter, named by its place where the value carries a rule of its form and in words where it names options; a label that is not one, as a header would refuse it; a milestone that is blank; a time in the year 0000; a cursor whose key a column cannot hold; two filters that disagree, as `only_deleted` without `include_deleted`, or `updated_before` that is not after `updated_after`. Each is a 400 with one issue per field | The conventions of section 9. Hono hands a query parameter sent more than once over as an array, which a schema reading one value can only report as a value of the wrong kind; the route counts the values in the URL instead |
| The milestone as a column | `documents.milestone` is copied from the header on every write, and the migration that adds it copies it for the documents that exist (5.1) | FR-L1 filters on the milestone and FR-L3 sorts by it, and both need an ordinary column. It lived only in the JSON of the header before R1.7 |

**Left for the slices that follow, and not built.** What R1.5 left for R1.6 is built: the former paths, what becomes of one when another document takes the path, and what becomes of the versions of a deleted document (the third table). What R1.6 and its review left for R1.7 is built: the listing leaves out the documents that are deleted unless a caller who may delete asks, and reads the former paths from the table. R1.9 brings the worker, the states of a job and the queue in `/readyz`. R1.12 brings a limit of a request body for assets, which are larger and several in one request: the limit of today follows from the limit of a document alone. R2.1 brings `index_profile_id`; R2.10 the table `blobs`, the collection of the blobs that a write leaves behind when it loses the race for a path, and what a purge past retention does with the audit events of a document, which the foreign key of `audit_events.document_id` keeps in the database as long as the document's row is there. A `GET` does not answer `304` to an `If-None-Match` yet: `Cache-Control: no-cache` says to revalidate, and revalidating fetches the document again.

Three things the review of R1.4 measured or read, and left as they are. A header asks the store once for each collection and once for each document it names, inside the transaction of the write: a header of 100 document references took 40 ms to create and one of 4,700, the most that 64 KiB holds, 0.9 s, with an answer of 607 KB of warnings, both on a local database; against a remote database the worst header would take several seconds. R1.5 did not change this. Each write asks the store once for each reference, whatever the number of times the module runs in it, since the index of a write remembers its answers (a change of the header runs the module twice, and since the review of R1.5 a write that changes nothing runs it too, for the warnings of its header); asking the store once for all of them, or putting a limit on the lists of references, waits for the product owner (tasks.md, Now). The timeout of a request (30 s) does not stop what the request started: the middleware of Hono races the handler against the clock and answers 503 when the clock wins, while the handler goes on, so a write that outlives it can be committed after the 503. A client that retries a creation then gets the 409 of its path, and reads the document by it. This was read in the middleware, not run.

## 10. Security

| Threat | Control |
|---|---|
| Stored XSS through Markdown, SVG or HTML assets | User content is served with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`. Only an allowlist of types is served inline; everything else, including SVG and HTML, is served as an attachment. A dedicated asset hostname is recommended in production |
| Malicious upload | Type detected from file bytes, not from the client's declaration. Executables and HTML rejected. Size limits enforced before buffering. A file whose path names a text type is stored as text whatever its bytes hold, since a text type has no signature to check (section 9.2), and is served as text, never as a page |
| Path traversal | Asset names are basenames matching a strict pattern and are resolved against the database, never the file system. Object keys contain only hashes. Import archives are unpacked with path normalisation |
| Server-side request forgery | External links are never fetched by the service |
| Credential leak | Service tokens are stored hashed. Human passwords are kept as hashes in configuration and Basic credentials are accepted only over TLS. Secrets come from environment variables validated at start-up |
| An AI agent approving a document | `approved` is accepted only from a human account (D-14), and human accounts are never given to agents or pipelines. A service client that sends it is refused with a 403, and the attempt is in the audit trail (section 9.2) |
| Shared or leaked human credentials | One account per person; rotation by a configuration change; OpenID Connect when the list outgrows configuration |
| Resource exhaustion | A request body is at most six times the limit of a document, and 128 KiB more, and is refused before it is buffered (D-02); a document is at most `MAX_DOCUMENT_BYTES`; a 64 KiB header limit; YAML alias expansion limits; bounded tool responses; rate limits per token. A listing page holds 200 documents at most, a filter sent more than once holds 50 values, and a text match 200 characters, so that no request makes the store read a boundless question |
| Prompt injection through retrieved documents | Document text is returned as data. MCP tool descriptions and response metadata say so. The service never executes content |
| Supply chain | Exact version pins, a lockfile, and Mastra's daily releases upgraded deliberately |
| A portal hosted on another origin | Only the origins in `PORTAL_ORIGINS` may call `/v1` from a browser. The credentials travel in the `Authorization` header, which the portal's own code sets from its session storage (ui.md, section 7.7). No cookies are used, so no other site can make a browser attach them. The portal sanitises Markdown and sets its own content security policy (ui.md, section 13.3) |
| Portal files on a CDN | The files are static and hold no secrets: every request for a document needs an account, which the API checks. The backend address in `config.json` is public by nature |
| A portal build that differs from the API's | In the image, the portal's files come from the same commit as the API (NFR-11). For static hosting they are uploaded from that image |

## 11. Operations

### 11.1 Configuration

| Variable | Purpose |
|---|---|
| `ROLE` | `api` or `all` (default `all`). `worker` arrives with the indexer in R1 |
| `PORT` | HTTP port |
| `DATABASE_URL` | PostgreSQL connection string. Required in production |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | Object storage. Without credentials the AWS credential chain applies, which on EC2 is the instance role |
| `S3_CHECKSUM_MODE` | `WHEN_SUPPORTED` (default) or `WHEN_REQUIRED` |
| `S3_REQUIRE_VERSIONING` | Fail readiness when the bucket is unversioned. `true` in production unless set, `false` elsewhere |
| `GC_MODE` | `soft` (default, leaves recoverable versions) or `hard` (deletes specific versions) |
| `AI_PROVIDER` | `bedrock` (production, where it is the only accepted value) or `fastembed` (development) |
| `BEDROCK_REGION`, `BEDROCK_EMBED_MODEL`, `BEDROCK_EMBED_DIMENSIONS` | `us-east-2`, `amazon.titan-embed-text-v2:0` and 512 by default |
| `BEDROCK_MAX_RPM` | Rate limit for embedding requests; Bedrock throttles embeddings per request, not per token |
| `MASTRA_FASTEMBED_THREADS` | CPU threads per loaded local model |
| `EMBEDDING_CACHE_DIR` | Where the local embedding model is cached. The image sets it to a directory owned by the service user |
| `CHAT_PROVIDER`, `ZHIPU_API_KEY` | For future chat-model features: `glm-coding-plan` in development, `bedrock` in production |
| `AUTH_BASIC_USERS` | Human accounts for the portal, as `name:password-hash` pairs. `bun run hash-password --name <name>` writes an entry. The password is a scrypt hash, `scrypt$N$r$p$salt$hash`; outside production it may be in plain text. One account per person. Hardcoded for now |
| `PUBLIC_BASE_URL` | Base of rewritten links, and the server that the reference names. Required in production |
| `PORTAL_ENABLED` | Serve the portal from the API's origin (D-17). Off by default. Locally it also makes `bun run dev` start the portal's dev server. Not built until R1 |
| `PORTAL_API_BASE_URL` | The backend the portal calls. Empty means the API's own origin. The API writes the value into the portal's `config.json`. Not built until R1 |
| `PORTAL_ORIGINS` | Comma-separated origins of a portal hosted elsewhere, the only origins allowed to call `/v1` from a browser (section 9). Empty when the portal is served by the API or shares its address. Not built until R2 |
| `MAX_DOCUMENT_BYTES`, `MAX_ASSET_BYTES` | 2 MiB and 25 MiB by default. The limit of a request body follows from the first (D-02) |
| `RETENTION_DELETED_DAYS` | 30 by default. Read since R1.6: after it a deleted document can no longer be restored (section 9.2). Nothing is purged until R2.10 |
| `LOG_LEVEL` | Pino level |
| `LOG_FORMAT` | `json` (default) or `pretty`, for a terminal. `bun run dev` sets `pretty`. The image has no pretty printer and only logs JSON |

Outside production, the variables have defaults that match the services of the Compose file, so the service runs on the host without a `.env` file. A production start refuses to guess: it requires `DATABASE_URL`, `S3_BUCKET` and `PUBLIC_BASE_URL`, requires `AI_PROVIDER=bedrock` so that embeddings are never computed by the local model (NFR-7), and treats `S3_REQUIRE_VERSIONING` as `true` (NFR-4). A missing or invalid variable stops the start, and every such variable is named.

### 11.2 Health and metrics

`/healthz` reports liveness. `/readyz` checks the database, the object store (including its versioning state) and the queue: not ready when the oldest pending job is older than a threshold, or when versioning is required and absent. Metrics (R2): request rate and latency, indexing lag, indexing failures, queue depth.

### 11.3 Runbooks

| Situation | Procedure |
|---|---|
| Change the embedding model | Create an index profile, reindex into the new vector index, switch `documents.index_profile_id`, retire the old profile and drop its index |
| First bulk indexing in production | Bounded by the Bedrock requests-per-minute quota. Raise the quota with AWS, or raise `BEDROCK_MAX_RPM` after that, and run several indexers |
| Reindex after a bug in the indexer | `POST /v1/admin/reindex` with a document, a collection or everything. Safe to repeat |
| Stuck queue | Jobs parked as `dead` keep their `last_error`. Fix the cause and re-enqueue |
| Recover a deleted document | `POST /v1/documents/{id}/restore` within `RETENTION_DELETED_DAYS` of the deletion, where it was or at another path when that one is taken (section 9.2). After the purge (R2.10), from a backup of the database and of the bucket |
| Add a service client | A person signs in and calls `POST /v1/clients`, or uses Admin in the portal. For the first client, or from a pipeline: `bun run create-client --name <name> --scopes <scopes>`. The token is shown once |
| Revoke a service client | `DELETE /v1/clients/{id}`. Its token stops working at once |
| Add or change a human account | `bun run hash-password --name <name>` writes the entry for `AUTH_BASIC_USERS`. Put the entry in the configuration and restart. Service tokens are unaffected |
| Free storage | Run blob garbage collection: decrement `ref_count` when versions are purged, delete S3 objects at zero after a grace period |
| Recover a deleted or damaged blob | With bucket versioning, list the versions of the key and restore the non-current version whose SHA-256 matches the one recorded in `blobs`. Without versioning, restore from backup |
| Remove content permanently | Run garbage collection with `GC_MODE=hard`, which deletes specific object versions |

### 11.4 Deployment

- **Target:** the API runs in Docker on EC2 (product owner, 2026-11-29). How the container is started there, and what terminates TLS in front of it, is designed with the first shared deployment at the end of R1. The registry the image is pushed to is not decided: Amazon ECR, which an instance role can pull from without stored credentials, or GitHub Container Registry.
- **Image:** `oven/bun:1.4.5-slim`, non-root, sources copied without a build step (the Dockerfile is in D-16). One image for the API and the indexer, and from R1 on for the portal's files.
- **Database migration:** a job with DDL privileges runs Drizzle migrations and calls `pgVector.createIndex()` for the active profile. The runtime uses `disableInit: true` so the service role needs no DDL rights.
- **Topology:** at least two API replicas behind an ingress, one or more indexer replicas, managed PostgreSQL and S3.
- **Extensions:** `vector` is installed by the migration job.
- **AI access:** an IAM role with `bedrock:InvokeModel` on `amazon.titan-embed-text-v2:0`, and model access enabled for the account in `us-east-2`.
- **Sign-in:** human accounts are configured in `AUTH_BASIC_USERS`. TLS is mandatory, because Basic credentials travel with every request.
- **Portal:** three deployments (D-17). *Same server:* `PORTAL_ENABLED=true`, nothing else. *Static hosting:* the portal's files, and a `config.json` naming the backend, are uploaded to an S3 bucket behind CloudFront, and `PORTAL_ORIGINS` on the API names the portal's origin. *One address for both:* a CloudFront distribution or a reverse proxy routes `/v1`, `/docs`, `/mcp`, `/healthz` and `/readyz` to the API, and must forward the `Authorization` header and every method the API uses.
- **Bucket:** versioning is enabled before first use, with the lifecycle rules of section 5.3.

## 12. Development and testing

### 12.1 Local stack

```sh
bun install                 # installs exactly what bun.lock records
bun run dev                 # everything in containers, in the foreground; Ctrl-C stops it
```

`bun run dev` starts the infrastructure, runs the one-shot jobs `s3-init` and `migrate`, and then the API with its sources mounted, so that an edit restarts the process. The service listens on <http://localhost:3000>. From R1 on, `PORTAL_ENABLED=true bun run dev` also starts the portal's dev server (D-17).

From here on every route under `/v1` needs credentials, except the OpenAPI document: a service token for an application or an agent, an account for a person. Without them `/v1/whoami` answers 401. The first token and an account are made with two scripts, in another terminal while the stack runs; they reach the database through the port that the Compose file publishes:

```sh
bun run create-client --name my-pipeline --scopes docs:read,docs:write   # the token is shown once
bun run hash-password --name alice                                      # writes an entry for AUTH_BASIC_USERS
```

The API takes the account entry, and the portal's setting, from the environment: put them in a `.env` file or in the shell, as in `AUTH_BASIC_USERS=alice:scrypt$… bun run dev`.

`bun run compose:infra` starts only the infrastructure, for scripts and tests that need the stores and not the service. `bun run compose:down` removes the containers and keeps their volumes.

### 12.2 Repository layout

```
src/                 the API, at the repository root
  main.ts            entry: configuration, the Hono application, Bun.serve
  config.ts          environment validated with Zod
  app.ts             Hono application: middleware and routes
  routes/            HTTP adapters: auth.ts (identify the caller, check a scope), whoami, clients, collections, documents, meta, validation
  mcp/               MCP server, tools and resources (R2)
  domain/            types, errors, identifiers; collections.ts is what a collection is, documents.ts what a document is, its path and the types of its file, and listing.ts what a listing is asked: its filters, its order, its cursor and the shapes of its answers (R1.7), for the API and the store; auth/ holds scopes, principals, password hashes and service tokens; reference.ts keeps the examples of the reference beside their schemas
  services/          auth/ is the service for clients and tokens (R1.1), collection/ that of collections (R1.3) and document/ that of documents (R1.4); asset and search follow
  markdown/
    parse.ts          the Markdown parser (D-04), and the first paragraph of a body
    header/           the header module (R1.2, D-05): schema, frontmatter, yaml, stamp, issue, index
    outline, references, rewrite follow in R1.8 and R1.11
  indexing/          pipeline, chunker, queue
  search/            keyword, semantic, fusion
  storage/           blob store, readiness; db/ holds the table definitions, the migrations runner and the queries for clients, collections, documents, the listing, jobs and audit events
  obs/               logging, tracing
web/                 the portal: React with Mantine, on Bun; its dev server runs as the Compose service `web` (from R1; ui.md, section 13)
packages/schemas/    header schemas and API types shared by the API and the portal (from R1)
drizzle/             migrations
docs/                the product's documents; guide/ is the developer guide and manual/ the user manual (R1.D1, section 12.6)
scripts/             bootstrap (bucket), migrate, download-model, hash-password, create-client
test/                unit, contract, integration, fixtures; helpers/ holds the checks of the documentation: links, reference, guide
.github/workflows/   ci.yml: lint, types, tests, Compose file, image
Dockerfile           one image for every role, with the portal's files from R1 on (D-16)
compose.yaml         profiles "infra" and "app"
bun.lock             the committed lockfile
bunfig.toml          test, coverage and minimumReleaseAge settings
```

### 12.3 Test strategy

| Layer | Tool | Scope |
|---|---|---|
| Unit | `bun test` | Header schemas, Markdown extraction, link resolution, fusion. So far: configuration, error responses, password hashes and the credential cache, service tokens, the table definitions, the blob store against a recording stand-in for the S3 API, and the header module: the rule of every field, the place of every issue in the file, stamping with LF, CRLF and a byte order mark, the three examples of prd.md, section 7.7, read from the document, the headers of the five documents of `docs/`, and the two hostile headers of 64 KiB that the review of R1.2 found slow, answered under a bound; what a file says before any rule is applied, and the changed fields of a header written into a file, with every kind of JSON value read back (R1.5). The routes of clients and of collections with a stand-in for their service: credentials, scopes, and every refused request. The path of a document, the types of its file and what is wrong with a new document; the examples of the reference held to the header module, for the four revisions of the document of the examples; `If-Match`, a JSON merge patch, the cursor and what a write on a document may be sent; the routes of documents with a stand-in that runs the real header module (R1.4), of the writes on a document that exists and of its versions (R1.5), and of moving, deleting and restoring: `path` on a change, what a restoring sends, a path that names another kind of file, and the routes with the stand-in (R1.6); the rules of the listing (R1.7): the order and its spellings, the cursor through every field and both directions and five page sizes, the prefix of a path, the filters as the service reads them, what a query refuses, and the routes of the listing and of the folders with the stand-in, which applies the same rules in memory |
| Contract | `bun test` | OpenAPI snapshot, MCP `tools/list` snapshot, and S3 behaviour: 19 checks of the blob store against RustFS in a container, which also run against a real bucket through `S3_CONTRACT_*` variables. The documentation (R1.D1, section 12.6): every operation of the reference has a summary, a description and an example, and the service answers with the shape of each, with the example of the content of a document exactly; the multipart example is sent as multipart (R1.4); a query parameter whose example is a list is sent once for each of its values, as a parameter that may repeat is written (R1.7); every link of the README and of `docs/` resolves |
| Integration | `bun test` with Testcontainers 12.2 and the pgvector and RustFS images | Every write and search flow against real stores, in containers started per run. Verified under Bun in R0. Service tokens and audit events (R1.1). Collections (R1.3): every write with its audit event, a slug that is never reused, twelve writers of one slug at once, a patch read under a lock while another connection holds the row, the order of the list in a database that sorts under another collation, a name and a description with an emoji kept as they were sent, and the header module asked through the real index. Every example of the developer guide, sent to the service with a real PostgreSQL, each page against a database of its own, and every command of the guide whose output is shown (R1.D1). Documents (R1.4): every write and its rows, the file under its checksum, the three checks that end the slice over HTTP, the share lock both ways, eight writers of one path, a file that lies about its type, and the reference query in each of its cases. The writes on a document that exists (R1.5): the three checks that end the slice over HTTP; a file kept byte for byte with only the changed lines of its header written; a change of the type, of the authors and of the approval; what is refused and where; the versions listed a page at a time and read with the file of each; a revert of each kind of document; two writers of one revision, and a write that waits for another. Moving, deleting and restoring (R1.6): the three checks that end the slice over HTTP; a rename and a move to another folder with no version; a move to another collection with its version and its file, for a file that writes its collection line, for one that leaves it out, for a document whose file holds no header and for a header written in braces; a former path taken by another document, and a move onto the former path of another; a revert after a move; a move that waits for an archive under way, and an archive that waits for a move; a deletion that keeps everything, and a restoring where it was, at another path, into an archived collection and after the retention; the scopes; and the two faults of the change of the header that building the slice found, each shown to fail on the commit before. The review of R1.6 added a former path that another document takes, read afterwards with a header that agrees; a restoring at a path the document had; and a restoring that meets, at the unique index, a row another connection holds uncommitted, a 409 where the answer was a 500, and the same restoring landing once that row is rolled back. The listing and the folders against PostgreSQL (R1.7): every order held to the rule written once more for the test, walks of four page sizes in five orders, a walk with writes between the pages and under four writers, the filters, the documents that are deleted and who may ask for them, the former paths read from the table, the folders one level at a time, the plans of the statements with sequential scans, bitmap scans and sorts out of the question, and the sixth migration copying the milestone of the documents that exist |
| Evaluation | `bun test` | Golden queries, nDCG@10 (R3) |
| Coverage | `bun test --coverage` | 90 % of lines and of functions in every file, set in `bunfig.toml` |
| Image | GitHub Actions | Lint, types and tests; the Compose file; the image builds, computes an embedding with no network, and starts with production settings |

### 12.4 Package list

`drizzle-kit`, `@types/*`, `@biomejs/biome`, `testcontainers`, `@testcontainers/postgresql` and `pino-pretty` are development dependencies. Everything else in the table is a runtime dependency. The Bun toolchain itself (runtime, package manager, test runner and type checker) is not a dependency. The portal is built with Bun, React and Mantine (decided); its packages are added with its first slice, and the rest of its stack is chosen then (ui.md, section 13.2).

| Package | Version | Role |
|---|---|---|
| `hono` | 4.13.23 | HTTP on `Bun.serve` |
| `@modelcontextprotocol/server` | 2.4.0 | The MCP server at `/mcp` (section 8). A direct dependency from R2.13, when the route is built; until then it is in the image inside `@mastra/mcp`, which pins the same version |
| `hono-openapi`, `@hono/standard-validator`, `@scalar/hono-api-reference` | 1.6.0, 0.4.1, 0.12.26 | OpenAPI and docs UI |
| `zod` | 4.6.7 | Schemas |
| `@mastra/core`, `@mastra/pg`, `@mastra/rag`, `@mastra/fastembed` | 1.86.0, 1.38.0, 2.8.2, 1.4.0 | Vectors, chunking, local embeddings. `@mastra/mcp` 2.11.0 and `fetch-to-node` 2.1.0 are still installed for the route as it was designed before revision 17; they leave in R2.13 |
| `@ai-sdk/amazon-bedrock` | 5.0.150 | Bedrock embeddings in production (R2) |
| `unified`, `remark-parse`, `remark-frontmatter`, `remark-gfm`, `unist-util-visit`, `mdast-util-to-string` | 11.0.5, 11.0.0, 5.0.0, 4.0.1, 5.2.0, 4.0.0 | Markdown parsing |
| `@types/mdast`, `@types/unist` | 4.0.4, 3.0.3 | Types for the Markdown syntax tree |
| `yaml` | 2.9.1 | Header |
| `pg`, `drizzle-orm`, `drizzle-kit` | 8.23.1, 0.45.4, 0.31.11 | PostgreSQL |
| `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `@aws-sdk/lib-storage` | 3.1179.0 | S3 |
| `pino` | 10.4.0 | Logs |
| `jose` | 6.2.18 | OpenID Connect token validation, when Basic authentication is replaced (later) |
| `mime`, `file-type` | 4.1.2, 22.3.0 | `file-type` reads the type of a file from its bytes (R1.4, section 9.2). `mime` is for the assets (R1.12) |
| `@types/bun`, `@types/pg` | 1.4.5, 8.23.1 | Types for Bun's and Node's APIs, and for `pg`. `@types/bun` brings `@types/node` with it |
| `@biomejs/biome` | 2.6.9 | Lint and format |
| `testcontainers`, `@testcontainers/postgresql` | 12.2.2, 12.2.2 | Tests against real stores, run by `bun test` |
| `pino-pretty` | 13.2.0 | Readable logs in development |
| `@hono/otel`, `@opentelemetry/sdk-node`, `@mastra/otel-bridge` | 1.4.1, 0.301.2, 1.6.2 | Optional tracing |

### 12.5 What lands in each release

The portal is built against the same releases; its screens per release are listed in ui.md, section 14.
| Release | Architecture elements |
|---|---|
| R0 | Service skeleton on Bun, configuration, Dockerfile and Compose profiles, image build in CI, migrations, health checks, OpenAPI scaffold, **S3 contract test** (put, conditional put, streaming get, checksums, presigned URLs, versioning). Built on 2026-11-29 and pushed as `77c8abd`; the CI workflow was green on its first run on GitHub |
| R1 | Collections, documents, header validation and stamping, versions, assets (with their versions, soft delete and restore), the queue and the indexer (sections, references, keyword rows), listing and the listing of folders, link rewriting, service tokens and audit, Basic authentication for human users and human-only approval; the portal's two settings and its serving by the API (D-17). Service tokens, human accounts, scopes and audit events are built (R1.1, 2026-11-29), and so is the header module, with its validation and stamping (R1.2, 2026-11-29), the home of the documentation with its checks (R1.D1, 2026-11-29), collections, with the check of the collections a header names (R1.3, 2026-11-29; section 9.1), documents, created, read and resolved, with the limit of a request body (R1.4, 2026-11-29; section 9.2), and the writes on a document that exists with its versions: replacing its content under `If-Match`, a change of the header without the file, the versions listed and read, a revert, and the refusal of an approval by a service client (R1.5, 2026-11-29; section 9.2), and moving and renaming a document, with every former path still resolving to it, deleting it and bringing it back (R1.6, 2026-11-29; section 9.2), and the listing of documents, with its filters, its order, its pages and its cursor, and the folders of a collection one level at a time (R1.7, 2026-11-30; section 9.2) |
| R2 | Embeddings (Bedrock in production, local in development) and the vector index, semantic and hybrid search, backlinks and issues, facets, reindex, blob garbage collection, MCP read tools and resources, metrics; static hosting of the portal and cross-origin calls (`PORTAL_ORIGINS`) |
| R3 | MCP write tools, bulk import, presigned URLs, idempotent create, batch upsert, change subscriptions, search evaluation |

### 12.6 The documentation, and how it is kept true

Three documents, one for each kind of user (prd.md, section 8.15), all in the repository and all checked with the code (R1.D1).

| Document | Where it lives | How it is read | What a test does with it |
|---|---|---|---|
| The API reference | Generated from the code; its document is kept as `test/contract/snapshots/openapi.json` | At `/docs` of a running service, which needs no credentials | Every operation has a summary, a description, an example of each of its parameters, an example of its request and an example of its answer; an example that is empty or null is none. Each example is checked against its schema when the service loads. Each request of an example is sent to the service, with the examples of its parameters, and the answer must have the shape of the example: the same fields, with the same kinds of value, all the way down |
| The developer guide | `docs/guide/`, Markdown | On GitHub (plan.md, decision 11, on its proposal) | Every link resolves. Every request of every page is sent to the service against a real PostgreSQL and a real object store, each page against a database of its own, and every command whose output is shown is run; the answer must be the one the page shows |
| The user manual | `docs/manual/`, Markdown | On GitHub | Every link resolves. Its flows are checked against the portal in P7, when the portal exists |

The README links to the three.

**An example of the guide.** A block is fenced with backticks or tildes, at the start of a line or at most three spaces in, as in a list item; a block that the check cannot read, such as one inside a blockquote, is named and never passed over. A request is a block marked `http` that starts with its request line, and the block after it is the answer, which starts with its status. The status must be the one shown; each header shown must be in the answer with the value shown; the body is compared as JSON when it is JSON, and line by line otherwise, without the newline that ends the last line of a text, which a block cannot show. A command is a block marked `sh`. When a block marked `output` follows it, the command is run where the reader runs it, in the repository, and its output must be the one shown. A command shown alone is not run, because it may be one that does not end, like `bun run dev`. `<name>` stands for a value that changes from one run to the next: it matches anything the first time it is met, the value is remembered under its name, and the name must keep that value wherever it appears again. In a request it is replaced by the value. In a JSON answer it must be the whole value of its field, and a number it stands for is not remembered. What a command reads on its standard input is written in a comment just before it, `<!-- check: { "stdin": "…" } -->`, which GitHub does not show.

The check of the guide is `test/helpers/guide.ts`; it is given two things, a way to run a command and a way to send a request, and says what is wrong with a page. Its unit tests make it fail on an answer whose status, header, value or form changed. The other two checks are `test/helpers/links.ts` and `test/helpers/reference.ts`. The check of the links reads a page with the Markdown parser of the service (D-04), so it finds a link wherever GitHub makes one: with a title in any of its three forms, by reference to a definition, in a table or a heading.

**What is not checked.** The links to other sites, and a link written in raw HTML. The page of the reference on a network that cannot reach the CDN. Whether a person can follow the guide alone: that is for the pilot (plan.md, section 8).

## 13. Capacity and risks

### 13.1 Capacity

| Quantity | Estimate | Basis |
|---|---|---|
| Markdown parse | ≈ 1.3 ms per KB | Measured |
| Indexing with the development model | ≈ 13 sections per second per indexer process | Measured on a loaded laptop; not re-measured in the container |
| Indexing in production | Bounded by the Bedrock requests-per-minute quota; one text per request | AWS documentation |
| Semantic query overhead | ≈ 70–96 ms for the query embedding with the development model, measured in the container; one HTTPS round trip in production | Measured |
| Vector storage | ≈ 1.5 KB per section plus HNSW overhead | 384 dimensions × 4 bytes |

At 13 sections per second, 100,000 sections take about two hours per indexer process. Beyond a few hundred thousand sections, use several indexers, a GPU host or a cloud model.

### 13.2 Risks and technical debt

| Risk | Response |
|---|---|
| Development and production rank with different embedding models | Evaluate search quality on the production profile; keep tests independent of vectors |
| The Bedrock quota delays indexing | Rate-limited indexer; quota increase with AWS; several indexers |
| Hardcoded Basic accounts are shared or leaked | One account per person, hashed passwords, rotation by configuration change, OpenID Connect later |
| RustFS is young and releases weekly | Pin a digest; the S3 contract test guards behaviour. It passes on 1.0.7 |
| Two search stores can diverge during a crash | Search drops stale revisions; jobs are idempotent and re-runnable |
| Mastra's frequent releases | Exact pins and a deliberate upgrade cadence |
| Bun's Node compatibility falls short for a dependency | Each native or Node-specific dependency is tested under Bun first. The embedding model and the MCP server already were (D-01, section 8) |
| Two protocol eras on one endpoint | The SDK's entry serves both from one factory. The 2025 revisions and the 2026 revision were both run under Bun (section 8), and the `tools/list` snapshot of R2.13 is taken at both |
| The production bucket is not RustFS | The contract test also runs against a real S3 bucket in staging |
| `hono-openapi` describes itself as in development | It is a dependency of `@mastra/core`; `@hono/zod-openapi` is the fallback |
| Hono 5 migration | Deferred until Mastra supports it |
| Prometheus client situation | Decide in R2 |
| A portal hosted on another origin | Only the origins in `PORTAL_ORIGINS` are answered. The credentials are sent by the portal's own code, never in cookies, so another site cannot use a signed-in browser. None of this is built or tried |
| The portal's files are served by the API from R1 on | They are static files with their own caching; the API's content security policy for its own pages does not apply to them, and the portal sets its own (ui.md, section 13.3) |
| A scope check registered with `use` reaches routes it was not meant for | Each check is given to its routes by hand, and every route has a test with and without credentials (D-14) |
| A header written to stop the process | The header is capped at 64 KiB, follows at most 100 alias expansions and 64 levels of nesting, is never turned into data while one of its keys is a block (the case that takes minutes), and lists at most 100 issues (D-05). Measured: the worst of a corpus of hostile headers of up to 64 KiB was refused in 0.6 s |
| A header of thousands of references keeps a write, a connection and the lock of its row for as long as it takes to ask the store once for each | Bounded by the 64 KiB of a header: 4,700 references took 0.9 s on a local database, and 100 took 40 ms (section 9.2). Each write asks the store once for each reference, whatever the number of times the module runs in it; asking once for all of them, or a limit on the lists of references, waits for the product owner |
| A write that outlives the timeout of its request is answered with a 503 and can still be committed | Read in the middleware of timeout of Hono 4.13.23, not run (section 9.2). A client that retries a creation gets the 409 of its path, and reads the document by it |
| Two writers of one document write over each other | The row of the document is locked for the whole write, and `If-Match` is checked against the revision found under the lock: the second writer gets a 412 (section 9.2). A write without `If-Match` is unconditional by design, and the reference says so |
| A change of the header is written into a file in a form the module refuses | The header is validated as it was sent, then written into the file and read once more by the module; when the two disagree nothing is stored and the error is logged (section 6.2). A unit test writes 77 values of every kind into a file and reads them back |
| A client sends a file as a part of a multipart body without a file name | Its line endings are made CRLF by the platform, as the standard of `multipart/form-data` says, and the stored file is not the one the client holds. The guide says to send a file as a part with a file name, which is what `curl -F file=@name` does |
| A page of the guide shows an answer the service no longer gives | A test sends every request of the guide to the service against a real database, runs every command whose output is shown, and compares the answers (section 12.6). The check reads every fenced block of a page, in a list item or fenced with tildes too, and names one it cannot read, so that no example is passed over in silence |
| An operation of the reference without a summary, a description or an example | A test reads the reference and names what is missing, and every parameter needs an example. An example that is empty or null counts as none. An example that does not match its schema stops the service when it loads (D-02) |
| An attacker guesses a password | Each wrong guess costs a full scrypt hash, about 70 ms at the default cost, and nothing is cached for it. Locking an account after failures comes with the rate limits of R2 |
| A document is created in a collection at the moment it is archived | The header module asks the index for the state of the collection, and refuses a new document in an archived one (section 9.1). The document service asks inside the transaction of the document, under a share lock on the row of the collection: an archive under way is waited for and then seen, and an archive that follows waits for the write (section 9.2). Built in R1.4 and checked both ways against a real PostgreSQL (section 14) |
| A body too large for the service to hold | The limit of the application on a request body is enforced before the body is buffered, and `Bun.serve` keeps a larger one behind it (D-02) |
| A file whose bytes are not of the type its path names | Read with `file-type` and refused with a 422 (section 9.2). The bytes of a text file are not examined: they are served as text with `nosniff` and a sandboxing policy, which makes them harmless |
| A page of the guide shows in its answer what another page created | Each page of the guide is checked against a database of its own (section 12.6). Found in R1.3, when the client of a new page appeared in the list of clients of the quick start |
| A job names a revision the index already holds, or a document that is deleted | A move inside a collection and a restoring queue an `index` job for the revision the document is at, since relative links resolve from the folder the document is in now, and the index must not keep what it held of a document that is gone. The worker (R1.9) indexes that revision as any other, and leaves the jobs of a deleted document alone (section 9.2) |
| A list or a search shows a deleted document, or counts it under a path | Every read asks for a document that is not deleted. The listing (R1.7) filters on `deleted_at is null` unless a caller with the scope `docs:delete` asks, and a folder counts only what the listing would show; the search never returns a deleted document (FR-L6, FR-S4). Checked against PostgreSQL since R1.7, for the listing and for the folders; for the search when it exists |
| A deleted document is restored long after, or is kept for ever | A restoring is refused once `RETENTION_DELETED_DAYS` have passed (section 9.2). Until the purge of R2.10 nothing removes a deleted document, its versions or its file, and `audit_events.document_id` keeps its events while its row is there |
| A former path stops leading to the document that had it | A path belongs to the document that has it: the write that gives a document a path takes the alias from whoever had it, and says so in its event (section 9.2). A link to a path another document took leads to that document from then on, as it would on any file system |

## 14. Verification log

| Claim | How it was checked |
|---|---|
| Mastra `MCPServer` mounts in Hono and serves tools and resources (the choice for `/mcp` until revision 17) | Runtime tests in scratch projects, on Node 26 and on Bun 1.4.5 |
| Mastra's default `legacy` rejects 2025 protocol revisions; the SDK's own default serves them statelessly | Runtime test for Mastra; the SDK's type declarations and a runtime test on 2026-11-29 for the default |
| Hono 4.13.23 stable, Hono 5 at release candidate, Mastra pins Hono 4 | npm registry |
| Mastra package versions, Node requirement, `@mastra/pg` without Drizzle | npm registry and published type definitions |
| Markdown parser correctness and speed, package counts | Runtime tests in a scratch project |
| `yaml` versus `gray-matter` behaviour | Runtime tests |
| Embedding latency and memory | Runtime tests on the development laptop, under load |
| Bun 1.4.5: release date, Node 26.3.0 compatibility claim, Docker image tags | Bun release notes, Docker Hub API and Bun's repository |
| The stack installs and runs under Bun 1.4.5: embedding model, MCP, `pg`, AWS SDK, Drizzle, pino, remark | Runtime tests in a scratch project |
| Bun's type checker and test runner | `bun check` and `bun test` run in the scratch project |
| MinIO archived and image removed | GitHub API and Docker Hub API |
| RustFS images exist | Docker Hub API |
| PostgreSQL, pgvector and AWS SDK versions | Release pages, Docker Hub API, npm registry |
| S3 versioning and conditional-write behaviour (delete markers, `412`, non-current expiration) | AWS documentation |
| RustFS 1.0.7 with the AWS SDK: conditional writes, multipart, presigned URLs, versioning, lifecycle, both checksum modes | Contract test of twenty checks, all passed on 2026-11-29 |
| Embedding latency and memory | Runtime tests on the development laptop under load, and inside the image |
| Titan Text Embeddings V2: input limits, dimensions, per-request throttling | AWS documentation |
| `@ai-sdk/amazon-bedrock` exposes `embedding()` and lists Titan, Nova and Cohere embed models | Published type definitions of 5.0.150 |
| The GLM Coding Plan lists chat models and MCP tools, no embedding model | Z.ai documentation and Mastra's provider catalog |
| Titan Text Embeddings V2 supports in-region inference in `us-east-2` and is not on the Legacy or end-of-life list | AWS regional availability and lifecycle pages |
| Hono's `basic-auth` always answers a failure with a `Basic` challenge and a body that is not problem details; `bearer-auth` takes a `verifyToken` hook | Published type definitions of `hono` 4.13.23. The service parses the header itself, for these two reasons (D-14) |
| Bedrock embedding through Mastra: signed request, `us-east-2` endpoint, `dimensions` in the body | Runtime test with a mocked Bedrock response |
| **Not verified at runtime:** a call to the real Bedrock service | Needs AWS credentials. First task of R2 |
| Embedding latency and memory | Runtime tests on the development laptop under load, and inside the image |
| The image builds, runs as non-root, and the native embedding addon works inside it, with no network | Built and run on 2026-11-29 (D-16) |
| The Compose profiles: services healthy, bucket created and configured, host edits synced into the container | Docker Compose v5.0.2 on 2026-11-29 |
| PostgreSQL 18.7 with pgvector 0.8.7: Mastra `PgVector` index, upsert with `deleteFilter`, filters, full-text search on a GIN index, queue locking | Runtime checks on 2026-11-29 |
| A selective vector filter returns every requested result: 50 of 50 with a filter matching 2 % of 20,000 vectors | Runtime check through Mastra `PgVector.query()` |
| `bun check`, the coverage report and the distroless image variant on the real project | Done in R0 on 2026-11-29: 33 files type-checked in about 0.1 s; 100 % of functions and 99.5 % of lines covered; the distroless image built, embedded with no network and ran the service (D-01, D-16) |
| Testcontainers 12.2.2 under Bun 1.4.5 | The migration and readiness tests of R0 start their own PostgreSQL and RustFS containers |
| S3 behaviour through the repository's own blob store | 19 checks against RustFS 1.0.7 in R0, all passed, among them eight concurrent writers of one key and content refused for a wrong SHA-256 |
| `hono-openapi` 1.6.0 under Bun with Zod 4 | The OpenAPI route and its snapshot test of R0 |
| Bun's `minimumReleaseAge` against an exactly pinned dependency | The first install of the real project was blocked on `@ai-sdk/anthropic@4.0.111`, which the pinned Bedrock package requires exactly (D-01) |
| The CI workflow on GitHub | Green on its first run on 2026-11-29, for commit `77c8abd`: lint, types and 83 tests in 44 s; the Compose file; the image built, computed an embedding with no network and started with production settings, in 93 s |
| **Not verified:** the S3 contract test against a real bucket | Reads `S3_CONTRACT_*` variables; needs a bucket |
| **Not verified:** anything of the portal | Nothing is built. The sign-in page and the CloudFront settings of ui.md are a design, and none of the libraries it proposes (ui.md, section 13.2) has been tried under Bun |
| Service tokens, human accounts, scopes and audit events against PostgreSQL (R1.1) | 11 integration checks on 2026-11-29: a token identifies its client and is stored only as a hash; `last_used_at` is written once per interval; a second live client of the same name gets a 409; a revoked token is refused; every creation and revocation has an audit event attributed to who acted |
| The routes of R1.1 in the running service | Called over HTTP against the Compose stack on 2026-11-29: 401 with a Bearer challenge; 200 for a person in 17 ms, then 0.5 ms; 403 naming the scope; 201 and 204 for creating and revoking a client; the revoked token refused afterwards |
| Drizzle wraps the error of the driver | Found by the integration test: a unique violation arrives inside Drizzle's own error, with the database error as its cause, so the 409 was not recognised until the chain of causes was read |
| A `use` without a path in a sub-application reaches the routes registered after it | Found by the tests of R0 once R1.1 was mounted: every later route answered 500 (D-14) |
| Hono 4.13.23 answers JSON that does not parse with a 400 of its own | Found by the tests of R1.1. The error handler keeps that status and adds the issue |
| `bun run dev` with mounted sources, in place of Compose's watch mode | Tried on 2026-11-29 from a stopped stack: `/healthz` and `/readyz` answer 200; an edit on the host restarts the API; a token and an account made from the host work against it; Ctrl-C leaves no container running and prints no panic |
| A prefix match on an indexed `text` column uses a B-tree index only under collation `C`, or with the `text_pattern_ops` operator class (section 9, folders). And a range written without a collation is compared by the collation of the database: under `en_US.utf8`, the bounds of a folder matched no document | Read in the documentation of PostgreSQL on 2026-11-29, and measured on 2026-11-30 in a database under `en_US.utf8` with 100,000 documents: the bounds of a folder compared by the collation of the database matched 0 of 2,000 documents, and the same bounds with `collate "C"` matched 2,000. The index is under `collate "C"`, the comparison names it, and a test holds the plan of the folders query to an index condition on the path |
| A paged walk repeats or skips a document while documents are being written | A page starts after the last document of the page before, by the sorted field and the id, so that nothing is counted (section 9.2, the fourth table). In the newest-first order a document written meanwhile leaves the walk: it is never shown twice, and every document not written meanwhile is shown once. Checked between the pages and under four writers against PostgreSQL. In the order of the oldest first, a document written after it was shown is listed again at the end, as in a list read anew: written down, and not prevented |
| A cursor names a value that the store cannot compare, or compares otherwise than it compares the column | A cursor is read as anything a client could write, and refused unless it names the order of the request and a value the store can compare (section 9.2). The cursor of an order by title named the title as it is stored, while the store compared the column without its capital letters, and the page came back for ever: found by the integration tests of R1.7, fixed, and every order is walked by a test since. The review of R1.7 found the other half of the risk: a key with a null character, and a time that the validation library reads and the store refuses (an offset beyond 15:59, the year 0000) reached the store, and the answer was a 500. The key is read by a rule of its own now, text a column can hold and a time as the service writes it, and the two filters of time refuse the year 0000. A rule about what the store keeps is kept where it is asked, not only where a library validates |
| A file in a folder is listed as a folder under it | The folders are the next segment of the paths that have another slash after the prefix; a document in the folder itself has only its file name there. Found by the stand-in of the unit tests while R1.7 was built. The first statement that fixed it named the path twice, Drizzle gave the two a different placeholder, and PostgreSQL refused the `GROUP BY`: a 500 on the route, found by the integration tests |
| The planner reads a whole index for the folders of a small database | On the local database of about a hundred documents, the planner scans the whole unique index of live documents in index-only mode rather than seek the range, since a range on the index by bytes needs a visit to the row for `deleted_at`: a legitimate choice at that size, the same answer. On 100,000 documents it seeks the range. A partial index under `collate "C"` on the documents that are not deleted would let the range be read in index-only mode too; R1.14 measures at scale before it is added |
| The offsets of the parser's frontmatter node: one short with a byte order mark, off with a character outside the Basic Multilingual Plane, and not the same about the line ending of the closing fence | Measured in R1.2 with remark-parse 11.0.0 and remark-frontmatter 5.0.0. A test holds the scan of the bytes to the parser on 16 files, with one difference on purpose (D-04) |
| The three examples of prd.md, section 7.7, are accepted as they stand, and refused once one field is made invalid: 15 changes of the PRD, 6 of the architecture document and 4 of the ADR, each with its issue at the line and column of its field | The unit tests of R1.2 read the examples from prd.md |
| The bytes after the text of the header are the same before and after the service writes into it, with LF, with CRLF, with a byte order mark, with a file that ends with the closing fence, and with bytes in the body that are not UTF-8 | The unit tests of R1.2, on the three examples and on smaller files |
| The headers of the five documents of `docs/` are accepted as an import sends them: the service fields left out, and an approval recorded for the two that say `approved` | The unit tests of R1.2. `plan.md` and `tasks.md` were refused until they got their `guide` block, which FR-H6 requires |
| `yaml` 2.9.1: an error's line and column come from its `pos` and a `LineCounter` (the `line` and `col` on the error are not usable); an unresolved alias and an alias bomb are not errors of the document, the conversion to data throws for them; a key that is a block makes that conversion print a warning; a header of nested blocks as keys takes a time that grows with every level (250 `{`: 0.2 s; 500: 3.6 s; 1,000: more than 12 s) | Measured in R1.2. The module does not turn such a header into data |
| Zod 4.6.7: a check is skipped once an earlier issue exists unless it is told to run regardless, and it is then given `undefined` for a field that is missing; an issue of a wrong type does not carry the input; the length of a string counts characters, not units; `z.uuid()` takes any version and there is no check for a language tag | Found by the tests of R1.2 |
| Bun's coverage floor fails the run with exit code 1 and prints nothing | Met in R1.2: the run said 457 pass and 0 fail, and exited with 1, because two files were below the floor |
| Each of the seven operations of the reference has a summary, a description and an example, and the service answers with the shape of each when the request of the example is sent | The contract tests of R1.D1. The check itself is made to fail on an operation without each of them |
| `hono-openapi` 1.6.0 drops the example of a request given to `describeRoute` when a `validator` of the same route describes the same media type; it passes one given in the metadata of the Zod schema, as `examples` | Found in R1.D1 when the request example was missing from the document |
| The quick start of the guide gets the answers it shows: 7 requests answered by the service with a real PostgreSQL, and 2 scripts of the repository run with their output | The integration test of R1.D1. Its first run refused the page in 8 places: a `Content-Type` written with a charset that the service does not send, and Basic credentials whose base64 had been written by hand and was wrong |
| An account entry given to the shell or to a `.env` file without single quotes loses its salt and its hash: zsh, bash and sh expand `$65536`, `$8`, `$1` and the salt and hash as variables, and Docker Compose does the same for a `.env` file. In development the service then takes what is left as a plain-text password, and the real password gets 401; a production start refuses the entry | Found in the review of R1.D1 on 2026-11-29, with the real service and with `docker compose config`. The quick start, the README and `.env.example` give the entry in single quotes, which pass it whole |
| The reference page opened on localhost with an advertisement of the hosting of Scalar, in front of its content | Seen in a browser in the review of R1.D1 on 2026-11-29. The Hono integration of Scalar sets `_integration: 'hono'` and shows its developer tools on localhost by default; `showDeveloperTools: 'never'` removes the advertisement and the tools, and was seen to |
| The check of the guide passed over a block in a list item, a block fenced with tildes, and a whole page with Windows line endings, without a word; the check of the links did not look at a link with a single-quoted title or a link by reference | Found in the review of R1.D1. The check of the guide now reads every fenced block and names one it cannot read; the check of the links reads pages with the Markdown parser of the service, and its anchors agree with `github-slugger` 2.0.0 on every heading of the nine Markdown files |
| The check of the guide's examples finds a changed answer, in its status, a header, a value, a field or its form | The unit tests of R1.D1, each on a page written for it. Writing them found two faults in the check: a global regular expression used with `exec` missed every second `<name>`, and an answer was split at every blank line, so a body could not hold a Markdown document |
| A label with an empty value made the module throw; a document approved once could be set back to `approved` with nobody approving; a header written in flow style, or with its lines indented, made the module throw; a header of 9,300 aliases took 2.0 s and one of 32,700 malformed lines 5.4 s, inside the limit of 64 KiB | Found by the review of R1.2 on 2026-11-29 against `8c14400`, each reproduced, and fixed the same day with a test for each. Checked after the fix: 180,000 mutated headers and 54,000 headers sent as JSON produced no throw and no warning from the library, where the same fuzzer had met the first of these on about one input in a hundred; the two headers are answered in 250 ms or less |
| The official SDK's `createMcpHandler` behind a Hono route on `Bun.serve`, with no adapter: `tools/list` per caller from `authInfo`, `tools/call` with `structuredContent`, an argument error, resources and resource templates, and a reader refused a write tool | Runtime test on 2026-11-29 under Bun 1.4.5, with `@modelcontextprotocol/server` and `client` 2.4.0, Hono 4.13.23 and Zod 4.6.7, in a scratch folder linked to the repository's `node_modules` (section 8) |
| Protocol revisions on that route: a 2025-era `initialize` is answered with the revision asked for, for `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`; a client of `2026-07-28` negotiates it through `server/discover`; `legacy: 'reject'` answers `400` and `-32022` | The same run, with the official client in its default handshake, in `versionNegotiation: { mode: 'auto' }` and pinned to `2026-07-28` |
| Stateless transport on that route: `GET`, `DELETE` and `PUT` give `405`; a notification `202`; an unknown `MCP-Protocol-Version` header `400`; a body over 4 MiB `413`; a body that is not JSON `400`; without credentials `401`, from the middleware | The same run |
| The cost of a server per request: about 18 µs for four tools and two resources, and about 0.1 ms for a `tools/list` exchange without the network | The same run, on the development laptop |
| `@mastra/mcp` 2.11.0 pins `@modelcontextprotocol/server` 2.4.0, the latest version; it builds its `MCPServer` on that package and on `@modelcontextprotocol/node`, imports `@mastra/core` statically and lists it as a required peer; `@mastra/mcp` has had 66 versions in the 30 days to 2026-11-29 and `@modelcontextprotocol/server` none | The packages' code and type definitions, and the npm registry, on 2026-11-29 |
| Mastra's fine-grained authorisation is in `@mastra/core/auth/ee`, beside `isEELicenseValid` and `validateLicense`; `@hono/mcp` 0.3.6 depends on `@modelcontextprotocol/sdk` 1.x and on `hono-rate-limiter` | The same. **The licence terms were not read** |
| **Not verified:** the server inside the image, the helpers for the `Origin` and `Host` headers, and a client other than the official one, such as those of VS Code or Cursor | The route ran on the development laptop. R2.13 runs it in the image and decides where the header checks go |
| The service of collections against PostgreSQL: a collection is created as the API said and read back; the same slug is refused for the same kind and accepted in another; an archived collection keeps its row and its slug; of twelve writers of one slug at once, in three kinds, exactly three create one and nine get a 409; a change that changes nothing writes no row and no event; every write has its audit event, attributed to the account or to the client | The integration test of R1.3 on 2026-11-29, 24 checks, and 3 more after its review: a name and a description with a character outside the Basic Multilingual Plane kept as they were sent; a patch that waits for a row another connection holds, and whose event then names the value that connection wrote; the order of the list by bytes in the database of the tests, which sorts under `en_US.utf8` |
| A header naming a collection that does not exist is refused at the field that names it, in its own `collection` field and in a field of its block, and the same header is accepted once the collection exists; an archived collection rejects a new document at the line of its `collection`, and does not reject a document that exists; a header in an active collection may name an archived collection in its block; the index is asked once about each | The same run: the header module with the index of the real service. **Not verified:** the same through a route, since no route writes a document until R1.4 |
| PostgreSQL refuses a null character in a text column, with the code 22021 | Probed in the same run, by an insert that bypasses the API. It is why the API refuses such a text first (section 9.1) |
| A string sent where `jsonb` expects an object is stored as it is: the column takes any JSON | Found in R1.3 by a test that meant to provoke a fault of the store. The schema of the API is what refuses the shape, before the service; the service, like the service of clients, trusts what the route validated |
| The `labels` of the header carry a default of `{}`, and the same schema inside a patch turned a field that was left out into an empty map | Found in R1.3 by a probe of the schemas, before any route was written. The default now stands on the field of the header, and the schema of the patch has none. Without this, every patch that did not mention `labels` would have wiped them |
| `hono-openapi` 1.6.0 makes a parameter from a property of the validator's schema and keeps the `examples` of that property; an example set on the query object as a whole does not reach the parameter | Found in R1.3 by the check of the reference, which named the query parameter `kind` without an example |
| Every request of `docs/guide/collections.md` gets the answer it shows, and its one command its output: 11 requests answered by the service with a real PostgreSQL, among them a 201 with its `Location`, a 204, a 409, a field cleared with `null`, and the same `updated_at` before and after a change that changes nothing | The integration test of the guide, R1.3. Each page now runs against a database of its own, after the first run showed the client of the new page in the list of clients of the quick start. The review of R1.3 added the request that clears with `null` |
| The check of the guide refuses a wrong answer on the new page | Two changes made on purpose in R1.3, each refused with its line: a `status` in the body of an answer, and a `Location` header. In the review of R1.3 a third: a description kept where the page says the patch with `null` clears it |
| A document reference that resolves to the address of a collection was not asked about as a document | Found in R1.2's module while R1.3 rewrote the function: `related: [..]` from `applications/checkout/prd/x.md` is the address of the collection, and the two questions shared what they had asked. They no longer do; a test in R1.3 holds it |
| A patch of a collection read the row without a lock. With another write landing between its reading and its writing, the event said `from: "Checkout"` where the value right before the write was `"Interim"` | Found in the review of R1.3 and reproduced against `1265a16`, with the row held by another connection. The patch reads under `for update` now, and a test holds the row the same way (section 9.1) |
| The order of the list depended on the collation of the database, where section 9.1 said it was the same under every collation. Under `en_US.utf8`, the collation of the database of the tests, `awseu` comes before `aws-eu-west-1`; under `C` it comes after | The same review, probed in a container. The list is ordered by bytes, with `collate "C"`, and a test creates both slugs in the database of the tests |
| Every character outside the Basic Multilingual Plane, an emoji included, was refused in the name and the description of a collection, as "half of a pair" | The same review: the expression that looked for half of a surrogate pair read the text by its units, so a whole pair matched. Only a half is refused now. A test stores a name and a description with such characters and reads them back |
| Zod 4.6.7 leaves a key called `__proto__` out of every object and record it reads, without a word, and skips it before the schema of the keys runs | The same review, through a label of a collection: on a create the label vanished, and a patch that sent it cleared every label. The header accepted such a key at its top, in a block, in a link and under `labels`. The module refuses it before its schemas read the header (D-05). Under the labels of a collection, which the API reads without the module, the record is intersected with a check on the value as it was sent, so `labels` shows as `allOf` of the record and an empty schema in the reference |
| A schema in two steps, a check on the value as it was sent and then the record, loses its shape in the reference: `labels` came out as an empty schema | Found while fixing the row above, by regenerating the reference. hono-openapi converts a request body by its input (`io: "input"`), and the first step, a `z.custom`, has no JSON Schema. The header module was given the rule instead, and only the labels of the API keep an intersection, whose first operand is the record |
| The first request of the S3 contract test, to a store that has only just started while the databases of four other files start with it, can take more than the 5 s of a test | Seen once in four runs of the whole suite on the development laptop, in the review of R1.3, which made the containers of a run five. The test has 30 s now; the store answered correctly in the other three runs and in every run of its file alone |
| The service of documents against PostgreSQL and the object store: a creation writes the document, its first version, its job and its audit event, and the file under its checksum; the file comes back byte for byte, with a byte order mark, with Windows line endings and with bytes that are not UTF-8; a path is taken once, by one of eight writers at once; a header naming a collection that does not exist is refused at the field; an archived collection refuses a new document; an id that is taken is a 409; a document over the limit is a 413 on what would be stored; only a person makes a document approved; a text file is stored as it came; a PDF and the three Office types are read from their bytes and a file that lies is refused; a document is resolved by its id, its path and a former path; a file missing from the store is a 500 with no detail | The integration test of R1.4 on 2026-11-29: 29 checks against real PostgreSQL and RustFS, the routes called in process. Among them two that hold a write where they want it, at the store: a creation that read a path as free before another writer took it is refused by the unique index, and a header may still name an archived collection in its block |
| The three checks that end R1.4: the content route returns the stored bytes unchanged; a path already taken answers 409; a document created in an archived collection is refused over HTTP, as the header module refuses it | The same run, each over HTTP, and again over a real socket in the container stack (the row below) |
| A document is not created in a collection at the moment it is archived | The same run, both ways. With an archive under way on another connection, a creation is not answered for 400 ms, and is then refused as the module refuses it. With a creation held inside its transaction at the write to the store, an archive is not answered for 400 ms, and both land once it is released |
| Hono 4.13.23 `bodyLimit` refuses or passes a body with a `Content-Length` from the declaration alone, without buffering it, and reads one without to the limit; its default error is a bare 413 text. `Bun.serve` answers a body over `maxRequestBodySize` with 413 and an empty body, from the declaration alone, without calling the application | Measured in a scratch project under Bun 1.4.5 on 2026-11-29, with `app.request` and over a socket |
| Bun 1.4.5 parses multipart only with a carriage return before each line feed: a body with line feeds alone gives a form with no part and no error. A part with a filename arrives as a `File` and one without as a string; a malformed body throws | The same scratch project |
| `file-type` 22.3.0 under Bun 1.4.5: 12 ms to import, under 3 ms for 17 files. It tells `docx`, `pptx` and `xlsx` apart when the ZIP holds `[Content_Types].xml`, and reads a ZIP without it as `zip`; a text file is `undefined` | The same scratch project, with files built for it. `qpdf --check` accepts the PDF the tests build, and `unzip -t` its Office files |
| `hono-openapi` 1.6.0 describes a request with two media types when one comes from the `validator` and the other is written by hand. It describes the six effective headers of D-05 as an `anyOf` of six object schemas inside the `Document` schema | The reference of R1.4 and its snapshot, compared with the snapshot before: no operation and no schema that existed changed |
| A reference of a header to a document by its path made the service throw: the query that asks whether a document has, or had, a path named a column of a table that was not in its sub-query | Found by the integration test of R1.4 on its first run against PostgreSQL. The tests of the routes use a stand-in for the service and could not see it. Fixed, and a check now asks the query for each of its cases |
| Drizzle 0.45.4: `getTableConfig` lists under `primaryKeys` the primary keys declared on a table, a key declared on a column under that column's `primary`, and the `reference()` of a foreign key gives its own columns, the table it names and the columns of it | Found in R1.4 while writing the tests of the tables |
| The examples of prd.md, section 7.7, wrote the document references of `related` and of `decisions` without the leading slash that section 7.3 gives an absolute path, so the module read them as relative to the folder of the document | Found in R1.4 while building the example of the reference. The three lines carry the slash since revision 12 of prd.md, and the test of the module that changes one of them follows |
| The check of the guide counted the newline that ends an answer of text as a line more than the page shows | Found in R1.4 by the page of the documents, the first with an answer that is text. The check reads one such newline as the end of the last line, and a test of the check covers it |
| The routes of R1.4 in the container stack, over a real socket: the third migration applied to the database that the local volumes held, with the two before it; 401 on the four routes without credentials; 403 for a client without `docs:write`; a creation, and reads of the metadata and of the content whose checksum is the one the creation answered, with CRLF and a character outside the Basic Multilingual Plane kept; a resolution by path, with the slash, and by id; the 409; the 422 at a field with its line and column; the 400 for a file type a document may not have; a PDF sent with `curl -F` and read back as a download with the checksum of the file; the 422 for bytes that are not a PDF; a body over the application's limit with its length declared, and one without, each a 413 problem that names the limit; a body of 70 MB, over the limit of `Bun.serve`, which Bun answers with 413 and an empty body; an archived collection that refuses a document and keeps its own readable | `curl` against the Compose stack on 2026-11-29, after `docker compose --profile app up -d --build --wait api` |
| Bun 1.4.5 names the status 422 `Unprocessable Entity` on the wire, where the page of the guide had written the newer name of RFC 9110 | Seen in the same run, in the status line of an answer. The page shows the phrase the service sends |
| What the page of the reference shows for R1.4: the four operations under Documents, each reachable from the list; a request body with a choice between `application/json` and `multipart/form-data`, the second with its three parts and a sample made with `--form`; the content answer with the file of the examples; a query parameter with its example in the sample. The header of a document, a union of six schemas, is shown through the examples: the page does not list the six | Seen in a browser on 2026-11-29 with Scalar 1.85.0. The page renders a description as Markdown, and one that held `"<id>-r<revision>"` lost what stood in angle brackets until it was set in code; the 415 of the creation still said that the body was not JSON. Both were corrected after seeing the page |
| A null character in a header of a file, in a field or in a reference; a null character or half of a surrogate pair in a header sent as JSON; a null character in a reference given to `/v1/resolve`. Each reached PostgreSQL, which refuses a null character, and the answer was a 500 | Found in the review of R1.4 on 2026-11-29 and reproduced against `d8d301d` over a real socket, with the real service and throwaway stores. The header module and the schemas of the route refuse such text now (D-05, section 9.2), and a test of each does what the probes did |
| A file sent as JSON with half of a surrogate pair in its body was stored with another character in its place and answered with a 201 | The same review and run: `TextEncoder` writes `EF BF BD` for half of a pair. The route is a 400 about `body.content` now. A null character in the body of a file is kept as the byte it is, and a test stores one and reads it back |
| `GET /v1/resolve` answered 404 for `/applications/checkout/prd/x.md#goals` and for `<id>#goals`, which the header module resolves without a warning. `Multipart/Form-Data` and `Application/JSON` were answered with a 415 | The same run. Bun 1.4.5 parses a multipart body whatever the case of its media type, and RFC 9110, section 8.3.1, makes the names case-insensitive. Both are fixed, with a test of each |
| Every read of a document asked for its former paths by `document_id`, which had no index: the plan was a sequential scan of `document_aliases` | The same review, measured in the database of a container with 100,000 former paths over 20,000 documents: 2.2 ms a read without the index and 0.16 ms with it, the median of 50 reads on a warm cache; the plan is a bitmap index scan with it. A first measurement put every alias on one document and read 220 to 575 ms: that was the sort of that one document's 50,000 to 150,000 rows, not the scan. The index is the migration `0004` |
| Probed in the same run, and sound: a body over the limit of the application, with its length declared and sent chunked, is a 413 problem, and the connection serves the next request; an empty text file is stored and read back with no byte; a multipart body with no boundary, with a part that is not JSON, and with an empty file for a Markdown path is a 400 or a 422 about the part; a JSON body with a byte order mark is read, and one that is not UTF-8 is a 400 about the body; a key that appears twice in a JSON body takes its last value; a Markdown parser replaces a null character of the body with U+FFFD, so a summary derived from it never holds one | `curl` against a scratch service: the real application on a socket, with throwaway stores |
| The verification log was cut by a blank line after the rows of R1.3: the 14 rows of R1.4 stood outside its table | Seen in the review of R1.4, by counting the blank lines between the headings of sections 14 and 15 at `82863c4` and at `d8d301d`. The line is gone |
| The fixes of the review of R1.4 in the container stack, over a real socket: the fifth migration applied to the database that the local volumes held, with the four before it, and the index is there; `GET /v1/resolve?reference=…%00.md` is a 400 about `query.reference`; a header of a file with a null character is a 422 at `title`, on its line, and one with a null character in a reference a 422 at `related.0`; a header sent as JSON with half of a surrogate pair is a 422 at `title`; a file sent as JSON with half of a pair in its body is a 400 about `body.content`; a text file with a null character and an emoji in it, sent as multipart, is stored and read back byte for byte; a reference with a fragment resolves by its path and by its id, and one that is only a fragment is a 404; a document sent as `Application/JSON` and one sent as `Multipart/Form-Data` are created, and `Text/Plain` is still a 415; the read of a document's former paths is a bitmap index scan; the API logged no error | `curl` against the Compose stack on 2026-11-29, after `docker compose --profile app up -d --build --wait api`, with the sources of the fixed tree mounted. The volumes keep a collection named `r14-review` with three documents of the check, and the index |
| A write on a document reads its row under a lock, and a second write with the same `If-Match` waits and then gets its 412 | The integration tests of R1.5 on 2026-11-29: a write held inside its transaction at the object store, while a second write with the same `If-Match` was still waiting after 300 ms; released, the first answered 200 and the second 412, and the document had two versions. Of two writes sent at once with one `If-Match`, one answered 200 and the other 412 |
| A service client that sends `status: approved` gets 403 and an audit event on every kind of write | The same tests: on a creation from a file and from a header sent as JSON, on a replacement, on a change of the header and on a revert, with nothing written and five events `document.approval_refused` naming the client, the path and the kind of write; a document that is approved stayed approved under a write of a service client |
| Identical content creates no version | The same tests: the stored file sent back, the source of a pipeline without the lines the service stamps, the same file with a comment on one of those lines, a header sent as JSON with the same file, a change of the header that changes nothing, and a revert to the current version, each answered 200 at the same revision with no row, version, job or event; a line the service owns with another value was a 422 |
| A change of the header rewrites only the lines of the changed fields | The same tests, on a file with Windows line endings and a byte order mark: the bytes after the header were the same before and after; a title was replaced on its line, a block where it stood, a field added before the closing fence and another taken out; the defaults of a block were not written |
| A change of the type, a field set to `null`, a block merged field by field, an unknown field, a service field with another value, a collection that is not that of the path | The same tests: each accepted or refused as the second table of section 9.2 says, with the issue at its field and without a position |
| A change of the header does not break a YAML anchor, and a header written as one flow collection takes one value in place | The same tests: the change of the field that defines the anchor was a 422 at `header`, and a change of another field was accepted; a title changed in place in a header in braces, and a field could not be added to it |
| Every kind of JSON value written into a file by a change of the header reads back as it was sent | The unit tests of the module: 77 values, of every kind and in the forms YAML could read otherwise (`yes`, `null`, `2026-11-29`, `1.10`, `#x`, a text with newlines, an emoji, numbers at the limits), each written under `x_`, read back and compared as JSON, and accepted by the module from the file exactly when from JSON |
| The versions of a document are listed a page at a time without a repeat or a skip, and read with the file of each revision | The same integration tests: five versions in pages of two gave 5 and 4, then 3 and 2, then 1, with `next_cursor` null after the last; the content of each of three versions was the bytes the store held under its checksum. The files of the four revisions of the document of the examples are what the module writes for them (unit tests) |
| A revert writes an older version again with the fields the service owns set anew, for each kind of document | The same tests: the fourth version had the header lines and the text of the first, with the revision and the time of that write; a person who reverts to a version that says approved approves again; a document whose file holds no header got back its first file and its first header |
| A part of a multipart body sent as text does not keep its line endings | Seen under Bun 1.4.5 on 2026-11-29: a string part came back from `formData()` with CRLF where LF was sent, as the standard of the parser of the platform says; a part with a file name came back as it was sent |
| Each finding of the review of R1.5 was reproduced against `69d13c0` before it was fixed, and has a test that fails at that commit | On a scratch service: the real application and services on `app.request`, with PostgreSQL and the object store in throwaway containers. The new and the extended tests were then run in a worktree at `69d13c0`, with the changed test files copied in: the six integration tests, the unit test of the file reader and the four extended tests fail there (the file of the schemas does not even load, since it names the bound that did not exist), and the 29 other integration tests pass |
| A replacement of a file whose header is one collection in braces was answered as changing nothing when it changed the title, or a tag on the line of the fields the service owns: 200 at the same revision, no version and no event, and the stored file as before. The service compared two files without the lines of those fields, which in such a header are the lines of other fields too | Reproduced with the same file sent back with another title, and with another tag on the stamped line of a header on two lines. Fixed: such a header gives no file without those lines, and two are the same only when their bytes are. The integration test sends the file back (no version), then with another title and with another tag (a third version each time); it failed at `69d13c0` at the revision |
| A revert of a version whose header is in braces was refused as `is empty`, the answer to a header that cannot be read, because leaving out the lines of the service fields took other fields with them, or cut the collection short | Reproduced on headers in braces on one line and on two. Fixed: such a revert is a 422 at `header`, without a position, that says to send the file of that version with `PUT` instead; a revert to the current version changes nothing, whatever the header. The integration test failed at `69d13c0` on `line: 1` of the old refusal |
| A change of the header that set a field to `null` wrote the default of the field into the file: `status: draft`, `language: en`, the default classification of the collection, and the summary of the first paragraph, which then stopped following the body; `authors`, taken out by an account not among them, was written with that account added | Reproduced one field at a time, reading the file after each patch. Fixed: the field leaves the file and takes its default, as a header left without it reads. The integration test takes the four out, finds no line of theirs in the file, and shows the summary following a changed first paragraph again; it failed at `69d13c0` on the first field |
| A revision of 2^31 or more was a 500, in the path of a version, in a revert and in a cursor: Zod 4.6.7 stops at 2^53 − 1, the column of a version is an integer of 32 bits, and the reference showed the larger bound | Reproduced with 2^31, 3,000,000,000 and 2^53 − 1, each a 500 with an error logged. A fuzz of 730 requests to the six routes of R1.5 with random bodies, path parameters and cursors, and eleven raw hostile bodies, found no throw and 22 answers of 500, all of this one. Fixed: the two schemas and the cursor stop at 2,147,483,647, and the reference shows it. Two unit tests of the schemas, two of the routes and an integration test of the cursor failed at `69d13c0` |
| A replacement whose Markdown could not be read was answered as a header sent empty, `is empty. A header needs at least title, type, collection and owners`, where the creation of the same file names the fault and its line | Reproduced with a list never closed, a file with no header and a key written twice. Fixed: the file is handed to the module as it is. The integration test sends the three as a replacement and as a creation and requires the same issues, with a line; it failed at `69d13c0` |
| A write that changes nothing answered `warnings: []` when the sent file carried none of the lines the service stamps, where the same header reports a reference to a missing document at its creation and when the stored file is sent back | Reproduced with the source of a pipeline. Fixed: the module runs on every file, and the answer carries the warnings of the header. The integration test requires the warning on the source, on the stored file and on a revert to the current version; it failed at `69d13c0` |
| Probed in the same review, and sound: `If-Match` quoted, bare, `*`, in a list and with spaces around lands, and a weak validator, an upper-case id, another revision, spaces inside the quotes and an unknown value are a 412; a change of the header keeps the comments and blank lines around a field and replaces those inside it; a block set to `null` that is required is a 422; a value set by hand to what a default would be is written; a header with an explicit key is replaced, changed in place and sent back unchanged | Requests on the scratch service, each spelling of `If-Match` on a fresh document |
| The fixes of the review of R1.5 in the container stack, over a real socket: no migration, with the five before it; a block header replaced by one in braces on one line made the second version, the same file again made none, and the file with another title made a third, whose file holds the new title; a revert to the version in braces was a 422 at `header` that names version 2 and `PUT`, and a revert to the current version was 200 at the third; a patch that took `summary`, `status` and `language` out made a version each, with no line of theirs left in the file, and the summary followed a changed first paragraph again; a patch that took `classification` out, which the file wrote as the default of the collection of the local volumes, made no version and the line stayed, as section 9.2 says; a revision of 2^31 in the path of a version, of 3,000,000,000 in a revert and in a cursor was a 400 at `param.n`, `body.revision` and `query.cursor`; a replacement with a list never closed was a 422 at `type`, on its line; the source of a pipeline with a missing reference was answered with the same one warning at its creation and when sent again at its first revision | `AUTH_BASIC_USERS='alice:alice-password' docker compose --profile app up -d --build --wait api`, then two Python scripts over port 3000: 26 requests in one and 12 in the other, none answered with a 500, and the API logged no error at level 50 across the runs. Two earlier runs of the scripts had faults of the scripts, not of the service: one created documents it did not mean to, and one expected a version where section 9.2 says there is none. Then `bun run compose:down`, with no container left and no image added. The nine documents of the check stay in the local volumes under `applications/checkout/prd/`, named `r15-review-*` |
| The three checks that end R1.6, over HTTP against a real PostgreSQL and a real object store (`test/integration/document-lifecycle.test.ts`) | The old path resolves to the same id: a rename and a move to another folder answer 200 at the same revision with the old path among the `aliases`, and `GET /v1/resolve` finds the document by it with `resolved_by: alias`, and by the new path with `path`; the same after a move to another collection. A deleted document leaves the lists at once: it is 404 by its id, by its path and by a former path on every read, and a change of it names it not found. No list exists until R1.7, which is to filter on `deleted_at`. A deleted document is restored within retention: 204 on the deletion, 200 with the document where it was after a restoring, and a 409 once `deleted_at` is set 31 days back by hand. A document moved into an archived collection is refused, as one created there is: a 422 about `body.path` that says the collection is archived, and nothing written |
| A move holds a share lock on the collection it goes to, and waits for an archive under way | A second connection changed the row of the collection and held it uncommitted: the move was not answered in 400 ms, and after the commit it got the 422. A move held inside its transaction at the object store: an archive of that collection was not answered in 400 ms, then landed after the move, and the document is in the archived collection |
| A former path belongs to the document that has it | A document created at a former path of another took it: the first no longer lists it, `GET /v1/resolve` finds the new one by `path`, and the event of its creation says `took_former_path_of`. A document moved onto a former path of another did the same, and kept its own path as its former path. A document moved back to a path it had lists the path it left, and not the one it took |
| A move to another collection makes a version, and a revert after it keeps the document where it is | 200 at revision 2; the `collection` of the header and of the row is the new collection; the file has the new collection where it wrote its line, and its text is unchanged after the header; the event is `document.moved` with `from_path`, `path` and `fields: [classification, collection]`. A file that leaves the collection out gets no line, and its version differs from the first in the two service fields that every write stamps. A revert to the first version, after a change made in the new collection, writes the file with the collection the document is in now, at the path it has; a revert right after the move changes nothing. For a header written as one collection in braces the collection changes where it stands, on the line of the fields the service owns, and the text is untouched |
| A change of the header by an account that is not among the authors was a 500, and so was one made after the default classification of the collection changed | Found while building R1.6, on `6268b5a`: a Markdown file that leaves `authors` or `classification` out had the field derived by the module from the file (the writer added, the new default) in one run and kept from the stored effective header in the other, and the check that the two runs agree threw. The change is merged into the header as the file writes it now. Two integration tests get 500 at `6268b5a`, in a worktree with the committed source, and 200 after it: the author is added, with `fields: [authors, tags]`, and the classification is the new default with no line written. No test of R1.5 and neither of its reviews sent a change of the header by another account, or after a change of the collection |
| R1.6 in the container stack, over a real socket | `AUTH_BASIC_USERS='alice:alice-password' docker compose --profile app up -d --build --wait api`, then a script of 45 checks over port 3000, then `bun run compose:down`: no migration, with the five before it. 401 without credentials; a rename at the same revision whose former path resolves as an alias; a move to another collection at revision 2 whose file names the new collection; a move back onto a path the document had, and on again; a path another document has (409), a path of another kind of file (400), the collection set on its own (422) and a stale `If-Match` on a move (412); a new document taking the former path, which the first no longer lists; a client with `docs:write` and not `docs:delete` refused on the deletion and on the restoring, and allowed on the move; a stale `If-Match` on a deletion (412); the 204 with no body, then 404 by id, content, versions and path, then 204 again; a restoring where the path was free (200 with `Location` and the `ETag`), one of a document that is not deleted (200), one whose path was taken (409 naming the other document), another path refused in another collection (400) and allowed in the same one (200). The API logged no error and no warning. The page of the reference was seen in a browser: the group Documents lists the change with "or move it", the deletion and the restoring, and the panel of the deletion shows its description, the `If-Match` header and its answers. The local volumes keep the collections `r16-live` and `r16-live-target` with four documents, and the revoked client `r16-live-writer` |
| The gate of R1.6 | In the tree and in a clean copy: `bun install --frozen-lockfile`, lint with no warning, types clean in 103 files, `bun test --coverage` 866 pass and exit 0, 99.69 % of functions and 99.57 % of lines; `drizzle-kit check` fine. No dependency and no migration; `bun.lock` is unchanged. 45 tests are new: 27 in the integration file, and the rest in the unit tests of the routes, of the domain and of the file reader of the header module. Not covered, as before: guards for states the module and the stores make impossible, six of them new (a path the route already checked, a stored file that cannot be read or that is not a header of fields, a collection that is not there after its check, a path that names no file type, and a restoring that returns no row) |
| The review of R1.6, against `de096c4`, on 2026-11-30 | Each finding was reproduced on a scratch service first, the real application on a real socket with throwaway stores, and then fixed. (1) The effective header of an answer went on listing a former path the document no longer had. After another document took the path, by a creation, a move or a restoring, `GET /v1/documents/{id}` answered `aliases: []` beside `header.aliases` that still named the path, and so did `GET /v1/resolve`; a restoring at a path the document had answered with that path as its path and as a former one. The document that lost the path writes nothing, and the answer showed the copy in `documents.header` that its own writes refresh. (2) A restoring that lost the race for a path to another write was a 500: the unique index refused the path and nothing caught the refusal, where a creation and a move in the same race answer 409. Of 320 writes of eight workers moving, deleting and restoring at random on six paths, 5 were 500s, all of this kind. Smaller: the 400 of a restoring that names a path of another kind of file said that a move keeps the file as it is; and tasks.md and plan.md said the slice was not committed, while it is pushed as `de096c4` with the CI workflow green on it. Written down and left as they are (section 9.2): a restoring whose body is of no bytes in a chunked transfer is a 400, `Malformed JSON in request body`, where the same bytes with a length of zero are no body; a restoring of a document that is not deleted does not read the `path` sent for it; and a move to another collection adds the writer to the authors of a header that names none |
| The fixes of the review of R1.6 | Every answer is built in one place, `toView`, which reads the former paths from `document_aliases` for `aliases` and for the header alike; a restoring writes into the document's own `header` the former paths it still has. The copy in the `header` of a document that lost a former path is refreshed by its next write, and nothing reads it (5.1). A restoring that loses the race for a path answers the 409 of a taken path, naming the path and the collection. The message of a restoring names the restoring. Tests: 2 are new and 4 extended, in `test/integration/document-lifecycle.test.ts`, in `test/integration/documents.test.ts` (the test of a resolution by a former path had the old answer written into what it expected, a header with no former path beside `aliases` with one) and in `test/unit/documents.test.ts`. The three files were run in a worktree at `de096c4` with the committed source: the six fail there, for their own reasons (409 expected and 500 answered; the header naming a path the document does not have, or not naming one it has; the message saying a move), and the 93 other tests of the three files pass |
| Probed in the same review, and sound | Over a real socket: a restoring with no body answers 200 when it comes with no headers at all, with a length of zero, with a length of zero and a JSON media type, with a length of zero and a media type the route does not read, through `fetch` without a body, and through `fetch` without a body and with a JSON media type. 31 bodies that make no sense sent to the change with a path, and 9 to a restoring: every answer is 400, 422, or a 200 the rules ask for (a person approving, a field under `x_`), no 500, and nothing logged. A path cannot carry a line break, a tab, a space or a character outside ASCII. A header in braces and an anchor defined by a field of the header are refused with a 422 on a move, inside the collection and to another. After the fixes, four runs of random moves, deletions, restorings, changes and creations on six paths, 8 workers of 40 steps and then three times 12 workers of 120 steps, 4,640 requests: no 500, no error logged, no alias that is the live path of a document, and no live document whose `aliases` and `header.aliases` disagree. A document of another type moves, crosses, is deleted and is restored as a Markdown one does |
| The gate after the fixes of the review of R1.6 | In the tree and in a clean copy: `bun install --frozen-lockfile` (in the copy), lint with no warning, types clean in 103 files, `bun test --coverage` 868 pass and exit 0, 99.69 % of functions and 99.57 % of lines; `drizzle-kit check` fine. No dependency and no migration; `bun.lock` is unchanged |
| The fixes of the review of R1.6 in the container stack, over a real socket | `AUTH_BASIC_USERS='alice:alice-password' docker compose --profile app up -d --build --wait api`, then a script of 20 checks over port 3000, then `bun run compose:down`: no migration, with the five before it; `blueprint:local` rebuilt and no image added. 401 on the three routes without credentials. After a rename, `aliases` and `header.aliases` both name the former path; after another document takes it, the document that lost it names it in neither, and a resolution by that path and by the one it keeps answers a header that agrees with `aliases`. A restoring at a path the document had answers that path as its path and no former path, in the header too. A restoring at a `.txt` path is a 400 that says a restoring keeps the file. A restoring with no body is 200 with a JSON media type and a length of zero, and with no media type. A restoring that meets, at the unique index, a row another session of the database holds uncommitted for six seconds is not answered meanwhile, then gets the 409 that names the path and the way out; the document stays deleted and comes back at another path. A move in the same race gets the 409. The API logged no line at level 40 or above. The local volumes keep nineteen documents of the check under `applications/checkout/prd/`, named `r16-review-*`, two of them the rows the check held and committed |
| A probe of PostgreSQL for the listing, before any code was written (R1.7, 2026-11-30) | In a throwaway container of PostgreSQL 18.7 under `en_US.utf8`, with 100,000 documents in 50 collections (a heap of 130 MB), statements read with `EXPLAIN ANALYZE`: the bounds of a folder compared by the collation of the database matched 0 of 2,000 documents, and the same bounds with `collate "C"` matched 2,000. With an index on `(path collate "C", id)`, the folders query is an index scan with the range as its index condition in 1.1 ms, where without the index the same query read every row in 18 to 29 ms; a page of a folder in the order of the path is an index scan with no sort in 0.02 ms, against 18 ms; a cursor written as a comparison of two rows is an index condition, ascending and descending, on `(path, id)` and on `(updated_at, id)`; the newest first is read from `(updated_at, id)` and, in one collection, from `(collection_id, updated_at, id)`; an order by `lower(title) collate "C"` is read from an index on that expression, and a milestone that may be missing is ordered with the missing ones last from an index on `(milestone is null, lower(milestone) collate "C", id)`. Without an index, on the same 100,000 documents: the newest first in 12 ms, by title in 17 ms, a tag with an owner and a label in 11 ms, a text match on the title and the summary in 44 ms, the count of all in 20 ms and of one collection in 1 ms. The indexes took 7.8 MB for the path, 4.0 MB for the newest first, 5.8 MB with the collection, 336 kB for the tags, 496 kB for the owners and 496 kB for the labels; a trigram index would take 4 MB on the title and 12 MB on the summary, and was not added. An index with the `text_pattern_ops` operator class was created as well, and the planner did not choose it for the comparison that names the collation. Read and tried on Hono 4.13.23, hono-openapi 1.6.0, `@hono/standard-validator` 0.4.1 and Bun 1.4.5: a query parameter sent more than once is handed to a schema as an array, and once as a string; a route registered before another wins between a path and a parameter, so `/v1/documents/folders` comes before `/v1/documents/:id` or is read as an id; a schema that changes what it reads, with a transform or a pipe, loses the example the reference shows for it; Zod lets an object that carries checks grow only through `safeExtend`, which leaves the checks behind; and `Bun.randomUUIDv7()` grows with creation inside one millisecond (5,000 in one millisecond, none out of order), so documents created in one millisecond are ordered by creation |
| The three checks that end R1.7, over HTTP against a real PostgreSQL and a real object store (`test/integration/listing.test.ts`) | A paged walk neither repeats nor skips a document while documents are being updated: in the newest-first order, with writes, creations and deletions between the pages, and under four writers with pages of one for three passes, the writers held at a gate until the first page of each pass was read, so that every document not written meanwhile is shown once, nothing twice and nothing created meanwhile. And in every order by title, milestone, path and stage, both directions, with pages of 1, 2, 3 and 25: the pages concatenated are the order the rule gives, worked out in the test once more from the seed. The folders under a prefix come back one level at a time, each with the number of live documents under it, subfolders included, and a deleted document is not counted: under a collection, under a folder, under a folder with no subfolder, with the filters of the listing, with the documents that are deleted for a caller who may delete, and a file in the folder that is no folder. With sequential scans disabled, the plan of the folders query shows an index condition on the path: read on the statement the store builds with sequential scans, bitmap scans and sorts all disabled, it is an index condition on `path` through `documents_path_idx`; the same for a page of a folder in the order of the path with no sort, for the newest first everywhere and in one collection, and for the cursor as a condition of the index in both directions. Also checked there: every filter, alone and combined; a filter sent more than once; the labels, every one of them; the text match, with `%` and `_` as characters, and in the summary; the range of update times; the count on every page; the former paths read from the table, and a former path that another document took no longer listed, though nothing wrote to the document that had it; who may ask for the documents that are deleted; what is refused; and that a prefix by bytes gives what `LIKE` gives, where the collation of the database finds less |
| Three faults of R1.7 that its own tests found before the slice was done | (1) The cursor of an order by title, or by milestone, named the value as it is stored, and the statement compared it with the column without its capital letters: a page ended with `ADR 12` and the page after started with it again, for ever. Found by the first walk of the integration tests. The statement reads the key of a cursor as it reads the column; the tests of the rule in memory had passed, since they read both sides without their capital letters. (2) A document that is in a folder itself was listed as a folder under it, `adr/12.md` beside `adr/2026`. Found by the stand-in of the unit tests, which applies the rule in memory; the statement keeps only the paths with another slash after the prefix. (3) The first statement for (2) named the path twice, Drizzle gave the two a different placeholder, PostgreSQL refused the `GROUP BY`, and the route answered 500. Found by the integration tests; the name of a folder is worked out once, in a reading of its own. Each is held by a test |
| The sixth migration on a database that holds documents (R1.7) | In a test, with a folder holding the first five migrations: two documents written as the service wrote them before the listing, one with a milestone in its header and one without; the sixth gives the first `v2.1` and the second nothing, and the nine indexes are there. In the container stack, on the local volumes that held 36 documents and not one with a milestone: two written straight into the store before the migration took `v1.0` and nothing, and not one of the 36 rows has a milestone that disagrees with its header |
| R1.7 in the container stack, over a real socket | `AUTH_BASIC_USERS='alice:alice-password' docker compose --profile app up -d --build --wait api`, then `bun run compose:down`: the sixth migration applied to the database of the local volumes; 183 checks by a script over port 3000, with a client for each scope, and no fault and no answer of 500; p95 between 2.1 and 4.0 ms for the listing, the folders, a text match and the count, on 111 documents; the API logged no line at level 40 or above. The plans on that database: a page of a folder by path and the newest first are read from their indexes with no sort, and for the folders the planner scanned the whole unique index of live documents in index-only mode, which is its choice at that size (section 13.2). The page of the reference was seen in the browser: `List documents` with its nineteen parameters, each with an example, and a sample request in which the filters that may repeat are repeated; then `List the folders of a collection`. No container was left; `blueprint:local` rebuilt and no image added. The local volumes keep the documents of the check under `applications/r17-live-*`, soft-deleted, and the two written before the migration under `applications/checkout/prd/`, named `r17-old-*` |
| The gate after R1.7 | In the tree and in a clean copy of the final tree: `bun install --frozen-lockfile` (in the copy), lint with no warning, types clean (109 files), `bun test --coverage` 972 pass and exit 0 (104 new: 49 on the rules of the listing, 23 on its routes with the stand-in, 30 against the stores, one on the sixth migration and one on the table), 99.74 % of functions and 99.61 % of lines; `drizzle-kit check` fine. No dependency; `bun.lock` unchanged |
| The review of R1.7 on 2026-11-30, against `75bb072` | Each finding was reproduced first on a scratch service, the real application on `Bun.serve` with stores from Testcontainers, reached over a socket. (1) **A cursor whose key holds a null character was a 500**, on the six fields of text (`path`, `title`, `milestone`, `type`, `status`, `stage`) and in both directions: the key was read by the rule of the two filters of time, which asks nothing of text, and went to the store, which refuses the character (22021). (2) **A cursor whose key is a time the store does not keep was a 500**: an offset beyond 15:59 (`+16:00`, `+18:00`, `±23:59`), which Zod reads as a time, and the year `0000` (22009 and 22008). (3) **The year `0000` in `updated_after` or `updated_before` was a 500 on both routes**: Zod and JavaScript read it as a year, the driver writes it as `0000-01-01T00:00:00.000Z`, and the store refuses it; every other year from 0001 to 9999 is read. Smaller: a milestone that is blank was accepted as a filter and matched nothing, where an empty one was refused; and the guide promised of a walk what the rule above limits. Then 5,000 fuzzed requests, 3,000 of random queries on both routes and 2,000 of cursors written at random from atoms that included the null character, halves of a surrogate pair, years `0000` and offsets beyond the range, objects for keys and ids that are not ids: 87 answers of 500, every one a crafted cursor of the kinds (1) and (2), and nothing else and nothing logged. A walk by title, with pages of one, over titles whose case changes in more ways than one (`İstanbul`, `STRASSE` and `straße`, `ΣΙΓΜΑ` and `ς`, the three spellings of the digraph `ǅ`, `Ǆ` and `ǆ`, and a title that differs only by its capital letters) showed every document once, in the order the store gives. The statements the store builds, with `EXPLAIN (ANALYZE, BUFFERS)` on 100,000 documents of which 90,000 were in one collection over 300 folders, each third in a subfolder, and every fiftieth deleted: the newest first everywhere in 0.14 ms and in one collection in 0.06 ms, both from their indexes; by path in 0.25 ms, and a page of a folder by path in 0.03 ms, from the index of the path; the other six orders in one collection in 14 to 20 ms, a sequential scan and a sort, which R1.14 is to measure; a filter by a tag, an owner, a label, a status, a stage, a milestone or a range of time with the newest first between 0.04 and 1.6 ms, the filter applied while the index of the time is walked; a text match in 55 ms and `count` in 14 ms, both sequential scans; the folders of the collection that holds most of the table in 39 ms by a sequential scan, of one folder in 0.4 ms by the index of the path, and of a kind in 41 ms. The single-column index on the collection, beside the composite one that starts with the same column, was suspected of being redundant: with it dropped no plan changed, and on collections of 1,000 and of 100 documents among 101,000 the planner chose it for the folders and for the count, and for the newest first of the small one, so it is kept. Last, a row whose time has more precision than a millisecond, written by hand: the walk in the newest-first order skipped the row that shared its millisecond, and in the order of the oldest first it repeated a row for ever. Nothing writes such a time, since the times of the tables of a document are all set from JavaScript, and only the clients, the collections and the audit events read the clock of the database; a test holds that no column of a document takes a default time from it |
| What the review of R1.7 changed | `unstorable` in `src/domain/text.ts`, the rule of `storable` as a function, is asked of the key of a cursor. A time in a cursor is read by a rule of its own: the form `toISOString()` writes, to the millisecond and in UTC, and not the year `0000`, which is what the key of every cursor the service gives has. `dayOrTime` refuses the year `0000`, on the two filters of both routes and wherever else it is read. A milestone that is blank is refused as empty. 8 tests are new and 3 extended: of the new, 5 are on the rules of the domain (the key with a null character on every field of text, a time in a cursor, the year `0000` as a day, a milestone that is blank and the year `0000` on the query of the listing), 2 on the routes with the stand-in and 1 on the tables; the extended ones are the day or the time among the unit tests, and the cursor and the range of times among the integration tests, which answer 400 there where they answered 500. The three files of the listing, run in a worktree at `75bb072` with the committed source: the 8 new or extended unit tests fail, and the 2 integration tests fail with the 500; the 99 others pass. The reference did not change, and neither did its snapshot: a check adds no schema |
| The gate after the review of R1.7 | In the tree and in a clean copy of the final tree: `bun install --frozen-lockfile` (in the copy), lint 0, types clean (109 files), `bun test --coverage` 980 pass and exit 0 (8 new), 99.74 % of functions and 99.61 % of lines, with `src/domain/listing.ts` and `src/domain/text.ts` at 100 %; `drizzle-kit check` fine. No dependency; `bun.lock` unchanged; no migration |
| The fixes of the review of R1.7 in the container stack, over a real socket | `AUTH_BASIC_USERS='alice:alice-password' docker compose --profile app up -d --build --wait api`, then `bun run compose:down`. The migrations were up to date, since the slice's own check had applied the sixth; of the 115 rows of `documents` not one has a milestone that disagrees with its header. 57 checks by a Python script over port 3000 (`/tmp/r17-live.py`), none failed: 401 without credentials; four documents written into a collection `applications/r17-review`; a cursor with a null character in its key, on the six fields of text, is a 400 about the cursor in the words of a cursor the service did not give; a cursor whose key is a time with an offset beyond 15:59, or in the year 0000, or not as the service writes one, is a 400 on both fields of time, and a cursor made of a time as the service writes it is read; `updated_after` and `updated_before` in the year 0000 are a 400 on both routes that names the parameter, and the first and the last year are read; a milestone that is blank is a 400, alone and among several; a walk by title with pages of one shows the four documents once; the folders of a path alone count 4, then 3 after a deletion; a person lists the deleted document with `only_deleted=true`; a client that may only read gets the 403 for `include_deleted=true`, the 400 for a crafted cursor and for the year 0000, and reads the listing as before. The script then stopped at its own last two lines, which were run by hand: the client revoked and the documents deleted. The API logged no line at level 40 or above. No container was left; `blueprint:local` rebuilt at 869 MB and no image added. The local volumes keep the collection `applications/r17-review` with the four documents of the check, soft-deleted, and the revoked client `r17-review-reader` |

## 15. Sources

- Mastra documentation: <https://mastra.ai/docs> (RAG, PG vector store); its MCP server reference: <https://mastra.ai/reference/tools/mcp-server>
- MCP TypeScript SDK: the type declarations of `@modelcontextprotocol/server` 2.4.0 (`createMcpHandler`, `WebStandardStreamableHTTPServerTransport`), and its page on the registry: <https://www.npmjs.com/package/@modelcontextprotocol/server>
- Hono documentation: <https://hono.dev/docs>; OpenAPI with Hono: <https://honohub.dev/docs/openapi/zod>
- Bun: release notes at <https://bun.sh/blog>; documentation at <https://bun.com/docs> (installation and Docker images, TypeScript, package manager, test coverage)
- Docker Compose file watching: <https://docs.docker.com/compose/how-tos/file-watch/>
- pgvector: <https://github.com/pgvector/pgvector> (filtering and iterative scans)
- PostgreSQL 18 release notes: <https://www.postgresql.org/docs/release/18.0/>; text search: <https://www.postgresql.org/docs/current/textsearch-controls.html>; operator classes: <https://www.postgresql.org/docs/current/indexes-opclass.html>
- Supabase hybrid search guide: <https://supabase.com/docs/guides/ai/hybrid-search>
- MinIO repository: <https://github.com/minio/minio>; RustFS: <https://github.com/rustfs/rustfs>
- Amazon Titan Text Embeddings on Bedrock: <https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-titan-embed-text.html>; regional availability: <https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html>; model lifecycle: <https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.html>
- GLM Coding Plan: <https://docs.z.ai/devpack/overview>; Mastra's embedding providers: <https://mastra.ai/models/embeddings>
- AWS SDK for JavaScript S3 checksums: <https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/s3-checksums.html>; conditional writes: <https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html>; versioning: <https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html>
- remark: <https://github.com/remarkjs/remark>; `yaml`: <https://github.com/eemeli/yaml>
