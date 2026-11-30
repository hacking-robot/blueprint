---
schema_version: 1
title: "Blueprint — Task list"
type: guide
status: draft
collection: applications/blueprint
owners: [blueprint]
authors: [david]
created: 2026-11-29
updated: 2026-11-29
revision: 16
tags: [tasks, checklist, blueprint]
classification: internal
summary: >-
  Every task of the four releases of Blueprint, with its state and the check
  that ends it. It follows plan.md and is updated as tasks are done.
guide:
  applies_to: [applications/blueprint]
---

# Blueprint — Task list

The order, and the reason for it, are in [plan.md](plan.md). A task is done when its check passes. `[ ]` is open and `[x]` is done. This file is updated as work progresses.

## Now

- [x] **Commit and push.** Pushed on 2026-11-29 as `77c8abd`, 55 files, after the repository was made private.
- [x] **The first run of CI.** Green on its first run on 2026-11-29: lint, types and 83 tests in 44 s; the Compose file; the image built, embedding with no network and starting with production settings, in 93 s.
- [ ] **The decisions of plan.md section 10**, each by the time it starts to block a task. The question of the public repository is settled: it is private.
- [ ] **The additions of 2026-11-29 that the product owner has not read yet:** the listing of folders (FR-L7, PD-24), the routes for the versions of an asset and for restoring a deleted asset (FR-A4, FR-A5), the upload states of ui.md, and its question Q9. He was told. prd.md and architecture.md stayed `approved`; he can send them back to `in-review` until he has read the changes.
- [ ] **The documentation the product owner asked for on 2026-11-29**, which he has not read yet: section 8.15 of prd.md (FR-G1 to G5, PD-25), section 5.3 of plan.md, and the decisions on documentation of plan.md section 10. He asked for a user manual and a developer guide, and suggested an API reference. What each holds, and where the first two are read, is a proposal. R1.D1 was built on 2026-11-29 on the proposal of decision 11, GitHub for R1: the guide is in `docs/guide/` and the manual in `docs/manual/`. The decision is still his to make or change, and it gives the manual its address, which the portal's link to it needs (P3).
- [ ] **The rules of the header that the coding session fixed on 2026-11-29 where prd.md is silent**, which the product owner has not read yet. They are in a table in architecture.md, D-05: which fields of a type block are required, the form of a slug, of a label and of a language tag, what a new document may send of the fields the service owns, how `authors` is filled, and others. `plan.md` and `tasks.md` were given the `guide` block that FR-H6 requires of them. The rules can be moved into prd.md, section 7, once he has read them. The review of R1.2 added three rules to that table on 2026-11-29, which he has not read either: a key under `x_` must be text; a whole number too large to be kept exactly is refused under `x_`; and a write that sets the status back to `approved` needs a person, each time.
- [x] **Commit and push R1.2 and R1.D1.** Pushed on 2026-11-29 as `8c14400`: the header module, the home of the documentation and their tests, with the documents. The CI workflow was green on it. No dependency was added; `bun.lock` is unchanged.
- [x] **The fixes of the review of R1.2.** Made on 2026-11-29 after `8c14400`, at the request of the product owner, who then said "fix or update what must be", and pushed as `036657f`. Four defects are fixed with a test for each, and six smaller ones (R1.2, below); architecture.md D-05 and this file say what changed. No dependency was added. R1.4 wired the module to its routes, and R1.5 settled both, as D-05 says: what an update keeps as `authors` when the header names none, and that the module is called only after the service has compared what it was sent with the stored version.
- [x] **The fixes of the review of R1.D1.** Made on 2026-11-29 after `036657f` and pushed by the product owner as `b572440`, with the move of `/mcp` to the official MCP SDK (architecture.md revision 18). The CI workflow was green on it. A third session had reviewed the home of the documentation against `036657f` at his request, and he then said "fix them all". Four defects and the gaps of the three checks are fixed, with a test for each (R1.D1, below); architecture.md D-02 and section 12.6 say what changed. No dependency was added.
- [x] **Commit and push R1.3.** Pushed on 2026-11-29 as `1265a16`, with the page of the guide and the documents. The CI workflow was green on it. No dependency was added; `bun.lock` is unchanged.
- [x] **The fixes of the review of R1.3.** Made on 2026-11-29 after `1265a16`, by a third session at the request of the product owner, who asked to review and fix the implementation, and pushed by the product owner as `82863c4`. The CI workflow was green on it. Four defects and three smaller ones are fixed, with a test for each (R1.3, below), and one test of R0 was given more time. One of the fixes is in the header module of R1.2: its schemas refused no key called `__proto__`, which the labels of a collection made harmful. architecture.md D-05 and section 9.1 say what changed. No dependency was added.
- [ ] **The rules of collections that the coding session fixed on 2026-11-29 where prd.md is silent**, which the product owner has not read yet. They are in a table in architecture.md, section 9.1: who may read and change a collection (`docs:read` and `collections:admin`); a kind written as its segment in a URL and as itself in JSON, with `address` in every answer; the limits of the fields; an unknown key refused; a text the store could not give back refused; what `DELETE` does and that nothing takes an archive back; that an archive changes one thing only; what a patch may change and that a change which changes nothing writes nothing; the list not paged; and the audit events. They can be moved into prd.md, section 8.1, once he has read them. One rule is not applied to the body of a client, which still drops an unknown key as R1.1 built it. The review of R1.3 changed four of them on 2026-11-29, which he has not read either: an emoji is accepted in a name and a description, where only half of a surrogate pair is refused; a label key called `__proto__` is refused; the list is ordered by the bytes of its slugs; and a patch reads the row under a lock.
- [ ] **Three questions of R1.3 for the product owner** (plan.md, decisions 14 to 16): may an archived collection be taken back; does the scope `admin` include `collections:admin`; may a document of an archived collection still be changed. Each has a proposal and blocks nothing.
- [ ] **The rules of documents that the coding session fixed on 2026-11-29 where prd.md is silent**, which the product owner has not read yet. They are in a table in architecture.md, section 9.2: who may read and create a document; which characters a path may hold; that a Markdown document carries its header in its file and a document of another type is given its header as JSON; the file types a document may have, an allowlist that prd.md asks for and does not name (Markdown, the text types, and PDF and the three Office types); that the type of a file that is not text is read from its bytes; the two ways of sending a document; that a document may be at most 2 MiB, measured on what is stored; that an id chosen in the header must be free; how the content is served; and that a reference is resolved with one parameter. They can be moved into prd.md once he has read them. The allowlist is also plan.md, decision 17. The review of R1.4 added to them on 2026-11-29, and he has not read these either: a null character or half of a surrogate pair is refused wherever a header holds text, and half of a pair in a file sent as JSON; a reference of `/v1/resolve` leaves its fragment out; and the names of media types are read without regard to their case. R1.5 added a second table to section 9.2 on 2026-11-29, for the writes on a document that exists and for its versions, which he has not read either: that `If-Match` is not required, and what satisfies it; that a write locks the row of its document; when a write changes nothing; how a replacement, a change of the header, a revert and a file sent as multipart are sent; what a change of the header writes into the file of a Markdown document; the change note; the pages of the versions; and what a revert writes again. One rule of D-05 changed with it, the row of `authors`. The review of R1.5 changed three of the rules of that second table on 2026-11-29, which he has not read either: a field that a patch takes out leaves the file, and its default is never written; a write that changes nothing answers with the warnings of its header; and a revision is bounded at 2,147,483,647, the largest the store keeps. The same review wrote down two limits that were not written before: a version whose header is one collection in braces cannot be written again, and a field the file already writes with the value its default gives is not taken out, since nothing would change.
- [ ] **A correction of prd.md the product owner has not read yet.** The three examples of section 7.7 wrote the document references of `related` and `decisions` without the leading slash that section 7.3 gives an absolute path, so the header module read them as relative to the folder of the document, and a document written as the examples show would have been warned about a reference that exists. The three lines carry the slash since revision 12 of prd.md. He was told; he can send the document back to `in-review` if he meant the examples as they were.
- [x] **Commit and push R1.4.** Pushed on 2026-11-29 as `d8d301d`, with the page of the guide and the documents. The CI workflow was green on it. No dependency was added; `bun.lock` is unchanged.
- [x] **Commit and push R1.5.** Pushed on 2026-11-29 as `69d13c0`, with the page of the guide and the documents (R1.5, below). The CI workflow was green on it. No dependency was added, and no migration.
- [ ] **The fixes of the review of R1.5.** Made on 2026-11-29 after `69d13c0`, at the request of the product owner, who asked for the review and the fixes in one request. Three defects and four smaller ones are fixed, with a test for each, and two limits are written down (R1.5, below). The gate passes in the tree and in a clean copy, and the fixes were checked in the container stack over a real socket. No dependency was added, and no migration. Not committed: the product owner pushes himself.
- [ ] **Two questions of R1.5 for the product owner** (plan.md, decisions 18 and 19), each with a proposal and blocking nothing: does a write by a service client keep a document approved, as the rules of R1.2 say and a test of R1.5 now holds; and whether the store should be asked once for all the references of a header, or the lists of references get a limit.
- [x] **The fixes of the review of R1.4.** Made on 2026-11-29 after `d8d301d`, by a third session at the request of the product owner, who asked to review and fix the implementation, and pushed by the product owner as `363ccbb`. The CI workflow was green on it. Four defects and three smaller ones are fixed, with a test for each (R1.4, below). Two fixes stand outside the slice and are said so there: one in the header module of R1.2 and one in the middleware of the routes of R1.1. A fifth migration adds an index. architecture.md D-05 and sections 5.1, 9, 9.2 and 14 say what changed. No dependency was added.
- [x] **Everything in containers locally.** `bun run dev` starts the stack with the sources mounted, an edit on the host restarts the API, and Ctrl-C stops everything. Verified on 2026-11-29. The frontend joins the command in P2.

## R0 — the skeleton

Built on 2026-11-29.

- [x] R0.1 Repository: Bun 1.4.5, exact versions, lockfile, Biome, `bun check`
- [x] R0.2 Testcontainers under Bun
- [x] R0.3 Configuration validated at start-up
- [x] R0.4 HTTP skeleton: Hono on `Bun.serve`, request IDs, secure headers, timeout, RFC 9457 errors, `/healthz`
- [x] R0.5 OpenAPI document, documentation page, snapshot test
- [x] R0.6 Migrations: the first one installs the extensions
- [x] R0.7 Blob store and the S3 contract test
- [x] R0.8 `/readyz`
- [x] R0.9 Image and Compose stack with the `infra` and `app` profiles
- [x] R0.10 Distroless image: works; slim stays the default
- [x] R0.11 CI workflow: green on GitHub on its first run

## R1 — Store, API track

- [x] **R1.1 Principals.** Service tokens, human accounts, scope middleware, audit events, `GET /v1/whoami`, creating and revoking clients.
  Done when a token without a scope gets `403`; a production start refuses a plaintext password; `GET /v1/whoami` returns the kind, the name and the scopes of the caller. Built on 2026-11-29; all three checked, the last ones against a real PostgreSQL and in the running service.
- [x] **R1.2 Header module.** Parsing with positions, a schema per type, defaults, line-based stamping.
  Done when the bytes after the closing `---` are identical before and after a header patch, with CRLF and a BOM included; every error names the field, the line and the column; each example of prd.md section 7.7 is accepted, and refused once one field is made invalid. Built on 2026-11-29; all three checked by unit tests. The three examples of prd.md, read from the document, are accepted as they stand, and each is refused by changes of one field (15, 6 and 4), every issue at the line and column of its field. The bytes after the text of the header are identical after the service writes into it, with LF, with CRLF and with a byte order mark.
  Reviewed on 2026-11-29 against `8c14400`: four defects found and fixed, with a test for each. A label with an empty value threw, which the service would have answered with a 500; a document approved once could be set back to `approved` with nobody approving; a header written in flow style, or with its lines indented, threw; a header of 9,300 aliases took 2.0 s and one of 32,700 malformed lines 5.4 s, both inside the limit of 64 KiB and now answered in 250 ms or less. Six smaller ones are fixed too: an id with a fragment was read as a path, a tag on a key was taken, a whole number beyond 2^53 and a key that is not text were taken under `x_`, a key of one letter got a suggestion, and a lone carriage return on a later line was reported in the words of the library. After the fixes, 180,000 mutated headers and 54,000 sent as JSON produced no throw. 337 tests in the module; lint, types and the 522 tests of the tree pass.
  Reviewed once more on 2026-11-29, while R1.3 was reviewed: the schemas of the header refused no key called `__proto__`, which Zod leaves out of an object without a word, so a header was accepted at its top, in a block and in a link without the key. Refused now, with a test for a header sent as JSON and one for a header in a file (architecture.md, D-05).
  Reviewed a third time on 2026-11-29, while R1.4 was reviewed: the module accepted a null character and half of a surrogate pair in any text, since neither Zod nor the reader of YAML refuses them. PostgreSQL refuses the first, so the first write of a document holding one was a 500. Both are refused now, wherever a header holds text, with a test for a header in a file and one for a header sent as JSON (architecture.md, D-05).
- [x] **R1.3 Collections.**
  Done when an archived collection rejects a new document and a header naming an unknown collection is refused. Built on 2026-11-29. Both are checked against a real PostgreSQL, through the header module and the index of the service: a header that names a collection that does not exist is refused at the field that names it, in its own `collection` field and in a field of its block, and the same header is accepted once the collection exists; an archived collection rejects a new document at the line of its `collection`, and does not reject a document that exists already. No route writes a document until R1.4, so no request reaches that refusal yet: R1.4 wires the module to its routes and repeats the check over HTTP. Built: the `collections` table and its migration; `GET/POST /v1/collections` and `GET/PATCH/DELETE /v1/collections/{kind}/{slug}`, where `DELETE` archives and a slug is never reused, not even after an archive; an audit event for every write; the page `docs/guide/collections.md`, 11 requests and one command, checked with the code; every operation of the reference with its examples. 61 new tests, 602 in the tree. Pushed as `1265a16`.
  Reviewed on 2026-11-29 against `1265a16`: four defects found and fixed, with a test for each. An emoji, or any character outside the Basic Multilingual Plane, was refused in a name and in a description as "half of a surrogate pair"; a label key called `__proto__` was dropped in silence, so that a patch which sent it cleared every label, and the header module accepted the same key; the audit event of a patch named the value from before another write that landed between its reading and its writing; the order of the list depended on the collation of the database, where architecture.md said it did not. Three smaller ones are fixed too: the reference and the guide said that any field can be set to `null`, where three can, and the guide showed no request that clears a field; a unit test asserted something that was true whatever the service did; and this file and plan.md said the slice was not committed. Outside R1.3, in a file of R0: the first request of the S3 contract test, to a store that has only just started while four databases start with it, was given 30 s, having taken more than the 5 s of a test in one run of four of the whole suite. After the fixes, 5,500 random requests and 15 pathological ones to the routes gave no answer of 500 and no warning; 7 tests are new and one tightened, 609 in the tree; lint, types and the tests of the tree pass.
- [x] **R1.4 Documents: create, read, resolve.** The indexing job is committed in the same transaction as the version.
  Done when the content route returns the stored bytes unchanged, and a path already taken answers `409`; a document created in an archived collection is refused over HTTP, as the header module refuses it.
  Built on 2026-11-29. All three are checked over HTTP against a real PostgreSQL and a real object store: the content route answers with the bytes the store holds under the checksum of the document, byte for byte, for a file with a byte order mark, Windows line endings and a character outside the Basic Multilingual Plane, and for one sent as multipart whose body holds bytes that are not UTF-8; a path already taken answers `409`, and of eight writers of one path at once one creates the document while seven get the `409`; a document in an archived collection is refused with the `422` of the header module, at the line of its `collection` field. Built: the tables `documents`, `document_versions`, `document_aliases` and `jobs`, with the migration `0003_documents.sql`; `src/domain/documents.ts`, with the path of a document, the types of its file and the schemas of the requests and answers; `src/services/document/service.ts`, the first caller of the header module, which asks its two questions inside the transaction of the write, under a share lock on the row of the collection that an archive in progress and a creation in flight both wait for (checked both ways); `POST /v1/documents`, as JSON and as multipart; `GET /v1/documents/{id}`; `GET /v1/documents/{id}/content`; `GET /v1/resolve`; the limit of a request body that D-02 had promised; the page `docs/guide/documents.md`, checked with the code; every operation of the reference with its examples, the header of a document described as the six headers of the module. 90 new tests, 699 in the tree; lint, types and the tests of the tree pass, and the whole gate passes in a clean copy, with 99.87 % of the functions and 99.63 % of the lines covered. The first run of its integration tests against PostgreSQL found a defect of the slice itself, a query about the references of a header that threw, which the stand-in of the unit tests could not see; it is fixed and held by a test. No dependency was added. Pushed as `d8d301d`.
  Checked afterwards in the container stack, over a real socket: the third migration applied to the database that the local volumes held, and every route answered as the integration tests say, the two limits of a request body included. The page of the reference shows the four operations, with the multipart form of the creation as a choice of media type (architecture.md, section 14). The local volumes keep an archived collection named `r14-live` with three documents, and two clients named `r14-*`.
  Reviewed on 2026-11-29 against `d8d301d`: four defects found and fixed, with a test for each. A null character in a header, in a field or in a reference, and a null character or half of a surrogate pair in a header sent as JSON, reached PostgreSQL, which refuses them, and the write was a 500; `GET /v1/resolve?reference=%00` was a 500 too. The header module refuses such text now, wherever a header holds it (R1.2), and the route refuses it in a reference. A file sent as JSON with half of a surrogate pair in its body was stored with another character in its place and answered with a 201: it is a 400 now. `/v1/resolve` answered 404 for a reference with a `#fragment` that the header module resolves: the fragment is left out now. Every read of a document asked for its former paths by a column without an index, which scanned the whole table: 2.2 ms a read with 100,000 former paths in the table and 0.16 ms with the index, which the fifth migration adds. Three smaller ones are fixed too: `Multipart/Form-Data` and `Application/JSON` were answered with a 415, although RFC 9110 makes the names of media types case-insensitive (the flag stands on the middleware of the routes of R1.1 too); the page of the guide said that a header naming a collection that does not exist is refused and showed no such request, and it had none for a reference with a fragment (it has both now: 13 requests and one command); and this file and plan.md said the slice was not committed, while a blank line in architecture.md cut the rows of R1.4 off from the table of the verification log. Left as they are and written down (architecture.md, section 9.2 and 13.2): a header of 4,700 references takes 0.9 s on a local database, one question to the store for each; and a write that outlives the timeout of its request can be committed after the 503. After the fixes, 13 tests are new and 3 extended, 712 in the tree; lint, types and the tests of the tree pass, and the whole gate passes in a clean copy. Checked again in the container stack, over a real socket: the fifth migration applied to the database that the local volumes held, and every fix answers as its test says (architecture.md, section 14). The local volumes keep a collection named `r14-review` with three documents of the check.
- [x] **R1.5 Versions.** Replace with `If-Match`, no new version for identical content, list, read, revert, header patch, approval by people only.
  R1.4 left three things for it, and all three are built (architecture.md, D-05 and section 9.2): the service compares what a write sends with the stored version before it calls the header module; an update keeps the authors a document was given and adds whoever writes, where before the authors became the last writer alone; and a service client that sends `status: approved` gets a `403` with an audit event on every write, where before a creation answered the `422` of the module. The review of R1.4 left a fourth, which is still the product owner's to weigh (plan.md, decision 19): to ask the store once for all the references of a header, or to put a limit on the lists of references, since a header of 4,700 references takes 0.9 s to write on a local database.
  Done when a service client that sends `status: approved` gets `403` and an audit event; a stale `If-Match` gets `412`; identical content creates no version.
  Built on 2026-11-29. All three are checked over HTTP against a real PostgreSQL and a real object store: a service client that sends `status: approved` gets a `403` on a creation, on a replacement, on a change of the header and on a revert to a version that says approved, each with an event `document.approval_refused` naming who tried and how, and nothing is written; a stale `If-Match` gets a `412` on a replacement, on a change of the header and on a revert, with the current revision in the detail, and nothing is written, and of two writes sent at once with one `If-Match` one lands and the other is refused; the stored file sent back, the source of a pipeline without the lines the service stamps, a change of the header that changes nothing and a revert to the current version leave the document at its revision, with no version, job or event. Built: `PUT /v1/documents/{id}/content`, as JSON or as multipart, which reads the type of a file that is not text from its bytes again; `PATCH /v1/documents/{id}`, a JSON merge patch of the header, which rewrites only the lines of the changed fields in the file of a Markdown document and leaves the text untouched byte for byte; `GET /v1/documents/{id}/versions`, a page at a time behind a cursor; `GET …/versions/{n}` and `GET …/versions/{n}/content`; `POST /v1/documents/{id}/revert`, for a document whose file is Markdown and for one whose file holds no header; the row of a document locked for each of its writes, so that a write that arrives while another holds it waits and then checks the revision it expects; the page `docs/guide/versions.md`, 13 requests and one command, checked with the code; every operation of the reference with its examples, which a test holds to what the header module writes for the four revisions of the document of the examples. 102 new tests, 814 in the tree; lint, types and the tests of the tree pass, and the whole gate passes in a clean copy, with 99.81 % of the functions and 99.61 % of the lines covered. No dependency was added, and no migration: the table of versions had the column of the change note since R1.4.
  The first run of its integration tests against the stores found two defects of the slice itself, each fixed and held by a test: the type of a file's bytes was not read again on a replacement, so a PNG could have replaced a PDF; and a change of the header wrote the empty defaults of a block into the file, where a header never writes a default. Looking at the page of the reference in a browser found a third: the description of the `If-Match` header showed `"-r"`, since the page renders a description as Markdown and took `<id>` and `<revision>` for tags; the ETag is set in code there now.
  Checked in the container stack afterwards, over a real socket: 26 requests, none answered with a 500, and the API logged no error. The local volumes keep a document `applications/checkout/prd/r15-live.md` at its fifth revision, approved by `alice`, and a client named `r15-live`, revoked.
  Reviewed on 2026-11-29 against `69d13c0`: three defects and four smaller ones found and fixed, with a test for each. A file whose header is one collection in braces was answered as changing nothing when its title, or a tag on the line of the fields the service owns, changed: 200 at the same revision, and the change was dropped; two such files are the same only when their bytes are now. A patch that set a field to `null` wrote the default of the field into the file, so that a summary taken out stopped following the body; the field leaves the file now. A revision of 2^31 or more was a 500 on a read of a version, on a revert and in a cursor, since Zod stops at 2^53 − 1 where the store keeps 32 bits, and the reference showed the larger bound; it is a 400 now. Smaller: a replacement whose Markdown could not be read was answered as a header sent empty, where a creation of the same file names the fault and its line; a write that changes nothing answered without the warnings of its header when the file carried none of the lines the service stamps; a revert of a version in braces was refused as `is empty`, and is refused now in so many words, while a revert to the current version changes nothing whatever the header; and this file and plan.md said the slice was not committed. Two limits are written down and held by a test (architecture.md, section 9.2): a version whose header is in braces cannot be written again, since the fields the service stamps can neither be left out of that header nor set anew in it; and a field the file already writes with the value its default gives is not taken out, since nothing would change. After the fixes, 730 random requests to the six routes of the slice gave no answer of 500 and no throw; 7 tests are new and 4 extended, 821 in the tree; lint, types and the tests of the tree pass, and the whole gate passes in a clean copy. Checked again in the container stack, over a real socket: 38 requests in two scripts, each fix answered as its test says, and the API logged no error (architecture.md, section 14). The local volumes keep nine documents of the check under `applications/checkout/prd/`, named `r15-review-*`.
- [ ] **R1.6 Move and rename, soft delete, restore.**
  R1.4 left two things for it: the former paths of a document are written here (the table exists, and a reference already resolves through it), and what becomes of a former path when another document takes it is decided here.
  Done when the old path resolves to the same id; a deleted document leaves lists at once and is restored within retention; a document moved into an archived collection is refused, as one created there is.
- [ ] **R1.7 Listing.** Filters, sorting, cursor pagination, counts, deleted documents for administrators, the folders of a collection, and the index that serves them (architecture.md, section 9). The indexes on `tags` and `labels` of the table of documents come with it.
  Done when a paged walk neither repeats nor skips a document while documents are being updated; the folders under a prefix come back one level at a time, each with the number of live documents under it, and a deleted document is not counted; with sequential scans disabled, the plan of the folders query shows an index condition on `path`.
- [ ] **R1.8 Markdown pipeline.** Outline, references, chunks with their search vector.
  Done when links inside fenced code are ignored, and reference-style definitions and links in raw HTML are found.
- [ ] **R1.9 Queue and worker.** Retries, backoff, dead jobs, per-document index state, queue lag in `/readyz`.
  The queue exists since R1.4: every creation of a document commits a job of type `index`, which stays `pending` until the worker exists.
  Done when a worker killed mid-job ends with the job retried and `indexed`; a job that fails five times is `dead` with its last error.
- [ ] **R1.10 Keyword search.**
  Done when a 50 KB document is findable within 10 s of the acknowledged write, at p95.
- [ ] **R1.11 Link rewriting on read, and the links of a document.**
  Done when the default response is byte-identical to the stored content, and `links=resolved` changes only the URL ranges.
- [ ] **R1.12 Assets.**
  The limit of a request body follows from the limit of a document alone since R1.4; it has to follow from the limit of an asset too, and from several in one request.
  Done when an executable and an HTML file are refused, and an SVG is served as an attachment with the sandboxing policy; the versions of an asset are listed and an old one downloads; an administrator lists a deleted asset and restores it, and the restore gets `409` once a live asset has the name.
- [ ] **R1.13 Templates, and the audit query.**
  Done when each of the six templates validates against its own schema, and the audit route answers by document, by client and by time range.
- [ ] **R1.14 Seed and measure.**
  Done when the p95 of listing (documents and folders), keyword search and indexing lag are recorded on 100,000 documents and meet NFR-2 and NFR-3.

## R1 — Store, portal track

- [x] **P0 Frontend stack chosen.** Bun, React and Mantine, on 2026-11-29.
- [ ] **P1 `packages/schemas`.**
  Done when a header accepted by the portal is accepted by the API, and one refused by either is refused by both.
- [ ] **P2 The API side of the portal.** `PORTAL_ENABLED`, `PORTAL_API_BASE_URL`, serving the files, `config.json`, the reserved paths, the build stage, and `bun run dev` starting the portal's dev server when the switch is on.
  Done when, with the switch off, `/` answers `404` and every API route is unchanged; with it on, `/` answers the portal and `/v1`, `/docs`, `/mcp`, `/healthz` and `/readyz` stay API routes; `config.json` carries the configured backend address; and one image serves a deployment with the portal and one without.
- [ ] **P3 `web/` scaffold.** Build, frame with its link to the user manual, one API client, the sign-in page, routing.
  Done when a person can sign in, `GET /v1/whoami` answers for them, signing out clears the credentials, and the link of the frame opens the manual where R1.D1 put it.
- [ ] **P4 Screens: Home, Collection, Document (Read).**
- [ ] **P5 Screens: Document (Edit, Header, Versions, Assets, Activity), New document.**
  Before it, the editor libraries of ui.md 13.2 are tried in a scratch project: the editor, the renderer, the code highlighter, the diagrams and the difference view.
- [ ] **P6 Screens: Admin (Collections, Clients, deleted documents).**

  P4 to P6 are each done when every state of ui.md section 8 is covered by a component test for that screen.

- [ ] **P7 End-to-end.**
  Done when the main flows pass against the Compose `app` profile: sign in, create, edit, approve, delete, restore.

## R1 — documentation

Each slice that adds a route or a screen writes its page in the same change (plan.md, section 2).

- [x] **R1.D1 The home of the documentation.** Where the user manual and the developer guide live, how they are read, and their checks in CI. The README links to the three documents.
  Done when the checks pass on the seven operations of today, each with an example, and fail on a broken link, on an example whose answer changed, and on an operation without a summary, a description or an example. Built on 2026-11-29 on the proposal of plan.md decision 11: the guide in `docs/guide/`, the manual in `docs/manual/`, both read on GitHub. All of it checked by tests: each of the seven operations has a summary, a description and an example, and the service answers with the shape of each; the check names an operation without any of them; every link of the README and of `docs/` resolves, and the check says where a broken one is; the quick start, 7 requests and 2 scripts, gets the answers it shows from the service and from a real PostgreSQL, and the check fails on an answer that changed. 52 tests.
  Reviewed on 2026-11-29, and fixed on the word of the product owner (the open item in Now): the quick start and the README gave the account entry without the single quotes it needs; the check of the guide passed over blocks it could not read, and the check of the links did not look at four forms of link; the reference took an empty example for one and asked for none of a parameter; `/docs` opened on localhost with an advertisement of Scalar; and two documents said 8 requests where there are 7.
- [ ] **R1.D2 The API reference of R1.** Every error an operation can give, the operations grouped by area, and an introduction: credentials, scopes, errors, concurrency, pagination.
  Done when `/docs` shows every route of R1 under its area, with the errors it can give, and the introduction covers the five conventions.
- [ ] **R1.D3 The developer guide of R1.** Quick start, credentials and scopes, the header, documents, versions and concurrency, listing and search, assets, errors, a typed client generated from the OpenAPI document.
  Done when every request in the guide is sent by a test and gets the answer the guide shows, and a coding agent that has not seen the code integrates a sample application from the guide alone.
- [ ] **R1.D4 The user manual of R1.** Signing in, finding and reading, writing a document and its header, versions, assets, approving, collections, clients, deleted documents.
  Done when a person who did not build the portal signs in, creates, edits, approves, deletes and restores a document with the manual alone.

## R1 — outside the slices

- [ ] **A shared deployment on EC2.**
  Done when a deployment that is not a laptop answers `/readyz` with 200, and the S3 contract test has run against its bucket.

R1 is done when every requirement marked R1 in prd.md has an integration test, the checks above pass, and the user manual, the developer guide and the API reference cover everything R1 ships.

## R2 — Retrieve, API track

- [ ] **R2.0 A real call to Bedrock.**
  Done when 512 normalised dimensions come back from the real service; latency and the requests-per-minute limit are recorded in architecture.md.
- [ ] **R2.1 Index profiles and the `Embedder` interface.**
  Done when both implementations give the dimensions of the profile, and the rate limiter never exceeds `BEDROCK_MAX_RPM`.
- [ ] **R2.2 Vectors in the indexer.**
  Done when a re-indexed document leaves no vector of its previous revision.
- [ ] **R2.3 Semantic search.**
  Done when a filter that matches few documents still returns every match.
- [ ] **R2.4 Hybrid search.**
  Done when hybrid search is at p95 below 600 ms on the seeded corpus, and returns one result per document with its best sections.
- [ ] **R2.5 Facets, relation filters, a filter for every header field, collection counts, text search by `language`.**
- [ ] **R2.6 Outline and sections.**
- [ ] **R2.7 Backlinks and issues.**
  Done when deleting a document marks the links to it as broken in the documents that refer to it.
- [ ] **R2.8 Text assets indexed.**
  Done when text that occurs only inside a text asset is found.
- [ ] **R2.9 Jobs, reindex, change of model.**
  Done when reindexing twice leaves the same state, and two index profiles coexist with an atomic switch.
- [ ] **R2.10 Garbage collection.**
  R1.4 left two things for it: the blob that a creation leaves in the store when it loses the race for a path, and what a purge past retention does with the audit events of a document, which the foreign key of `audit_events.document_id` keeps while the row of the document is there.
  Done when a blob that any version references is never collected, and a purged one is.
- [ ] **R2.11 Diff between two versions.**
- [ ] **R2.12 Rate limit per token.**
  Done when a client over its limit gets `429` with `Retry-After`.
- [ ] **R2.13 MCP read tools and resources.**
  Done when the `tools/list` snapshot passes, every tool enforces its scope, and no response exceeds its bound.
- [ ] **R2.14 Metrics and traces.**
- [ ] **R2.15 The portal hosted on its own.**
  Done when a portal served from S3 behind CloudFront works against an API on EC2, and an origin not in `PORTAL_ORIGINS` is refused.

## R2 — Retrieve, portal track

- [ ] **R2.P** Search with Hybrid and Semantic, Links and issues, index state, facets, revision diff, Admin (Jobs, Search index, Storage, Audit log).

## R2 — documentation

- [ ] **R2.D Documentation of R2.**
  Done when every route, tool and screen of R2 has its page in the reference, the guide or the manual, and every example is sent by a test.

## R2 — outside the slices

- [ ] **AWS preparations.** Model access, IAM permission, credentials, quota.
- [ ] **The golden query set**, collected during the pilot of search.
- [ ] **The search quality baseline** measured on it (nDCG@10).

R2 is done when every requirement marked R2 has an integration test, the checks above pass, and the user manual, the developer guide and the API reference cover what R2 adds.

## R3 — Connect

- [ ] **R3.1 Idempotent create.**
  Done when a request sent twice with the same `Idempotency-Key` creates one document.
- [ ] **R3.2 Batch upsert.** A result per item.
- [ ] **R3.3 Import of a folder or a zip, and the status of a job.**
  Done when a report exists per file, and an archive cannot write outside its place.
- [ ] **R3.4 Presigned upload and download URLs.**
- [ ] **R3.5 MCP write tools.**
  Done when every tool enforces its scope, and `status: approved` is refused with an explanation.
- [ ] **R3.6 Subscriptions to document changes.** How they work is a decision still open (plan.md, decision 5).
- [ ] **R3.7 The search evaluation in CI.**
  Done when nDCG@10 and the zero-result rate are reported by CI.
- [ ] **R3.P** Portal screens: Import with its report, subscriptions.
- [ ] **R3.D Documentation of R3.**
  Done when no route, tool or screen of v1 is without its page in the reference, the guide or the manual.

R3 is done when every requirement marked R3 has an integration test, the checks above pass, and the three documents are complete for v1. Version 1 is complete then.
