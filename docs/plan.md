---
schema_version: 1
title: "Blueprint — Implementation plan"
type: guide
status: draft
collection: applications/blueprint
owners: [blueprint]
authors: [david]
created: 2026-11-29
updated: 2026-12-01
revision: 29
tags: [plan, releases, roadmap, blueprint]
classification: internal
summary: >-
  How Blueprint is built: the four releases of prd.md cut into ordered work,
  what each release proves before the next one starts, the two tracks of the
  API and the portal, the documentation that ships with them, the work the
  releases do not schedule, and the decisions still open. The task list with
  its status is in tasks.md.
guide:
  applies_to: [applications/blueprint]
---

# Blueprint — Implementation plan

Requirements are in [prd.md](prd.md), the design in [architecture.md](architecture.md), the portal's design in [ui.md](ui.md). The tasks, with their status, are in [tasks.md](tasks.md).

> This plan was proposed on 2026-11-29. The product owner accepted the order of R0, which is built. The rest is a proposal until he has read it. Requirement IDs (FR-…) are those of prd.md section 8.

## 1. Where things stand

| Release | State on 2026-11-29 |
|---|---|
| R0, the skeleton | Built, committed and pushed on 2026-11-29 (`77c8abd`). The CI workflow was green on its first run on GitHub |
| R1, Store | Started on 2026-11-29. R1.1, principals, is built and pushed (`a09fad9`), and the CI workflow was green on it. R1.2, the header module, and R1.D1, the home of the documentation, are pushed as `8c14400`, and the CI workflow was green on it. R1.2 and R1.D1 were reviewed on 2026-11-29: the defects of R1.2 are fixed and pushed as `036657f`, and those of R1.D1 as `b572440`, each with a test for each and the CI workflow green. R1.3, collections, is pushed as `1265a16`, and the CI workflow was green on it. It was reviewed on 2026-11-29 as well, and the fixes of its review are pushed as `82863c4`, with the CI workflow green on it. R1.4, documents, is pushed as `d8d301d`, with the CI workflow green on it. It was reviewed on 2026-11-29 against that commit: four defects and three smaller ones are fixed and pushed as `363ccbb`, with the CI workflow green on it; the fixes touch the header module of R1.2 and the middleware of the routes of R1.1, each said so in tasks.md. R1.5, versions, is pushed as `69d13c0`, with the CI workflow green on it. It was reviewed on 2026-11-29 against that commit: three defects and four smaller ones are fixed, with a test for each, and the fixes are pushed as `6268b5a`, with the CI workflow green on it. R1.6, moving, renaming, deleting and restoring a document, is built on 2026-11-29 and pushed as `de096c4`, with the CI workflow green on it; building it also fixed two faults of the change of the header of R1.5 that its tests and its review had not met (architecture.md, section 14). It was reviewed on 2026-11-30 against that commit: two defects and two smaller ones are fixed, with a test for each, and three things are written down; the fixes are pushed as `03feb61`, with the CI workflow green on it. R1.7, the listing of documents and the folders of a collection, is built on 2026-11-30 and pushed as `75bb072`, with its page of the guide and the documents (R1.7, below). It was reviewed on 2026-11-30 against that commit: three defects and two smaller ones are fixed, with a test for each, and one limit of the walk is written down; the fixes are pushed as `ac0fdc9`, with the CI workflow green on it. R1.8, the Markdown pipeline, which gives the indexer the outline, the references and the chunks of a revision with their search vectors, is built on 2026-11-30 and pushed as `6dc16df`, with the CI workflow red on it by a test of the chunker that bounded its time at the five seconds Bun gives a test. It was reviewed twice on 2026-11-30: the five faults of the first review, the red CI among them, are fixed and pushed as `845bbf6`, with the CI workflow green on it; the six faults of the second review are pushed as `c6bb91c`, with the CI workflow green on it. R1.9, the queue and the worker that indexes documents, is built on 2026-11-30 and pushed as `3c16757`, with the CI workflow red on it by two tests of the thread that parses. It was reviewed on 2026-11-30 against that commit: five faults are fixed, with a test for each, the red CI among them, and the fixes are pushed as `647b988`, with the CI workflow green on it. It was reviewed a second time on 2026-11-30 against `647b988`: five faults and one smaller one are fixed, with a test for each, and one fix stands outside the slice, in the pool of connections of R0; the fixes are pushed as `01e5787`, with the CI workflow red on it by one test of the thread that parses, which that review had added. It was reviewed a third time on 2026-11-30 against `01e5787`: that test held nothing on Linux and is replaced by one that holds the reading of the heap in the thread on both systems, and an idle connection that dies is logged once; the fixes are pushed as `594cc15`, with the CI workflow green on it (run 46622819360). R1.10, keyword search (`GET /v1/search`), is built on 2026-12-01 and pushed as `14fd53f`. It was reviewed on 2026-12-01 against that commit: five defects and four smaller ones are fixed, with a test for each, among them an exclusion asked of each chunk alone and a cursor that grew past the length the route reads; the fixes wait for the product owner to push them (R1.10, below). The other slices are open |
| R2, Retrieve | Not started |
| R3, Connect | Not started |

## 2. How the work is cut

- **Four releases**, those of prd.md section 12. Each proves one thing before the next starts.
- **Risk first.** Inside a release, the task that could invalidate the design goes before the tasks that depend on it.
- **A slice ends in a check.** Every slice lands with its migration, its update of the OpenAPI snapshot, and integration tests against real PostgreSQL and object storage (architecture.md, section 12.3).
- **Two tracks from R1 on:** the API and the portal. A portal screen ships only with the API parts it uses (ui.md, section 14).
- **Documentation ships with the slice** (prd.md, section 8.15). A slice that adds a route describes it in the API reference, with an example of a request and its answer. A slice that adds a screen writes its page of the user manual. From R1.3 on, a slice is not done while its page is missing: the same CI checks the pages and the code.
- **Near in detail, far in slices.** R0 and R1 have a check for every task. R2 and R3 are cut into slices with what each must prove; their detailed checks are written when their turn comes.

## 3. What each release proves

| Release | It proves | It is done when |
|---|---|---|
| R0 | The stack holds together on Bun, in containers, against real stores | A clean copy installs, lints, type-checks and passes its tests, and the container stack comes up with no manual step |
| R1 | A document can be stored, versioned, approved and found by keyword, and people can do that in the portal served by the API | Every requirement marked R1 has an integration test; the measurements on a corpus of 100,000 documents meet NFR-2 and NFR-3; a shared deployment runs on EC2; the user manual, the developer guide and the API reference cover everything R1 ships |
| R2 | A document can be found by meaning, the links between documents are known, agents can read through MCP, and the portal can be hosted on its own | Every requirement marked R2 has an integration test; hybrid search meets NFR-2 on the seeded corpus; the search quality baseline is measured; the portal is hosted from S3 behind CloudFront; the three documents cover what R2 adds |
| R3 | Other systems connect in bulk | Every requirement marked R3 has an integration test, and the three documents are complete for v1. Version 1 is complete |

## 4. R0, the skeleton: done

| Task | Result |
|---|---|
| R0.1 Repository | Bun 1.4.5, exact versions from the architecture's package list, a committed lockfile, Biome, `bun check` |
| R0.2 Testcontainers under Bun | Works; no fallback needed |
| R0.3 Configuration | Every variable validated at start-up; a bad start names each variable |
| R0.4 HTTP skeleton | Hono on `Bun.serve`, request IDs, secure headers, request timeout, RFC 9457 errors, `/healthz` |
| R0.5 OpenAPI | `/v1/openapi.json` and `/docs`, with a snapshot test |
| R0.6 Migrations | First migration installs the extensions; safe to run again |
| R0.7 Blob store | Conditional put, streaming get, bucket administration; 19 contract checks against RustFS |
| R0.8 Readiness | `/readyz` names each dependency and why it is not ready |
| R0.9 Image and Compose | Both profiles, one-shot `s3-init` and `migrate`, watch mode |
| R0.10 Distroless image | Works, 770 MB against 868 MB; slim stays the default |
| R0.11 CI workflow | Green on its first run on GitHub: three jobs in under two minutes |

Measured: 83 tests in about 8 seconds; 100 % of functions and 99.45 % of lines covered. R0 also delivered FR-X1, FR-X2, FR-O2 and FR-O7. FR-X4, additive changes only, is a rule that the OpenAPI snapshot enforces from here on.

## 5. R1, Store

### 5.1 API track

The order has four reasons. Principals come first because every write must record who made it, and the approval rule needs the difference between a person and a service. The header module comes early because it is the most intricate part and needs no storage to be tested. The indexer comes before search, because keyword search reads what the indexer writes. The seed and the measurements come last, because they judge everything before it.

| # | Slice | Requirements | It proves |
|---|---|---|---|
| R1.1 | Principals: service tokens (hashed, scoped, revocable), human accounts, scope middleware, audit events, `GET /v1/whoami`, creating and revoking clients | FR-U1 to U3, U5, U8, U10 | Every write knows its author, and only a person can approve |
| R1.2 | Header module: frontmatter parsing with positions, a schema per type, defaults, line-based stamping | FR-H1 to H6, H8, H9 | An invalid header is never stored, and the body's bytes survive any header change |
| R1.3 | Collections | FR-C1, C2, C4 | A document cannot name a collection that does not exist |
| R1.4 | Documents: create, read, resolve by id, path or alias; the indexing job is committed with the version. Built on 2026-11-29 | FR-D1, D2, D7, D8 | Stored bytes come back unchanged |
| R1.5 | Versions: replace with `If-Match`, no new version for identical content, list, read, revert, header patch, approval by people only. Built on 2026-11-29 and pushed as `69d13c0`; reviewed the same day, and its fixes are pushed as `6268b5a` | FR-D3, D4, V1 to V4, U7, X3 | History is immutable and concurrent edits are detected |
| R1.6 | Move and rename with aliases; soft delete and restore. Built on 2026-11-29 and pushed as `de096c4`; reviewed on 2026-11-30, and its fixes are pushed as `03feb61` | FR-D5, D6, L6 | An old path still resolves; a deleted document can be restored |
| R1.7 | Listing: filters, sorting, cursor pagination, counts, deleted documents for administrators, the folders of a collection, and the index that serves them. Built on 2026-11-30 and pushed as `75bb072`; reviewed on 2026-11-30, and the fixes of its review pushed as `ac0fdc9` | FR-L1, L3, L4, L6, L7 | A paged walk neither repeats nor skips a document in the newest-first order, and the folders are read through the index on the path, by bytes; three faults of the slice were found by its own tests before it was done; its review found that a cursor written by hand, or the year `0000` in the two filters of time, made the store refuse a value and the route answer 500, which is fixed |
| R1.8 | Markdown pipeline: outline, references, chunks with their search vector. Built on 2026-11-30 and pushed as `6dc16df`; reviewed twice on 2026-11-30: the fixes of the first review are pushed as `845bbf6`, and those of the second as `c6bb91c`, with the CI workflow green on both | FR-K2, K6 | Links are found wherever Markdown can hide them, and none inside code; each is read where its target stands in the stored bytes, by the parser's own token; a target is resolved by the id of a document, by its path, by a path relative to the document and by a former path. Three faults of the pipeline itself were found by its tests and its fuzz before the slice was done, and a file written to be hostile keeps the parser itself busy for minutes, which R1.9 is to bound with a time limit on a job. Its review found that the anchor of a heading that begins or ends with an emoji was not the one GitHub gives, that a `br` tag glued the words of a chunk, and that the CI of the slice was red by a test of the chunker that bounded its time at the five seconds Bun gives a test; all are fixed. Its second review found that the store refused a document with a null character in the fragment of a wiki link or with a path written `%00`, and one that named more than 65,535 distinct targets; that a body beginning with a line of dashes lost the text, the headings and the links down to the next one; and three smaller ones; all are fixed |
| R1.9 | Queue and worker: retries, backoff, dead jobs, per-document index state, queue lag in `/readyz`. Built on 2026-11-30 and pushed as `3c16757`, with the CI workflow red on it by two tests of the thread that parses; reviewed on 2026-11-30: five faults are fixed, the red CI among them, with a test for each, and the fixes are pushed as `647b988`, with the CI workflow green on it; reviewed a second time against `647b988`: a store that refuses a write or a read while a job is in hand fails the attempt, with the reason of the store in `last_error`; `stop()` and the entry are bounded when the store stays silent; the reason a thread could not be loaded is kept; and the pool of connections of R0 no longer ends the process when a connection dies in use; the fixes are pushed as `01e5787`, with the CI workflow red on it by one test of the thread that parses; reviewed a third time against `01e5787`: the test is replaced by one that holds the reading of the heap in the thread on macOS and on Linux, and an idle connection that dies is logged once, where the fix of the second review logged it twice; the fixes wait for the product owner to push them | FR-I1, I2, I4, O1 | A killed worker loses nothing; stale sections are never returned. Both are checked over a real socket against real stores: a worker in a process of its own, killed with `SIGKILL` while it held a job, has its job given back by the next worker and indexed at the second attempt; and a job that fails five times is dead with its last error, is listed by `GET /v1/jobs?status=dead`, and is indexed after being put back. The file is parsed in a thread of its own, which the worker's thread ends at `JOB_TIMEOUT_SECONDS` and at `JOB_MEMORY_LIMIT_MB`, the memory being read twice, since the memory of the process can be reused without growing (decision 29; architecture.md, D-11). The worker ran in the container stack against the queue of the local volumes: 147 jobs ended in about 20 s, none failed. Three faults were found and fixed while it was built: the entry left a worker and a connection pool running at every edit under the hot reload; the memory limit was blind to memory a job reused; and the list of jobs answered one job more than it was asked |
| R1.10 | Keyword search (`GET /v1/search`) on the listing filters (`src/domain/listing.ts`), `lifecycle=active` default, web search syntax, HTML-safe `<mark>` snippets, multi-language `english`/`simple` GIN-indexed query, cursor pagination and `count`. Built on 2026-12-01 and pushed as `14fd53f`; reviewed on the same day, five defects and four smaller ones fixed with a test for each, pushed as `12965da`; reviewed a second time on the same day against it, three defects fixed with a test for each (a 500 on `--"a b"`, an exclusion asked of every clause at once, and a highlight that could kill the backend), the fixes waiting to be pushed | FR-S1, S4, S7 | A 50 KB document is findable within 10 s of its write: 5 documents ≥ 50 KB indexed and searchable in ~620 ms total in integration tests, and a 51 KB document searchable in 1.17 s over port 3000 in the container stack. Stale revisions (`pending`/`failed`) and deleted documents are never returned; both `english` and `simple` branches scan `document_chunks_search_idx`; title ties break cleanly by chunk score and `ord ASC`; `docs/guide/search.md` verified against real stores |
| R1.11 | Link rewriting on read, and the links of a document | FR-K1 | Resolved links change only the URL ranges. R1.8 left it the table of the links, with the bytes of each target as the file writes them |
| R1.12 | Assets: upload, type detection from bytes, limits, download headers, versions, soft delete and restore | FR-A1 to A6 | A hostile file is refused, and active content is never served inline; an old version of an asset downloads, and a deleted asset is restored |
| R1.13 | Templates; the audit query | FR-H11, U4 | Each template validates against its own schema |
| R1.14 | Seeding script for 100,000 documents; measurement of listing (documents and folders), keyword search and indexing lag. R1.7 left it the orders without an index of their own, the text match and a possible partial index for the folders (section 9); the review of R1.7 measured them on 100,000 documents, as sequential scans: 14 to 20 ms for the six orders, 55 ms for a text match, 14 ms for the count and 39 ms for the folders of a collection that holds most of the table | NFR-1, NFR-2, NFR-3. R1.8 left it the search at scale: the match of a query is answered from the GIN index on a table of a few rows, and the join with the documents reads each one's chunks through the primary key there (section 9) | The targets hold at scale, before anything is built on top R1.9 left it the worker at scale: about 20 s for the 147 jobs of the local stack in the container on a laptop, with a thread kept between jobs (architecture.md, 13.1) |

### 5.2 Portal track

| # | Slice | Requirements | Depends on | It proves |
|---|---|---|---|---|
| P0 | Frontend stack: Bun, React and Mantine | | Decided by the product owner on 2026-11-29 | |
| P1 | `packages/schemas`: the header schemas shared by the API and the portal | | R1.2 | Both validate with the same rules |
| P2 | The API side of the portal: `PORTAL_ENABLED`, `PORTAL_API_BASE_URL`, serving the files, `config.json`, the reserved paths, the build stage; `bun run dev` starts the portal's dev server when the switch is on | FR-P2, P3, P4 | R1.4, P3 | A deployment without the portal can switch it on later without a new image |
| P3 | `web/` scaffold on Bun: build, dev server, frame with its link to the user manual, one API client, the sign-in page, routing | FR-P1, G4 | P0, R1.D1 | A person can sign in and be known to the API, and the frame links to the manual |
| P4 | Screens: Home, Collection, Document (Read) | | R1.3, R1.4, R1.7, R1.11 | |
| P5 | Screens: Document (Edit, Header, Versions, Assets, Activity), New document. Before it, a scratch project tries the editor, the renderer, the code highlighter, the diagrams and the difference view (ui.md, 13.2) | | R1.5, R1.12, R1.13 | |
| P6 | Screens: Admin (Collections, Clients, deleted documents) | | R1.1, R1.3, R1.6 | |
| P7 | End-to-end tests of the main flows against the Compose `app` profile | | P4 to P6 | |

### 5.3 Documentation track

Three documents, one for each kind of user (prd.md, section 8.15). The **API reference** is generated from the code and shown at `/docs`. The **developer guide** and the **user manual** are written by hand.

The reference has been served since R0.5, with a snapshot test. Since R1.D1 (2026-11-29) each of its operations has a summary, a description and an example, a test refuses an operation without them, and another sends each example to the service and checks that the answer has its shape. R1.3 was the first slice to add operations under that rule, five of them, and the first to write its page with its code, `docs/guide/collections.md`. R1.4 added four, with `docs/guide/documents.md`, and R1.5 six, with `docs/guide/versions.md`. Its introduction is still one sentence, which R1.D2 writes.

The **developer guide** lives in `docs/guide/` and the **user manual** in `docs/manual/`, as Markdown in this repository, read on GitHub (decision 11, built on its proposal). The README links to the three documents. Three checks run with the code, as `bun test`: every link of the README and of `docs/` resolves, to a file and to a heading; every example of the guide gets the answer it shows; and the reference is complete as above. The conventions of an example are in the guide's index page.

R1.D1 comes before R1.3, the first slice that adds routes. From there on every route and every screen is documented in the slice that adds it, and the checks refuse one that is not. The other three close each document for R1, once what it describes exists.

| # | Slice | Requirements | Depends on | It proves |
|---|---|---|---|---|
| R1.D1 | The home of the documentation: where the manual and the guide live, how they are read, and the checks that run on them in CI. Every link resolves, every example of the guide gets the answer it shows, and every operation of the reference has a summary, a description and an example. The README links to the three documents. Built on 2026-11-29 | FR-G1, G5 | Decision 11, for where the manual is read; built on its proposal | A change to a page is checked like a change to the code |
| R1.D2 | The API reference of R1: the errors each operation can give, the operations grouped as the areas of prd.md section 9, and an introduction: credentials, scopes, errors, concurrency and pagination | FR-G3 | R1.1 to R1.13, R1.D1 | A developer finds every route of R1 on the page, and understands each without reading the source |
| R1.D3 | The developer guide of R1: quick start, credentials and scopes, the header, documents, versions and concurrency, listing and search, assets, errors, and how to generate a typed client from the OpenAPI document | FR-G2 | R1.D2 | Every request in the guide is sent by a test and gets the answer the guide shows. A coding agent that has not seen the code integrates a sample application from the guide alone |
| R1.D4 | The user manual of R1: signing in, finding and reading, writing a document and filling its header, versions, assets, approving, collections, clients and deleted documents | FR-G4 | P3 to P6, R1.D1 | A person who did not build the portal completes each flow of P7 with the manual alone |

The link from the portal to its manual (FR-G4) belongs to the frame of P3, and ui.md, section 5, shows it there. The link needs the manual's address, which is where the manual is read, so P3 depends on R1.D1.

R1 is done when every requirement marked R1 has an integration test, the measurements of R1.14 meet the targets, a shared deployment runs on EC2 (section 8), and the three documents cover everything R1 ships.

## 6. R2, Retrieve

The real call to Bedrock comes first: it is the one claim in the architecture that was tested only against a simulated response. The index profile and the embedders follow, then vectors in the indexer, then semantic and hybrid search. Search quality is measured as soon as hybrid search exists, so that the baseline of prd.md section 11 is set on real queries.

| # | Slice | Requirements | It proves |
|---|---|---|---|
| R2.0 | A real call to Bedrock: dimensions, normalisation, latency, the requests-per-minute limit | | The production embedding path works |
| R2.1 | Index profiles and one `Embedder` interface with the local and the Bedrock implementation; rate limiting | FR-I5 | Nothing else in the service knows which model is active |
| R2.2 | Vectors in the indexer: the vector index, the atomic replace of a document's vectors | FR-I4, I5 | Search never returns sections of a stale revision |
| R2.3 | Semantic search with the listing filters | FR-S2 | |
| R2.4 | Hybrid search by reciprocal rank fusion: one result per document with its best sections, scores, snippets, section-level results, debug scores | FR-S3, S5, S6 | Hybrid search meets NFR-2 |
| R2.5 | Facets, filters on the relations of type blocks, a filter for every header field, counts per collection, the text-search configuration by `language`. A filter by `reviewers`, which the Home page asks for (ui.md, section 6.1), is one of these: it is a field of the header and not a column, as the fields that R1.7 filters on are | FR-L2, L5, H7, H10, C3, S9 | |
| R2.6 | The outline of a document, and fetching one section | | |
| R2.7 | Backlinks and issues (broken links, missing assets, unknown anchors, raw HTML, header warnings), recomputed in the documents that refer to a changed one | FR-K3, K4, K5 | |
| R2.8 | The text of text-type assets is indexed with its document | FR-A7 | |
| R2.9 | Jobs: list and retry. Reindex of one document, a collection or everything. A change of embedding model without downtime | FR-I3, S8 | Reindexing is safe to repeat |
| R2.10 | Blob garbage collection in the soft and hard modes; purging versions past retention | FR-O5 | No acknowledged version is ever lost |
| R2.11 | The diff between two versions | FR-V5 | |
| R2.12 | Rate limit per token | FR-X5 | |
| R2.13 | MCP read tools and resources over Streamable HTTP, with bounded responses; whether `tools/list` can differ per caller | FR-M1, M2, M4 to M7 | An agent reads the same data as the REST API, under the same rules |
| R2.14 | Metrics and traces; the choice of a Prometheus client | FR-O3, NFR-9 | |
| R2.15 | The portal hosted on its own: `PORTAL_ORIGINS`, cross-origin answers, the upload of the portal's files, the CloudFront settings | FR-P5, P6 | The portal works from S3 behind CloudFront against an API elsewhere |
| R2.P | Portal screens: Search with Hybrid and Semantic, Links and issues, index state, facets, revision diff, Admin (Jobs, Search index, Storage, Audit log) | ui.md, section 14 | |
| R2.D | Documentation of R2: the guide and the reference for semantic and hybrid search, the outline and sections, backlinks and issues, facets, jobs and reindex, and the tools and resources of MCP, described from the `tools/list` snapshot; the manual for the screens of R2.P | FR-G2, G3, G4 | Every operation, tool and screen of R2 has its page, and every example is sent by a test |

Also in R2, outside the slices: the golden query set is collected during the pilot of search, and the baseline of nDCG@10 is measured on it.

## 7. R3, Connect

| # | Slice | Requirements | It proves |
|---|---|---|---|
| R3.1 | Idempotent create with `Idempotency-Key` | FR-D9 | A retried request creates one document |
| R3.2 | Batch upsert with a result per item | FR-D10 | |
| R3.3 | Import of a folder or a zip as an asynchronous job, with a report per file; the status of a job | FR-O4 | An archive cannot write outside its place |
| R3.4 | Presigned upload and download URLs | FR-A8 | |
| R3.5 | MCP write tools, under the caller's scopes | FR-M3 | An agent can never approve a document |
| R3.6 | Subscriptions to document changes | FR-O6 | How they work is a decision still open (section 10) |
| R3.7 | The search evaluation: golden queries, nDCG@10, in CI | FR-S10 | Quality does not drop unnoticed |
| R3.P | Portal screens: Import with its report, subscriptions | ui.md, section 14 | |
| R3.D | Documentation of R3: the guide and the reference for the MCP write tools, import, batch upsert, idempotent create, presigned URLs and subscriptions; the manual for the screens of R3.P | FR-G1 to G4 | The three documents are complete for v1: no route, tool or screen without its page |

## 8. Not scheduled by the releases

- **A shared deployment on EC2**, by the end of R1. The releases build and test the image but never deploy it. Other applications and agents cannot integrate against a laptop, and the S3 contract test is meant to run against a real bucket. It needs decisions: how the container runs on the instance, what terminates TLS, where the database comes from, and where the image is pushed to.
- **AWS preparations, before R2.** Model access for `amazon.titan-embed-text-v2:0` in `us-east-2`, an IAM permission for `bedrock:InvokeModel`, credentials for the spike, and the requests-per-minute quota.
- **The golden query set, during R2.** Section 11 of prd.md sets the nDCG@10 baseline in R2, so real queries are collected then, not after.
- **A pilot, after R1.** The store with the team's own documents, starting with the three documents of this repository. It is where the assumptions A1 and A2 of prd.md are examined. It is also the first test of the documentation: a developer, or a coding agent, integrates from the guide alone, and an author works from the manual alone. Where they get stuck is the first revision of each.

## 9. What is not verified

- The S3 contract test against a real bucket.
- A call to the real Bedrock service. First task of R2.
- Everything of the portal. Nothing is built. The sign-in page and the CloudFront settings of ui.md are a design.
- The portal's proposed libraries (ui.md, section 13.2). No alternative was weighed, and none has been tried under Bun. The bundler, the router and the API client are first tried in P3; the editor, the renderer, the code highlighter, the diagrams and the difference view before P5.
- The documentation. Nobody has tried to integrate from the guide alone, which is what the pilot examines (section 8). The guide has eight pages, the quick start and the pages on collections, documents, versions, lifecycle, listing, search, and jobs and the index, and the manual a first page that says what is to come. The reference page loads Scalar from jsDelivr (architecture.md, D-02), so it has not been seen on a network that cannot reach the CDN.
- The listing at scale. The index on the path is under collation `C`, and with sequential scans, bitmap scans and sorts disabled the plan of the folders query shows an index condition on the path (architecture.md, sections 9 and 14). On 100,000 documents in a probe made before the code, the index served the range; on the local database of about a hundred documents the planner reads the whole unique index of live documents instead, which is its choice at that size. Not measured at scale: the orders without an index of their own (`title`, `created`, `milestone`, `type`, `status` and `stage`), which took 12 to 17 ms on 100,000 documents in the probe, and the text match, which took 44 ms. R1.14 measures the listing at scale, and decides whether the documents that are not deleted get a partial index under `collate "C"` for the folders, and whether the other orders and the text match need an index.
- The managed database: which PostgreSQL version with which pgvector version it offers. NFR-8 sets the floor at PostgreSQL 17 with pgvector 0.7.
- The anchors on a portal. The outline of a document holds the anchor GitHub gives each of its headings; the rule was read on GitHub itself on 2026-11-30, on twenty headings of four public READMEs, and is held in the unit tests (architecture.md, section 6.3). Not verified: that the portal names its own headings by the same rule, `anchorOf` of `src/markdown/anchors.ts`, without which a link with a fragment will not match; the portal is P2.
- The worker of R1.9 in a container of its own. It is exercised by its tests against real stores, among them a worker in a process of its own killed while it held a job, and in the container stack, where the worker inside the API (`ROLE=all`) ended the 147 jobs that waited in the database of the local volumes. The review of R1.9 ran it beside the stack as its own container (`docker compose run -e ROLE=worker api`, over the volumes of the local stack): with the worker inside the API it shared the queue on six documents, 1 and 5, and `docker stop` ended it cleanly with exit 0; the CI workflow starts it with a queue it cannot reach, and the job Image of the CI run of `3c16757` is green. The second review ran it again, and stopped it and the API container against a database made silent with `docker compose pause postgres`, its sockets kept open: both end with the exit code 0 within eight seconds and name in their log the part they did not wait for, once the service names `stop_grace_period: 10s`, which the Compose file does since that review; before it, Docker Engine 29 on Docker Desktop killed each one second after `SIGTERM`, with the exit code 137. Not verified: what the limit on memory of a container does to a worker over it, since none of the services of the Compose file has one and the reading of the memory in the process is the only bound; the worker on the corpus of 100,000 documents (R1.14); and that the count of tokens of `js-tiktoken`, with which a chunk is bounded at 400, keeps a chunk inside the window of a real model, since neither model's tokenizer was run (R2.0 and R2.1). Not verified either: the limit on time and the limit on memory under Bun on Linux, which were measured on macOS only; the CI workflow runs the tests that check them on Linux.

## 10. Decisions the plan waits for

The repository was made private on 2026-11-29, which settled whether it may hold the documents marked internal. The portal's stack is settled too: Bun, React and Mantine. The documentation was asked for on 2026-11-29; its decisions are 11 to 13, and its proposal is in section 5.3.

| # | Decision | Blocks |
|---|---|---|
| 1 | Which registry holds the image for EC2: Amazon ECR or GitHub Container Registry? | The shared deployment |
| 2 | The names of the three settings (ui.md, Q7) | P2, R2.15 |
| 3 | For a portal hosted on its own: does the API allow its origin directly, or does one CloudFront distribution sit in front of both? (ui.md, Q6) | R2.15 |
| 4 | Does static hosting of the portal belong to R2, as written here, or to R1? | R2.15 |
| 5 | How do subscriptions to document changes work? | R3.6 |
| 6 | The shape of the deployment on EC2: one instance or several, and what terminates TLS | The shared deployment |
| 7 | The sign-in page of ui.md, section 7.7 | P3 |
| 8 | Which tool bundles the portal and serves it in development: Vite on Bun, or Bun's own bundler | P3 |
| 9 | The questions Q2, Q3, Q5 and Q8 of ui.md | The portal |
| 10 | How the portal learns the upload limits it shows before an upload (ui.md, Q9) | R1.12, P5 |
| 11 | Where are the user manual and the developer guide read? The repository is private, so Markdown read on GitHub reaches only those with access to it. A site built from the same files reaches everyone who has an account. Proposal: GitHub for R1, because the accounts are a small trusted list (ui.md, Q2), and a site when a reader cannot reach the repository | R1.D1, R1.D4 |
| 12 | Which tool shows the API reference: Scalar, as built in R0.5, or another, such as Swagger UI, Redoc or Stoplight Elements? Each shows the same OpenAPI document, so the choice can be changed without touching a route. Proposal: keep Scalar | Nothing. It can be changed at any time |
| 13 | Do those who deploy and run the service need a fourth document, an operations guide grown from the configuration and the runbooks of architecture.md (sections 11.1 and 11.3)? Proposal: yes, written with the shared deployment | The shared deployment |
| 14 | Can an archived collection be taken back? R1.3 has no operation for it: a slug is never reused, and nothing in the table stands in the way. Proposal: add `POST /v1/collections/{kind}/{slug}/restore`, as a deleted document has one, when someone archives by mistake | Nothing. It can be added at any time |
| 15 | Does the scope `admin` include `collections:admin`, and `docs:read`? Today every scope is literal, as R1.1 built it: a client that manages collections needs `docs:read,collections:admin`, and one with `admin` alone cannot read a collection. Proposal: keep the scopes literal, so that each grant says exactly what it allows | Nothing |
| 16 | May a document of an archived collection still be changed? R1.3 lets it: the header module refuses a new document in an archived collection and nothing else, which is all that FR-C2 asks. Proposal: keep it. R1.5 keeps it too. R1.6 keeps it as well, and refuses a move into an archived collection, as a creation there is refused; a restoring brings a document back into its collection even when the collection was archived meanwhile, since a restoring is not a creation. An archive that freezes its documents would be a change to all three | Nothing |
| 17 | Which file types may a document have? FR-D7 says that they follow an allowlist and names none. R1.4 fixed one where prd.md is silent: Markdown (`md`, `markdown`), the text types (`txt`, `csv`, `json`, `yaml`, `yml`), and `pdf`, `docx`, `pptx` and `xlsx`. A file whose bytes are not of the type its path names is refused. Proposal: keep this list; it is one table in the code, and it is widened or narrowed there (architecture.md, section 9.2) | Nothing |
| 18 | Does a write by a service client keep a document approved? Since the rules of R1.2 it does: the status stays `approved` with the approval recorded before, and the new version records who wrote it (architecture.md, D-05). R1.5 holds the rule with a test. Proposal: keep it for v1, since each version has its author and the portal can show when the current revision is not the one that was approved; to take the approval away on every write of a pipeline is the alternative, and it is a decision about the product | Nothing. It can be changed at any time |
| 19 | A header that names thousands of documents keeps a write for about a second on a local database, since the store is asked once for each reference (architecture.md, section 9.2). Should the store be asked once for all of them, or should the lists of references get a limit? R1.5 left it as it was: each reference is asked once per write, however many times the module runs, and since the review of R1.5 a write that changes nothing asks too, for the warnings of its header. Proposal: ask once for all of them when the header module is next changed, and no limit | Nothing today; it weighs on a corpus with large headers |
| 20 | A document whose path was taken by another document while it was deleted: FR-A5 refuses the restoring of an asset whose name is taken, and says no more. R1.6 refuses the restoring of a document with a 409 that names the other document, and lets the request name another `path` in the collection the document was deleted from. Proposal: keep the other path for documents, and give assets the same when their slice comes (R1.12), since a name that stays taken would lose the file at the purge | Nothing |
| 21 | A former path belongs to the document that has it. When another document takes a path, by a creation, a move or a restoring, the document that had it as a former path loses it and no longer resolves by it; the event of the write says whose it was. The alternative is to refuse a creation or a move onto a former path of another document, which reserves paths for good. Proposal: keep it as built (architecture.md, section 9.2) | Nothing |
| 22 | Which fields a list sorts by. FR-L3 names `updated`, `created`, `title` and `milestone`. R1.7 added `path`, `type`, `status` and `stage`, which the table of the portal sorts by (ui.md, section 6.3). Proposal: keep the eight (architecture.md, section 9.2) | Nothing |
| 23 | Who asks for the documents that are deleted. FR-L6 says an administrator. R1.7 asks for the scope `docs:delete` besides `docs:read`, the scope that deletes a document and brings it back, and adds `only_deleted=true`, which the screen of the deleted documents of the portal needs (ui.md, section 6.12). Proposal: keep it. An account of a person has every scope | Nothing. It changes with decision 15 |
| 24 | What a walk promises while documents are being written. In the newest-first order, R1.7 guarantees that nothing is shown twice and that every document not written meanwhile is shown once. In the order of the oldest first, a document written after it was shown is listed again at the end, as in a list read anew. Proposal: keep it, and let the portal read a list from its first page when a person changes the order (architecture.md, section 9.2) | Nothing |
| 25 | What does a wiki link name? FR-K2 asks for wiki links to be extracted and prd.md gives no syntax for them. R1.8 reads `[[target]]`, with a part of the document after a `#` and the text to show after a `\|`, and `![[target]]`; the target names what a link names (FR-K6): the id of a document, an absolute path, or a path relative to the document. A bare name, `[[Checkout PRD]]`, is listed and resolves to nothing. Proposal: keep it as built (architecture.md, section 6.3), and match a bare name by its title or by the name of its file in the collection only if authors ask for it | Nothing |
| 26 | What bounds a chunk? D-10 said 1,500 characters, which let a table of this repository reach 556 tokens; R1.8 bounds a chunk at 400 tokens, with an overlap of 40, counted by `js-tiktoken`, which is not the tokenizer of either embedding model. Proposal: keep 400, and let the index profile of R2.1 carry the bound of each model once R2.0 has measured the window of the model against that count | R2.1 carries it; nothing before |
| 27 | Is a long code block kept whole for the keyword search? D-10 said so, and truncated for embeddings. A chunk as long as the file cannot be written to the store, and R1.8 indexes a long code block in full over as many chunks as it takes. Proposal: keep it (architecture.md, D-10), and let R2.2 decide whether a chunk of code only is embedded at all | R2.2 |
| 28 | When is the target of a link resolved? Once, when the document that holds the link is indexed, R1.8 keeps the answer in the row. A document created later is not found by a link written before it until the referrer is indexed again; a target that is deleted is not resolved at the next indexing of the referrer. Proposal: keep it, since FR-K5 recomputes the referrers of a changed document in R2.7 (architecture.md, section 6.4) | R2.7 carries the recomputation |
| 29 | How is a job bounded in time? The Markdown parser takes a time that grows with the square of the length of some shapes, and a file written to be hostile keeps it busy for minutes; no timer in JavaScript can interrupt it from its own thread (architecture.md, D-04 and section 14). Proposal: the worker of R1.9 gives every job a time limit, enforced from another thread, and a job that exceeds it is retried as one that failed and ends dead as any other (FR-I1); the worker runs under a limit on memory too, for the same files take up to 3.8 GB in the parser. Built as proposed on 2026-11-30: the file is parsed in a thread of its own, which the worker's thread ends at `JOB_TIMEOUT_SECONDS` and at `JOB_MEMORY_LIMIT_MB` (architecture.md, D-11) | Nothing: built |
| 30 | Where do the operations on jobs belong? FR-I1, which is R1, asks for a visible dead-letter state, and section 6 of this plan listed "Jobs: list and retry" under R2.9. R1.9 brought `GET /v1/jobs`, `GET /v1/jobs/{id}` and `POST /v1/jobs/{id}/retry` as that state and the way out of it (architecture.md, section 9.3), and R2.9 keeps the reindex. Proposal: keep them in R1 | Nothing |
| 31 | How many jobs does a worker take at once? Architecture.md, section 4, says one at a time per process by default. R1.9 built one at a time, with no setting for more: more work is given to more workers, which share the queue and never take one job twice. Proposal: keep it; a setting for several at once is added when R1.14 shows that one worker is not enough on one host | R1.14 measures it |
| 32 | How long is a job that is done kept? Nothing in prd.md says. R1.9 keeps every job for ever, with the time it ended: about 300 bytes a job and a few for every version of a document, read through their indexes (architecture.md, 13.2). Proposal: decide with the reindex of R2.9 or the garbage collection of R2.10, which is the natural place to remove the old ones | R2.9 or R2.10 |
| 33 | How is the memory of a job bounded? Nothing in Bun caps the heap of a thread. R1.9 reads the memory twice: in the process while the job runs, every 25 ms, and in the heap of the job's own thread once its file is read, since memory that a job reuses does not show in the process (architecture.md, D-11). `JOB_MEMORY_LIMIT_MB` is 2,048 by default and may not be set under 256, since a document of 50 KB makes the heap of its thread hold about 110 MB. Proposal: keep it, and let the deployment give the worker's container a limit on memory as the backstop | Nothing |
| 34 | How `lifecycle` interacts with `status` on `GET /v1/search`. R1.10 applies `lifecycle=active` (`draft`, `in-review`, `approved`) by default when neither `lifecycle` nor `status` is sent (architecture.md, section 7), honours an explicit `status` (such as `status=deprecated`) directly without requiring `lifecycle=all`, and intersects when both `lifecycle=active` and `status` are sent explicitly. Proposal: keep as built (architecture.md, section 9.4) | Nothing |
| 35 | Page size and cursor rules for `GET /v1/search`. R1.10 returns 20 results per page by default and 100 at most (`limit`), ordered by `score DESC, updated_at DESC, id DESC`, and binds `next_cursor` to the mode and to the digest of the query's `q` (a cursor sent with another `q` or `mode` answers 400). Since the review of R1.10 the cursor carries the SHA-256 digest of the query and not the query itself, which made a cursor grow past the length the route reads, and a query is bounded to 40 terms as the store reads them, which bounds the work of the store. Proposal: keep as built (architecture.md, section 9.4) | Nothing |
| 36 | How search highlights are encoded and how many excerpts a result carries. R1.10 returns up to 3 distinct snippets per document, HTML-escapes `&`, `<` and `>` from document content before wrapping matched terms in `<mark>` and `</mark>` via per-request sentinels, and drops additional chunks that have no match in their own body or heading so title/summary-only matches never duplicate header snippets. Since the review of R1.10 the text is shielded so that the store keeps the `<...>` of code, and an exclusion is asked of the whole document. Proposal: keep as built (architecture.md, section 9.4) | Nothing |
