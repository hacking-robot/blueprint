---
schema_version: 1
title: "Blueprint — Product Requirements Document"
type: prd
status: approved
collection: applications/blueprint
owners: [blueprint]
authors: [david]
created: 2026-11-29
updated: 2026-12-05
revision: 14
approved_by: david
approved_at: 2026-11-29
tags: [prd, blueprint, rest, mcp, search, markdown, portal, documentation]
classification: internal
milestone: "v1"
summary: >-
  Requirements for Blueprint, a product whose REST + MCP API and whose web portal
  for people store, version, index and search R&D documents (PRDs, architecture
  documents, ADRs, infrastructure docs) and the files they reference, each
  carrying a validated metadata header, for use by applications, agents and people.
  It also requires a user manual for the portal, a developer guide for those who
  integrate it, and an API reference for every operation.
prd:
  priority: P1
---

# Blueprint — Product Requirements Document

> The product is named **Blueprint** (product owner, 2026-11-29). The header above uses the format this document specifies (section 7); `id` is absent because the service stamps it on first save.

## 1. Summary

Blueprint is one product in two parts: an API, a REST service with an MCP endpoint, and a portal, a web application for people. The two are kept apart in the code, so the API is complete on its own and a setting switches the portal on. Blueprint lets external applications, AI agents and people create, read, version, list and search R&D documentation: PRDs, architecture documents, ADRs, RFCs, runbooks and infrastructure documents, written mainly in Markdown, together with any files those documents reference or that are uploaded next to them (images, diagrams, PDFs, other text documents).

Every file in the store is either a **document** or an **asset**. Documents carry a **validated metadata header** that captures the PRD and architecture information needed to list and filter the corpus by initiative, application and infrastructure context. Assets are files attached to a document, such as an image referenced from Markdown.

Documents are searchable by keyword and by meaning. PostgreSQL holds metadata, versions, the full-text index and vectors; S3-compatible object storage holds file content. The references between documents, links in their bodies and document references in their headers, are kept as a graph that is read from either end.

The portal can be served by the API, on the same server, or hosted on its own as static files, for example in an S3 bucket behind CloudFront. A second setting tells a portal hosted elsewhere where the API is. The portal's requirements are in section 8.14; its design is in [ui.md](ui.md).

Blueprint comes with documentation for each of its users: a **user manual** for the people who use the portal, a **developer guide** for those who build an application, a pipeline or an agent on the API or on MCP, and an **API reference** for every operation. Their requirements are in section 8.15.

## 2. Problem and motivation

- R&D documentation is spread across repositories, wikis and file shares with inconsistent or missing metadata. Questions that should take seconds have no reliable answer: *Which PRDs are approved for initiative X? Which architecture covers application Y? Which decisions are in force? Which documents link to a file that no longer exists?*
- External applications and AI agents have no programmatic way to consult or maintain this knowledge, so they scrape file shares or keep private copies.
- Markdown is the common language of LLM tooling, but relative links to images and sibling documents break as soon as files are served through an API.
- When metadata exists it is free-form, so it cannot drive listing, filtering or search without per-document parsing.

### Assumptions to validate with a pilot

- A1. Most R&D documents are, or can be, Markdown authored by people or agents.
- A2. The corpus stays in the low hundreds of thousands of documents.

Confirmed by the product owner on 2026-11-29: the corpus is English-only in v1, and collections are flat (no collection contains another).

## 3. Goals and non-goals

### Goals

- G1. **One API** to create, read, update, version and delete R&D documents and their files.
- G2. **A clear, validated header on every document**, carrying the PRD and architecture information that makes the corpus listable and filterable.
- G3. **List and filter** by collection, type, status, owner, tags and relations to initiatives, applications and infrastructure.
- G4. **Search** by keyword and by meaning, and a combined mode that works for both identifiers ("PAY-142", "outbox") and intent ("how do we avoid double charging?").
- G5. **Link integrity**: resolve relative links and assets, report broken references, expose backlinks.
- G6. **Agent access** through MCP with the same data, auth and rules as REST.
- G7. **History and traceability**: immutable versions, who changed what and when.
- G8. **Runs locally with open components** and deploys on managed PostgreSQL and S3 without code changes.
- G9. **Two parts that run apart.** The API is complete on its own. The portal is switched on by a setting, can point at an API running elsewhere, and can be hosted as static files.
- G10. **A document for each user.** People learn the portal from a manual, developers integrate from a guide, and every operation is in a reference that cannot fall behind the code.
- G11. **The graph of documents.** Every reference between two documents, a link in a body or a document reference in a header, is kept with the document it names, can be read from either end, and shows which documents a change touches.

### Non-goals

- Pages rendered by the API. The portal is a separate application built on the API; its design is in [ui.md](ui.md). When the portal is switched on, the API hands out the portal's files and does nothing else for it.
- Server-side HTML rendering in v1. Clients and MCP clients render Markdown themselves.
- Replacing git: versions are linear, with no branches or merges.
- A general enterprise document management system (e-signatures, retention schedules, legal holds).
- Multi-tenant SaaS. One organisation per deployment.
- Answer generation ("chat with your docs"). The service retrieves documents; generation happens in the client.
- Evaluating content. No MDX/JSX execution, no HTML sanitising, no fetching of external links.
- A graph of code. Blueprint holds documents, not source. Call chains and contracts between services are read from repositories by a code-intelligence tool, which an agent can use beside Blueprint, each through its own MCP server. A document names its repository in `links` (section 7.3).

## 4. Users and roles

| User | What they need |
|---|---|
| **AI agent / orchestrator** (via MCP or REST) | Stable IDs, idempotent creates, precise validation errors, bounded responses, search by meaning, documents with working links. Cannot approve documents |
| **Blueprint portal** (the browser application for people) | Listing with filters and facets, metadata, resolved asset URLs, history, approving documents |
| **CI and automation pipelines** | Upsert by path, concurrency control, narrow-scoped tokens, bulk import |
| **RAG and search consumers** | Hybrid search with filters, section-level hits, snippets |
| **Developer** (of an application, a pipeline, a search consumer or an agent) | A quick start to a first call, a reference for every operation and tool, examples that run, errors that say what to do |
| **Author** (PM, engineer, architect) | Simple authoring rules, templates, useful feedback on a bad header |
| **Reviewer / approver** (R&D lead, architecture board) | Approving documents (humans only), history, audit trail |
| **Platform operator** | Health, indexing lag, safe reindex, model changes |
| **Auditor** | Who approved what and when; content of a document at a given date |

## 5. Use cases

| ID | Use case | Primary user | Release |
|---|---|---|---|
| UC-01 | Create a Markdown document with a header | Agent, CI, author | R1 |
| UC-02 | Read a document's metadata and content, with links resolved to API URLs | Person, agent | R1 |
| UC-03 | Update content, browse history, revert to an older version | Author | R1 |
| UC-04 | Change status, owners or tags without resending the body | Author, reviewer | R1 |
| UC-05 | Upload an image or PDF next to a document and reference it | Author | R1 |
| UC-06 | Upload a non-Markdown document (PDF, text) with metadata | CI, author | R1 |
| UC-07 | List PRDs of an initiative, architecture docs of an application, runbooks of a platform | All | R1 |
| UC-08 | Keyword search with phrases and exclusions | All | R1 |
| UC-09 | Semantic search ("how do we handle idempotency?") | Agent, person | R2 |
| UC-10 | Hybrid search restricted to approved documents of an application | All | R2 |
| UC-11 | Find backlinks and broken references | Author, agent | R2 |
| UC-12 | An agent discovers the store through MCP and calls its tools | Agent | R2 |
| UC-13 | Bulk import an existing folder or zip | Operator | R3 |
| UC-14 | Audit a document's status history and content at a date | Auditor | R1 |
| UC-15 | Manage initiative, application and infrastructure collections | Operator | R1 |
| UC-16 | Reindex after an embedding model change; monitor indexing lag | Operator | R2 |
| UC-17 | Integrate Blueprint into an application, a pipeline or an agent, working from the developer guide and the API reference | Developer | R1 |
| UC-18 | Learn the portal from its user manual | Author, reviewer, operator | R1 |
| UC-19 | From one document, see the documents it refers to and those that refer to it, by a link or by a header reference, and which documents a change to it touches | Author, agent | R2 |

## 6. Core concepts

| Concept | Definition | Invariants |
|---|---|---|
| **Collection** | A context of kind `initiative`, `application` or `infrastructure`, addressed as `<segment>/<slug>`. The segment is fixed per kind: `initiatives/`, `applications/`, `infrastructure/` (for example `applications/checkout`). Documents live in exactly one collection. Collections are flat: none contains another. | Slug unique per kind; never reused |
| **Document** | A versioned file with a header. Either Markdown (header embedded as YAML frontmatter) or another allowed file type (header stored by the service). | Has one immutable `id` (UUIDv7) and one mutable `path` |
| **Path** | Human-readable location `<kind>/<collection-slug>/…/file.ext`, unique among live documents. `…` stands for folders, nested to any depth. | Renaming keeps the `id`; old paths become aliases |
| **Header** | Authored metadata (title, type, status, owners, tags, relations…) plus service-maintained fields. See section 7. | Validated on every write |
| **Version** | An immutable snapshot of a document's bytes and header, created by every write. | Numbered from 1, never overwritten |
| **Asset** | A file attached to a document (image, diagram, PDF…), addressed by name inside the document. | Name unique per document; replaceable, versioned |
| **Section / chunk** | A heading-delimited part of a Markdown document, used for search and retrieval. | Derived data; rebuilt on every version |
| **Document graph** | The documents of the store and the references between them: links in the bodies of Markdown documents and document references in the headers. The relations of a document to collections are not part of it: they are read from its header and filtered in listing (FR-L2). | Derived data; rebuilt on every version; only the current version is read |
| **Index profile** | The embedding model and chunking settings used to build the vector index. | Changing it requires a full reindex |

Two rules follow from this model:

- **Every file is a document or an asset.** A PDF uploaded on its own is a document with a header. A PNG referenced by a Markdown document is an asset of that document.
- **The header is logically part of the document, not of the file format.** Markdown embeds it as frontmatter so the file stays useful on its own; other formats supply it in the create request and the service stores it.

## 7. The document header

### 7.1 What research established

Header conventions were surveyed across PRD templates, architecture standards, decision and proposal processes, static-site generators and catalog models. The findings that shaped the design:

1. **There is no standard status vocabulary.** PEP, Kubernetes KEP, Rust RFC, Oxide RFD, MADR and IETF each define their own. All share one shape: draft → review → accepted → implemented or final → deprecated or superseded, with rejected, withdrawn and deferred as exits.
2. **Approval and delivery are separate axes in every mature process.** PEP distinguishes `Accepted` from `Final`, KEP `implementable` from `implemented`, Rust `active` from `complete`. A single status field cannot express both.
3. **ADR metadata has a de-facto standard**, MADR 4.0.0: `status`, `date`, `decision-makers`, `consulted`, `informed`, with status values proposed, accepted, rejected, deprecated, superseded.
4. **Architecture coverage is described by abstraction level and viewpoint.** The C4 model names context, container and component levels (it discourages the code level for long-lived documentation). arc42 and ISO/IEC/IEEE 42010:2022 organise architecture description by views that address stakeholder concerns.
5. **Catalog semantics are settled by Backstage**: an immutable name unique per kind, a required owner, `labels` as key/value pairs and `tags` as single values, `links` to external systems, and named relations such as `partOf` and `dependsOn`.
6. **Schema-validated frontmatter has a proven precedent** in Astro content collections, which validate each collection with a Zod schema.
7. **Governance metadata recurs across sources**: reviewers and approvers (KEP), a stable ID that survives renames and a freshness date (Microsoft Learn), supersedes and superseded-by (PEP, RFC `Obsoletes`, MADR), UUIDv7 for sortable IDs (RFC 9562), and the four classification tiers public, internal, confidential, restricted.
8. **Goals, non-goals, metrics, options and acceptance criteria belong in the body.** Every template surveyed puts them in sections, not in metadata.

Sources are listed in Appendix B.

### 7.2 Design principles

- **Header for classification and relations, body for content.** A field is in the header only if it is used to find, filter, relate or govern the document.
- **One casing: `snake_case`.** Precedents disagree (snake_case in site generators, kebab-case in MADR and KEP, camelCase in Backstage). One is enforced.
- **Strict by default, extensible on purpose.** Unknown keys are rejected with a precise error. Keys prefixed `x_` pass through unchanged.
- **Authored fields and service fields are separated.** The service owns four fields and stamps them into the file; everything else is authored.
- **Validate on write, report precisely.** Errors name the field and its position in the file.

### 7.3 Common fields (all document types)

| Field | Type | Required | Set by | Rules |
|---|---|---|---|---|
| `schema_version` | integer | no (default `1`) | author | Header schema major version |
| `title` | string, 1–300 chars | **yes** | author | Display title |
| `type` | enum | **yes** | author | `prd`, `architecture`, `adr`, `rfc`, `runbook`, `guide` |
| `collection` | `<segment>/<slug>`, where the segment is `initiatives/`, `applications/` or `infrastructure/` | **yes** (may come from the request path instead) | author | Must exist |
| `summary` | string, ≤ 500 chars | no | author | Used in lists and search results. Derived from the first paragraph when absent |
| `status` | enum | no (default `draft`) | author | Approval axis. See 7.5 |
| `stage` | enum | no | author | Delivery axis. See 7.5 |
| `owners` | list of slugs, 1–10 | **yes** | author | Accountable teams or people |
| `authors` | list of slugs | no | author, service | The service appends the acting principal when absent |
| `reviewers` | list of slugs | no | author | Requested reviewers |
| `tags` | list of strings, ≤ 30 | no | author | Each matches `^[a-z0-9][a-z0-9:+#-]*$`, ≤ 63 chars |
| `labels` | map of string to string | no | author | Key/value pairs following Kubernetes label syntax |
| `classification` | enum | no (default: collection default, then `internal`) | author | `public`, `internal`, `confidential`, `restricted` |
| `language` | BCP 47 tag | no (default `en`) | author | Selects text-search configuration |
| `milestone` | string, ≤ 100 chars | no | author | Target release or milestone |
| `links` | list of `{url, title?, type?}` | no | author | `type` ∈ `repo`, `issue`, `pr`, `dashboard`, `wiki`, `other` |
| `related` | list of document references | no | author | ids or paths |
| `supersedes` | list of document references | no | author | Documents this one replaces |
| `superseded_by` | document reference | no | author | **Required when `status` is `superseded`** |
| `aliases` | list of paths | no | service | Former paths, kept after a rename |
| `id` | UUIDv7 | stamped | **service** | Immutable, never reused. Optional on create |
| `created` | date | stamped | **service** | `YYYY-MM-DD` |
| `updated` | date-time | stamped | **service** | ISO 8601, UTC |
| `revision` | integer ≥ 1 | stamped | **service** | Equals the current version number |
| `approved_by` | slug | stamped once approved | **service** | The human user who most recently set `status: approved` |
| `approved_at` | date-time | stamped once approved | **service** | ISO 8601, UTC |
| `x_*` | any | no | author | Extension namespace: preserved, not validated, not indexed |

A **document reference** is a document id, an absolute path (`/applications/checkout/architecture.md`) or a path relative to the referring document.

### 7.4 Type blocks

A document has exactly one type block, named after its `type`. The block holds the relations that make the document findable from the initiative, application or infrastructure side.

| Type | Block fields |
|---|---|
| `prd` | `priority` (`P0`–`P3`), `initiative` (collection ref), `applications` (list), `infrastructure` (list), `stakeholders` (list of slugs) |
| `architecture` | `level` (`context`, `container`, `component`), `views` (list of viewpoints, e.g. `container`, `runtime`, `deployment`, `data`, `security`), `applications` (list), `infrastructure` (list), `initiatives` (list), `decisions` (list of ADR references), `quality_attributes` (list) |
| `adr` | `date`, `decision_makers` (list), `consulted` (list), `informed` (list). Field names follow MADR 4.0.0 |
| `rfc` | `start_date`, `discussion` (URL) |
| `runbook` | `applications` (list), `infrastructure` (list) |
| `guide` | `applies_to` (list of collection refs) |

### 7.5 Lifecycle

**`status`** answers *is this document approved?*

| Value | Meaning |
|---|---|
| `draft` | Being written, not submitted |
| `in-review` | Submitted for review |
| `approved` | Accepted by the accountable owners; the version in force |
| `rejected` | Proposal not accepted (terminal) |
| `withdrawn` | Pulled back by the authors before a decision |
| `superseded` | Replaced by another document; `superseded_by` is required |
| `deprecated` | No longer applicable, kept for history, not replaced |

**`stage`** answers *is the thing it describes delivered?* It is optional and mostly used for PRDs and RFCs.

| Value | Meaning |
|---|---|
| `not-started` | Approved or drafted, no work started |
| `in-progress` | Implementation under way |
| `implemented` | Delivered |
| `deferred` | Postponed |
| `abandoned` | Stopped before delivery |

Mapping to familiar vocabularies: ADR proposed → `in-review`, accepted → `approved`; PEP `Accepted` → `approved` with `stage: not-started`, PEP `Final` → `approved` with `stage: implemented`.

The convenience filter `lifecycle=active` selects `draft`, `in-review` and `approved` documents.

v1 enforces two rules and records every status change in the audit log:

- `superseded` requires `superseded_by`.
- Only a human user may set `status` to `approved`. A human user is an account in the Basic authentication list. Service clients, which include AI agents, pipelines and every MCP client, cannot approve, even with a write token.

When a document becomes `approved`, the service records `approved_by` and `approved_at`. Confirmed by the product owner on 2026-11-29: any human who can sign in to the portal may approve. All other status changes are open to every write client, including AI agents (confirmed the same day).

Configurable approval workflows, such as a required number of reviewers, are out of scope for v1.

### 7.6 Authoring rules

These follow from how the header is parsed (YAML 1.2) and were verified against the chosen parser:

- Frontmatter starts at the first byte of the file (a UTF-8 BOM is tolerated) and is closed by a line containing `---`. Line endings may be LF or CRLF.
- Dates, and words such as `yes`, `no`, `on` and `off`, are read as strings.
- **Quote anything that must stay text.** `milestone: 1.10` is the number 1.1; write `milestone: "1.10"`.
- Duplicate keys are an error.
- The header is limited to 64 KiB. YAML anchors and aliases are allowed, with bounded expansion.
- Use a block scalar (`>-`) for multi-line summaries.

### 7.7 Examples

PRD:

```markdown
---
schema_version: 1
title: "Checkout v2: asynchronous payment reconciliation"
type: prd
status: in-review
stage: not-started
collection: applications/checkout
owners: [payments-platform]
authors: [david]
reviewers: [alice, bob]
summary: >-
  Replace the synchronous payment callback with an event-driven reconciliation
  flow so that checkout no longer blocks on gateway latency.
tags: [payments, reconciliation, async]
classification: internal
milestone: "2027-Q1"
links:
  - { url: "https://github.com/acme/checkout", title: Repository, type: repo }
  - { url: "https://jira.acme.com/browse/PAY-142", title: PAY-142, type: issue }
related:
  - /applications/checkout/architecture.md
  - /applications/checkout/adr/2026-11-12-use-outbox-for-events.md
id: 0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111   # stamped by the service
created: 2026-11-29                          # stamped by the service
updated: 2026-11-29T10:15:30Z                # stamped by the service
revision: 3                                  # stamped by the service
prd:
  priority: P1
  initiative: initiatives/psd2
  applications: [applications/checkout, applications/ledger]
  infrastructure: [infrastructure/kafka]
  stakeholders: [finance, risk]
---

# Checkout v2: asynchronous payment reconciliation

## Problem
...
## Goals and non-goals
...
```

Architecture document:

```markdown
---
schema_version: 1
title: "Checkout: container view and event flow"
type: architecture
status: approved
collection: applications/checkout
owners: [payments-platform]
authors: [david]
tags: [architecture, events]
summary: >-
  Container-level architecture of the checkout service: API, outbox relay and
  its contracts with ledger, pricing and the message bus.
classification: confidential
architecture:
  level: container
  views: [container, runtime, data, security]
  applications: [applications/checkout, applications/ledger]
  infrastructure: [infrastructure/kafka, infrastructure/aws-eu-west-1]
  initiatives: [initiatives/psd2]
  decisions:
    - /applications/checkout/adr/2026-11-12-use-outbox-for-events.md
  quality_attributes: [availability, auditability]
---

## 1. Introduction and goals
...
```

ADR (body follows MADR):

```markdown
---
schema_version: 1
title: "Use a transactional outbox for domain events"
type: adr
status: approved
collection: applications/checkout
owners: [payments-platform]
authors: [david]
tags: [messaging, reliability]
summary: >-
  Emit domain events from a transactional outbox instead of publishing inline,
  so that a database commit and the published event cannot diverge.
approved_by: alice                             # stamped by the service
approved_at: 2026-11-20T09:12:00Z              # stamped by the service
adr:
  date: 2026-11-12
  decision_makers: [david, alice]
  consulted: [bob]
  informed: [payments-platform, finance]
---

## Context and problem statement
...
## Decision outcome

Chosen option: "transactional outbox", because ...
### Consequences
- Good, because ...
- Bad, because ...
```

## 8. Functional requirements

Priorities: **R1** Store, **R2** Retrieve, **R3** Connect (together they form v1), **Later**.

### 8.1 Collections

| ID | Requirement | Priority |
|---|---|---|
| FR-C1 | Create, read, update and archive collections of kind `initiative`, `application` or `infrastructure`, with name, description, owner, default classification and labels | R1 |
| FR-C2 | An archived collection accepts no new documents; existing ones stay readable and searchable | R1 |
| FR-C3 | Listing a collection includes document counts by type and status | R2 |
| FR-C4 | Collection references in headers are validated on write; an unknown collection is rejected | R1 |

### 8.2 Documents

| ID | Requirement | Priority |
|---|---|---|
| FR-D1 | Create a Markdown document from JSON (`path`, `content`) or multipart (`file`). The path is unique among live documents; a conflict returns `409` | R1 |
| FR-D2 | Read metadata (effective header and system fields) and content (bytes exactly as stored, `text/markdown`) | R1 |
| FR-D3 | Replace content, creating a new version. The body is preserved byte for byte. `If-Match` on the current revision returns `412` on mismatch | R1 |
| FR-D4 | Change header fields without resending the body. Only the header block of the file is rewritten | R1 |
| FR-D5 | Move or rename a document. The `id` is kept and the old path becomes an alias | R1 |
| FR-D6 | Delete is a soft delete. The document leaves lists and search at once and can be restored during retention (default 30 days) | R1 |
| FR-D7 | Create a document from a non-Markdown file with its header supplied as JSON. File types follow an allowlist | R1 |
| FR-D8 | Resolve a document by id, path or alias | R1 |
| FR-D9 | Create is idempotent when an `Idempotency-Key` is supplied | R3 |
| FR-D10 | Batch upsert for pipelines, with per-item results | R3 |

### 8.3 Header

| ID | Requirement | Priority |
|---|---|---|
| FR-H1 | Parse YAML frontmatter as specified in 7.6 | R1 |
| FR-H2 | Validate against the schema. A failure returns `422` with one issue per error, each naming the field and its line and column in the file | R1 |
| FR-H3 | Apply defaults for optional fields | R1 |
| FR-H4 | Stamp `id`, `created`, `updated` and `revision`, and `approved_by` and `approved_at` once a document is approved. A submitted value for a service field that contradicts the stored one is rejected | R1 |
| FR-H5 | Return the effective header in every document response | R1 |
| FR-H6 | Require the type block that matches `type`, and reject any other type block | R1 |
| FR-H7 | Make every header field filterable in listing and search | R2 |
| FR-H8 | Reject unknown collection references. Report unknown document references as warnings on write and in the issues list | R1 |
| FR-H9 | Reject unknown keys unless prefixed `x_` | R1 |
| FR-H10 | Reject an unsupported `schema_version` major | R2 |
| FR-H11 | Serve a valid skeleton file for each type at `GET /v1/templates/{type}` | R1 |

### 8.4 Versions

| ID | Requirement | Priority |
|---|---|---|
| FR-V1 | Every content or header change creates an immutable version with number, author, time, change note, checksum and size | R1 |
| FR-V2 | List versions and read any version's metadata and content | R1 |
| FR-V3 | Revert creates a new version whose content equals an older one | R1 |
| FR-V4 | Submitting content identical to the current version creates no version | R1 |
| FR-V5 | Return a unified diff between two versions | R2 |

### 8.5 Assets

| ID | Requirement | Priority |
|---|---|---|
| FR-A1 | Upload one or more files to a document (multipart) | R1 |
| FR-A2 | Detect the type from file content and reject disallowed types (executables, HTML). Enforce size limits (default 25 MB) | R1 |
| FR-A3 | Download with the correct content type, `ETag` and cache headers. Active content is served as an attachment | R1 |
| FR-A4 | Replacing an asset creates a new asset version; older versions stay addressable. The versions of an asset can be listed, and any of them downloaded | R1 |
| FR-A5 | Deleting an asset is a soft delete: the asset leaves the lists at once and can be restored during retention, as a deleted document can (FR-D6). Restoring is refused with `409` when a live asset has taken its name. Documents referencing a deleted asset get a broken-link issue | R1 |
| FR-A6 | List a document's assets with size, type, checksum and whether the current version references them. Administrators can include the deleted ones | R1 |
| FR-A7 | Index the text of text-type assets together with the parent document | R2 |
| FR-A8 | Issue presigned upload and download URLs | R3 |

### 8.6 Listing

| ID | Requirement | Priority |
|---|---|---|
| FR-L1 | Filter by collection, type, status, stage, owner, tag, label, classification, milestone, update dates, path prefix (a folder) and a quick text match on title and summary | R1 |
| FR-L2 | Filter by related initiative, application or infrastructure (header relations) | R2 |
| FR-L3 | Sort by `updated`, `created`, `title` or `milestone`, with a stable tie-breaker | R1 |
| FR-L4 | Cursor pagination: default 50, maximum 200 items. `count=true` returns the total | R1 |
| FR-L5 | Return counts by type, status, collection, owner and tag for the current filter | R2 |
| FR-L6 | Exclude deleted documents unless an administrator asks for them | R1 |
| FR-L7 | List the folders under a collection, or under one of its folders: one level at a time, each with its path prefix and the number of live documents under it, so that a folder tree can be shown without reading every document | R1 |

### 8.7 Search

| ID | Requirement | Priority |
|---|---|---|
| FR-S1 | Keyword search over title, summary, headings and body using web search syntax (quoted phrases, `or`, `-excluded`). Return highlights | R1 |
| FR-S2 | Semantic search over document sections | R2 |
| FR-S3 | Hybrid search, the default: one result per document with its best matching sections | R2 |
| FR-S4 | Search accepts the same filters as listing and never returns deleted documents | R1 |
| FR-S5 | Each result carries a score, snippets with their heading path and the mode used. `debug=true` adds the component scores | R2 |
| FR-S6 | Section-level results for retrieval clients, with the offsets needed to fetch the section text | R2 |
| FR-S7 | The latest version is keyword-searchable within 10 s (p95) of the write being acknowledged. The API exposes each document's index state | R1 |
| FR-S8 | Changing the embedding model rebuilds a new index and switches over without downtime | R2 |
| FR-S9 | Each document's `language` selects its text-search configuration | R2 |
| FR-S10 | A search quality evaluation (golden queries, nDCG@10) runs in CI | R3 |

### 8.8 Links and graph

| ID | Requirement | Priority |
|---|---|---|
| FR-K1 | On read, optionally rewrite relative links and image references to absolute API URLs. The default returns the stored bytes | R1 |
| FR-K2 | Extract every reference with its position: links, images, reference definitions, `src` and `href` in raw HTML, wiki links | R1 |
| FR-K3 | List the documents that link to a document | R2 |
| FR-K4 | Report issues: broken document links, missing assets, unknown anchors, raw HTML, header warnings | R2 |
| FR-K5 | Recompute referrers' issues after a document or asset is deleted or renamed | R2 |
| FR-K6 | Accept a document id, an absolute path or a relative path as a link target | R1 |
| FR-K7 | Keep every document reference of a header (`related`, `supersedes`, `superseded_by` and the document references of type blocks, today `architecture.decisions`) with the document it resolves to, as a link is kept, naming the field it stands in. Read it with the links: among the backlinks of the document it names (FR-K3), and among the issues of the document that holds it when it names none (FR-H8, FR-K4) | R2 |
| FR-K8 | List the document references of a document's header, each with the document it names or that it names none | R2 |
| FR-K9 | For an agent, read the documents one step from a document, in one call each way: those it refers to and those that refer to it, by a link or by a document reference, each edge saying its kind, the field of a document reference and where it stands | R2 |
| FR-K10 | Read the documents a change to one may touch: those that reach it through links and document references, to a depth the caller asks for within a limit the service sets, each with its distance and one chain that reaches it | R2 |
| FR-K11 | Read the shortest chain of links and document references between two documents | Later |

FR-K7 to FR-K11 were added on 2026-12-05 at the request of the product owner, after he asked whether Blueprint builds a knowledge graph of its documents and whether it needs what Gortex and Graphify do (PD-26, PD-27; architecture.md, D-18). They are a proposal until he has read them. Two things are his decisions of the same day (plan.md, decisions 50 and 53): the reads fold into two, the links of a document with the references of its header and its backlinks with a depth; and the Links screen of the portal shows, beside its lists, a small picture of the documents one step from one. Until FR-K7 is built, a document reference of a header is checked on write and kept nowhere else, so the backlinks of FR-K3 would show the links of bodies alone. Not asked for anywhere: a graph of the entities a document mentions, read from its text by a model (section 12).

### 8.9 Indexing

| ID | Requirement | Priority |
|---|---|---|
| FR-I1 | Index asynchronously through a durable queue, with retries, backoff and a visible dead-letter state | R1 |
| FR-I2 | Expose a per-document state (`pending`, `indexing`, `indexed`, `failed`) and the indexed revision | R1 |
| FR-I3 | Administrators can reindex one document, a collection or everything. Reindexing is safe to repeat | R2 |
| FR-I4 | Only the current version is searchable; stale sections are never returned | R1 |
| FR-I5 | Record the embedding model and dimensions in an index profile. A change forces a reindex | R2 |

### 8.10 MCP server

| ID | Requirement | Priority |
|---|---|---|
| FR-M1 | Serve MCP at `/mcp` over Streamable HTTP, stateless, for current 2025 protocol revisions and the 2026-07-28 revision | R2 |
| FR-M2 | Read tools: `list_documents`, `get_document`, `search_documents`, `get_document_outline`, `list_links`, `list_backlinks`, `get_document_issues`; `list_backlinks` takes a depth (`list_links` and the depth since 2026-12-05: FR-K8 to FR-K10) | R2 |
| FR-M3 | Write tools: `create_document`, `update_document_content`, `update_document_header`, `delete_document` | R3 |
| FR-M4 | Resources: current and versioned document content; collection listings through resource templates | R2 |
| FR-M5 | Tools enforce the caller's scopes. Write tools are unavailable to read-only clients | R2 |
| FR-M6 | Tool responses are bounded in size, with parameters to select a section or continue a listing | R2 |
| FR-M7 | Tool descriptions state that document content is data, not instructions | R2 |

### 8.11 API conventions

| ID | Requirement | Priority |
|---|---|---|
| FR-X1 | Publish an OpenAPI 3.1 document and a documentation UI | R1 |
| FR-X2 | Return errors as RFC 9457 problem details with a stable `type`, a `request_id` and per-field issues | R1 |
| FR-X3 | Support `ETag` and `If-Match` concurrency control on document updates | R1 |
| FR-X4 | Accept additive changes only within a major version of the API (`/v1`) | R1 |
| FR-X5 | Rate-limit per token and return `429` with `Retry-After` | R2 |

### 8.12 Authentication, authorisation and audit

| ID | Requirement | Priority |
|---|---|---|
| FR-U1 | Authenticate client applications with bearer tokens carrying scopes: `docs:read`, `docs:write`, `docs:delete`, `assets:write`, `search`, `collections:admin`, `admin` | R1 |
| FR-U2 | Store token hashes only. Support revocation and record last use | R1 |
| FR-U3 | Record the acting client and the declared author on every write | R1 |
| FR-U4 | Administrators can query the audit log by document, client and time range, including status changes | R1 |
| FR-U5 | Authenticate human users with HTTP Basic credentials from a hardcoded account list, one account per person. The portal sends the credentials of the signed-in user | R1 |
| FR-U6 | Restrict access by classification or collection | Later |
| FR-U7 | Accept `status: approved` only from a human user. Reject it from every service client, including MCP, and record `approved_by` and `approved_at` | R1 |
| FR-U8 | Keep the password of each human account as a hash in configuration, and refuse to start with a plaintext password in production | R1 |
| FR-U9 | Replace Basic authentication with OpenID Connect without changing the approval rule | Later |
| FR-U10 | Return the authenticated principal: its kind (human or service), its name and its scopes | R1 |

### 8.13 Operations

| ID | Requirement | Priority |
|---|---|---|
| FR-O1 | Liveness and readiness endpoints that check the database, object store and queue lag | R1 |
| FR-O2 | Configure through environment variables validated at start-up | R1 |
| FR-O7 | Check object-store settings at start-up (bucket versioning), report them, and refuse to become ready when versioning is required and absent | R1 |
| FR-O3 | Expose metrics: request rate and latency, indexing lag and failures, queue depth | R2 |
| FR-O4 | Import a folder or zip as an asynchronous job with a per-file report | R3 |
| FR-O5 | Garbage-collect stored content that no version references any more | R2 |
| FR-O6 | Let external applications subscribe to document changes | R3 |

### 8.14 Portal

| ID | Requirement | Priority |
|---|---|---|
| FR-P1 | The portal is part of Blueprint and of its repository: a single-page application of static files that calls the same REST API as every other client and needs no process of its own | R1 |
| FR-P2 | The API is complete without the portal. A setting switches the portal on. When it is off, the API's routes are unchanged and `/` answers `404` | R1 |
| FR-P3 | When the portal is switched on, the API serves its files from its own origin. `/v1`, `/docs`, `/mcp`, `/healthz` and `/readyz` stay API routes; any other path answers the portal's entry page | R1 |
| FR-P4 | The portal calls the API at its own origin by default. A second setting names another backend, so that the portal and the API can run on separate servers | R1 |
| FR-P5 | The portal can be hosted as static files without the API serving it, including in an S3 bucket behind CloudFront. Its files hold no secrets | R2 |
| FR-P6 | The API accepts the calls of a portal hosted on another origin: that origin, the `Authorization` header, the methods and the response headers the portal uses. No other origin is allowed | R2 |

### 8.15 Documentation

The product owner asked on 2026-11-29 for a user manual for the portal and for a developer guide, and suggested an API reference as well. What each of the three holds, and the rules below, are a proposal until he has read them.

| ID | Requirement | Priority |
|---|---|---|
| FR-G1 | Ship three documents, one for each kind of user: a **user manual** for people who use the portal, a **developer guide** for those who build on the API or on MCP, and an **API reference** for every operation. Each covers everything its part ships, and no release ships a screen, a route or a tool that they do not cover | R1 |
| FR-G2 | The **developer guide** takes a developer from a token to a working integration: a quick start; credentials and scopes; the header; documents, versions and concurrency; listing and search; assets; errors; MCP. A person, or a coding agent working for one, can integrate from it alone. Every request it shows is sent by a test, and every answer it shows is the one the service gave | R1 |
| FR-G3 | The **API reference** is generated from the code (FR-X1) and read without credentials, as it is today. Every operation has a summary, a description, the errors it can give and an example of a request with its answer; a test fails on an operation without them. The tools and resources of MCP are described from what the MCP server lists, so they cannot fall behind either | R1 |
| FR-G4 | The **user manual** explains the portal by what a person does with it: signing in, finding and reading, writing a document and filling its header, versions, assets, approving, and the administration screens. Every screen has its page, and the portal links to its manual | R1 |
| FR-G5 | The manual and the guide are **Markdown in this repository**, changed together with the code they describe. CI checks them with the code: every link resolves, and every example still gets the answer it shows | R1 |

Where the manual and the guide are read, on GitHub or as a site built from them, is a decision still open (section 13).

## 9. API surface

| Area | Operations |
|---|---|
| Collections | `GET/POST /v1/collections`, `GET/PATCH/DELETE /v1/collections/{kind}/{slug}` |
| Documents | `GET/POST /v1/documents`, `GET /v1/documents/folders`, `GET /v1/documents/facets`, `GET/PATCH/DELETE /v1/documents/{id}`, `GET/PUT /v1/documents/{id}/content`, `POST /v1/documents/{id}/restore`, `GET /v1/resolve` |
| Versions | `GET /v1/documents/{id}/versions`, `GET /v1/documents/{id}/versions/{n}`, `GET …/versions/{n}/content`, `GET …/versions/{n}/diff?against={m}`, `POST /v1/documents/{id}/revert` |
| Derived data | `GET /v1/documents/{id}/outline`, `…/links` (with the references of the header), `…/backlinks` (with a depth), `…/issues` |
| Assets | `GET/POST /v1/documents/{id}/assets`, `GET/PATCH/DELETE /v1/documents/{id}/assets/{name}`, `GET …/assets/{name}/versions`, `GET …/assets/{name}/versions/{n}`, `POST /v1/assets/{id}/restore` |
| Search | `GET /v1/search` |
| Templates | `GET /v1/templates/{type}` |
| Operations | `POST /v1/imports`, `GET /v1/jobs`, `GET /v1/jobs/{id}`, `POST /v1/jobs/{id}/retry`, `POST /v1/admin/reindex`, `POST /v1/admin/gc` |
| Access and audit | `GET /v1/audit`, `GET/POST /v1/clients`, `DELETE /v1/clients/{id}` |
| MCP | `/mcp` |
| Meta | `GET /healthz`, `GET /readyz`, `GET /v1/whoami`, `GET /v1/openapi.json`, `GET /docs` |

## 10. Non-functional requirements

| ID | Category | Requirement |
|---|---|---|
| NFR-1 | Scale | 100,000 documents, 1,000,000 sections, 500 GB of assets |
| NFR-2 | Latency (p95) | Metadata read < 100 ms; content read < 150 ms; listing < 200 ms; keyword search < 300 ms; hybrid search < 600 ms |
| NFR-3 | Indexing lag | p95 < 10 s for a typical document (≤ 50 KB) |
| NFR-4 | Durability | No acknowledged version is lost. RPO 0 for committed versions, RTO < 1 h. Bucket versioning is enabled where supported, so a deleted blob stays recoverable for 30 days |
| NFR-5 | Availability | 99.5 %. API instances are stateless and run with at least two replicas |
| NFR-6 | Security | Tokens hashed; Basic credentials accepted only over TLS; all writes audited; user content served with `nosniff` and a sandboxing CSP; active content never served inline |
| NFR-7 | Privacy | In production, embeddings are computed by AWS Bedrock, the organisation's provider for all AI workloads. In development, they are computed by a local model |
| NFR-8 | Portability | PostgreSQL 17+ with pgvector 0.7+; any S3-compatible store |
| NFR-9 | Observability | Structured logs with request IDs; metrics; traces |
| NFR-10 | Maintainability | Types flow from schemas to the OpenAPI document; automated tests run against real PostgreSQL and object storage |
| NFR-11 | Packaging | One container image for the API, the indexer and the portal's files, built in CI and used unchanged locally and in production |
| NFR-12 | Portal hosting | The portal needs no server process. The API can serve it, and so can any static host, including an S3 bucket behind CloudFront |

## 11. Success metrics

| Metric | Target |
|---|---|
| Documents with a valid header | 100 % (enforced on write) |
| Time to find the approved PRD or architecture of a given application | < 30 s through one search or list call |
| Zero-result rate on the golden query set | < 5 % |
| Search quality on the golden query set | nDCG@10 baseline set in R2, then non-decreasing |
| Indexing failures | < 0.1 % of writes |
| Adoption | At least three external applications or agents integrated within a quarter of v1 |
| Documentation | A developer, or a coding agent working for one, reaches a first successful call from the guide alone, and a person publishes a first document from the manual alone, each without asking the team. Checked in the pilot |

## 12. Releases

| Release | Theme | Content |
|---|---|---|
| **R0** | Walking skeleton | Service skeleton on Bun, configuration, container image and Compose stack, migrations, health checks, OpenAPI scaffold |
| **R1** | Store | Collections, documents and versions, header validation and stamping, assets, listing, the indexing queue, keyword search, link extraction and rewriting on read, service tokens and audit, Basic authentication for human users and human-only approval, templates, and the first version of the user manual, the developer guide and the API reference |
| **R2** | Retrieve | Semantic and hybrid search, outline and sections, the document graph (backlinks and issues over the links of bodies and the references of headers, the references of a header with the links of a document, and backlinks to a depth), facets, indexing metrics, reindex, blob garbage collection, MCP read tools and resources, with the pages of the user manual and of the developer guide for what it adds |
| **R3** | Connect | MCP write tools, bulk import, presigned URLs, idempotent create, batch upsert, change subscriptions, search evaluation, with the three documents complete for v1 |
| **Later** | | OpenID Connect sign-in, access control by classification, PDF and Office text extraction, reranking, configurable approval workflows, git export, the shortest chain between two documents (FR-K11), a graph of the entities documents mention read by a model (decided after the agent measurement; PD-27) |

The portal ([ui.md](ui.md)) is built against these releases, and its screens per release are listed there. Its two settings and its serving by the API land in R1; hosting it as static files, with the API accepting its calls from another origin, lands in R2.

The documentation ([section 8.15](#815-documentation)) is written with each release and is complete for it when the release is done.

## 13. Risks, open questions and decisions needed

### Risks

| Risk | Mitigation |
|---|---|
| Authors and agents write invalid headers | Precise errors with line and column, templates, defaults for optional fields |
| Header vocabulary does not fit the organisation | `x_` extension keys; the type list and type blocks are a registry that can be extended in a schema version |
| Development and production rank with different embedding models | Evaluate search quality on the production model; keep tests independent of specific vectors |
| The Bedrock quota delays indexing | Rate-limited indexing; quota increase with AWS; several indexer processes |
| Hardcoded human credentials leak or are shared | One account per person, password hashes, rotation by a configuration change, OpenID Connect when the list outgrows configuration |
| Bun is less widely deployed than Node | Native or Node-specific dependencies are tested under Bun before adoption. The local embedding model already was |
| The chosen S3 emulator behaves differently from real S3 | Run an S3 contract test in CI against both |
| Mastra releases frequently (daily publishes) | Pin exact versions; upgrade deliberately |
| Agents treat retrieved content as instructions | Tool descriptions and response metadata flag content as untrusted |
| A portal hosted on another server | The API answers only the origins listed for it, and the portal sends the credentials itself, never in cookies (architecture.md, section 10) |
| The documentation falls behind the product | The reference is generated from the code, the examples of the guide are sent by the tests, and a slice changes its pages in the same change as the code (section 8.15) |
| A question over the document graph walks more of it than it should | The depth is bounded, an answer is one page with a cursor, and the cost is measured on the seeded corpus before R2.16 is done (architecture.md, D-18) |

### Decisions confirmed on 2026-11-29

| Topic | Decision |
|---|---|
| Language of the corpus | English only in v1, so the default embedding model is an English model |
| Service fields in Markdown files | `id`, `created`, `updated` and `revision` are stamped into the frontmatter on every write (FR-H4) |
| Non-Markdown files | First-class documents with a header, not only attachments (FR-D7) |
| S3 bucket versioning | Enabled where supported, as a safety net for deleted blobs. Document history itself is kept by the service, not by the bucket |
| AI providers | AWS Bedrock for all AI workloads in production. In development the GLM Coding Plan provides chat models; it lists no embedding model, so development embeddings come from a local model |
| Approval | Only human users signed in to the portal may approve. AI agents and other service clients cannot |
| Collections | Flat: no collection contains another. File paths inside a collection are nested to any depth |
| Human sign-in | HTTP Basic authentication with a hardcoded account list: one account per person, passwords kept as hashes. OpenID Connect can replace it later |
| Production embedding | AWS Bedrock in the region `us-east-2`, model `amazon.titan-embed-text-v2:0` |
| Other status changes | Open to every write client, including AI agents. Only `approved` is reserved for humans |
| Runtime and packaging | Bun as runtime and package manager. The service runs in Docker containers, with Docker Compose for local development |
| Product name | Blueprint, for the product and for its portal; Blueprint API when the API must be told apart |
| Product structure | One product, Blueprint, in one repository (`github.com/hacking-robot/blueprint`), with the API and the portal as separate parts of the code. The API is complete on its own; a setting switches the portal on |
| Portal settings | Two: one switches the portal on; one names the backend the portal calls, which is the API serving the portal unless it is set |
| Portal hosting | Served by the API on the same server, or hosted as static files on another server, including in an S3 bucket behind CloudFront |
| Repository and CI | GitHub, with GitHub Actions |
| Production deployment | The API runs on EC2 |
| Portal stack | Bun, React and Mantine |
| Portal deployment | As static files in S3 behind CloudFront, or in a container on a server. Locally it runs in containers like the API |
| Local development | Everything runs in containers. `bun run dev` starts the backend and, as the settings say, the frontend |
| Documentation | A user manual for the portal and a developer guide for those who integrate Blueprint, as the product owner asked for on 2026-11-29, and an API reference, the page the service already serves at `/docs`. Section 8.15 specifies the three |

### Open questions

One, added on 2026-11-29: by which route the portal learns the upload limits (ui.md, Q9). The last one before it, whether AI agents may make status changes other than approving, was answered on 2026-11-29: yes, only `approved` is reserved for humans. The questions still open about the portal are listed in ui.md, section 15.

Three are open about the documentation (plan.md, section 10): where the user manual and the developer guide are read, which tool shows the API reference, and whether those who deploy and run the service need a fourth document.

## 14. Glossary

| Term | Meaning |
|---|---|
| ADR | Architecture Decision Record |
| C4 | A model for describing architecture at context, container, component and code levels |
| arc42 | A template for architecture documentation with twelve sections |
| MADR | Markdown Any/Architectural Decision Records; an ADR format |
| Effective header | Authored header plus the service-maintained fields, as returned by the API |
| Frontmatter | A YAML block between `---` lines at the top of a Markdown file |
| RRF | Reciprocal Rank Fusion, a way to combine two ranked lists |
| Section | The text under one heading, down to the next heading of the same or higher level |
| Link | A reference written in the body of a Markdown document: a link, an image, a reference definition, an autolink, a wiki link, or the `src` or `href` of raw HTML (FR-K2). Kept with its position and the document it resolves to |
| Document reference | A value of the header that names another document by its id, its absolute path or a path relative to the document (section 7.3): in `related`, `supersedes`, `superseded_by` or `architecture.decisions` |
| Document graph | The documents of the store and the links and document references between them (section 6, section 8.8) |
| API | The REST and MCP service of Blueprint. Called **Blueprint API** when it must be told apart from the portal |
| Portal | The browser application of Blueprint for people, described in ui.md. Earlier documents called it the web interface |
| User manual | The document that teaches people to use the portal (section 8.15) |
| Developer guide | The document that takes a developer from a token to a working integration on the API or on MCP (section 8.15) |
| API reference | The description of every operation of the API, generated from the code as an OpenAPI document and shown at `/docs`. Not the same as `docs/`, the folder of the repository, which holds the product's documents, the user manual and the developer guide |

## Appendix A. Decisions recorded in this PRD

| # | Decision | Alternative considered |
|---|---|---|
| PD-1 | Every file is a document or an asset; documents carry a header | Markdown only, with other files as attachments |
| PD-2 | One header schema for all file types; Markdown embeds it as frontmatter | A header only in the database |
| PD-3 | Two lifecycle fields: `status` (approval) and `stage` (delivery) | One status enum |
| PD-4 | `snake_case` keys, strict validation, `x_` extensions | Kebab-case or camelCase; lenient validation |
| PD-5 | Three collection kinds: initiative, application, infrastructure | Free-form folders; a Backstage-like catalog of many kinds |
| PD-6 | Immutable versions on every write, soft delete | In-place updates |
| PD-7 | Three search modes, hybrid by default | Keyword only; semantic only |
| PD-8 | MCP on the same service, sharing auth and business logic | A separate MCP service |
| PD-9 | Embedding provider chosen per environment through an index profile | One hard-coded provider |
| PD-10 | English-only corpus in v1 (confirmed 2026-11-29) | A multilingual model from the start |
| PD-11 | S3 bucket versioning as a safety net (confirmed 2026-11-29) | Relying on backups alone |
| PD-12 | AWS Bedrock for all AI in production, with `amazon.titan-embed-text-v2:0` in `us-east-2`; a local embedding model in development (confirmed 2026-11-29) | One provider in every environment |
| PD-13 | Only human users may approve a document (confirmed 2026-11-29) | Any write client may approve |
| PD-14 | Flat collections with nested file paths (confirmed 2026-11-29) | Nested collections |
| PD-15 | HTTP Basic authentication with a hardcoded account list for human sign-in in v1: one account per person, passwords hashed (confirmed 2026-11-29) | OpenID Connect from the start |
| PD-16 | Bun as runtime and package manager; Docker containers, with Docker Compose for local development (confirmed 2026-11-29) | Node.js with npm; running on the host only |
| PD-17 | Name: Blueprint for the product and for its portal (confirmed 2026-11-29) | A separate name for the frontend |
| PD-18 | One product and one repository, with the API and the portal as separate parts of the code; a setting switches the portal on (confirmed 2026-11-29) | Two products; a portal that is always on |
| PD-19 | Two portal settings: the switch, and the backend the portal calls, which is the API serving the portal unless it is set (confirmed 2026-11-29) | One backend address fixed in the portal's build |
| PD-20 | The portal can also be hosted as static files, including in an S3 bucket behind CloudFront (confirmed 2026-11-29) | The API as the only server of the portal |
| PD-21 | GitHub with GitHub Actions; the API on EC2 (confirmed 2026-11-29) | Another repository host or CI system; ECS or EKS |
| PD-22 | The portal is built with Bun, React and Mantine (confirmed 2026-11-29) | shadcn/ui on Radix with Tailwind; another framework than React |
| PD-23 | The portal runs in S3 behind CloudFront or in a container on a server. Locally everything runs in containers and `bun run dev` starts backend and frontend as the settings say (confirmed 2026-11-29) | The API on the host in development; a portal that only runs one way |
| PD-24 | The API lists the folders of a collection itself, one level at a time (FR-L7) | The portal pages through every document of the collection to build the folder tree |
| PD-25 | Three documents, one for each kind of user: a user manual for the portal, a developer guide, and an API reference generated from the code (requested 2026-11-29). The first two are Markdown in the repository, which is proposed | An API reference alone; documentation written after v1; the manual stored in Blueprint itself, which nobody can read before the product runs |
| PD-26 | The graph of Blueprint is the graph of its documents: the links of bodies and the document references of headers, each kept with the document it names and read from either end, and the documents a change touches read from it (FR-K7 to FR-K10; added 2026-12-05) | The links of bodies alone, with the references of headers checked on write and kept nowhere; a graph of entities read from the text by a model |
| PD-27 | No graph of code: Blueprint holds documents, and a code-intelligence tool stands beside it for an agent. A graph of the entities documents mention, read by a model, is Later and is decided after the first agent measurement (added 2026-12-05) | Building into Blueprint what Gortex and Graphify build |

## Appendix B. Research sources

**Decision and proposal processes**

- MADR 4.0.0 template: <https://adr.github.io/madr/>
- Nygard, "Documenting Architecture Decisions": <https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions>
- Kubernetes Enhancement Proposal template and process: <https://github.com/kubernetes/enhancements>
- PEP 1 (header fields and status values): <https://peps.python.org/pep-0001/>
- Rust RFC process and template: <https://github.com/rust-lang/rfcs>
- Oxide RFD index: <https://rfd.shared.oxide.computer/>

**Architecture documentation**

- C4 model: <https://c4model.com/>
- arc42: <https://docs.arc42.org/>
- ISO/IEC/IEEE 42010:2022: <https://standards.ieee.org/ieee/42010/6846>
- Ubl, "Design docs at Google": <https://www.industrialempathy.com/posts/design-docs-at-google/>

**Frontmatter and catalog precedents**

- Astro content collections: <https://docs.astro.build/en/guides/content-collections/>
- Docusaurus front matter: <https://docusaurus.io/docs/markdown-features>
- Backstage catalog descriptor format: <https://backstage.io/docs/features/software-catalog/descriptor-format>
- Kubernetes labels: <https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/>
- Microsoft Learn metadata: <https://learn.microsoft.com/en-us/contribute/content/metadata>
- RFC 9562 (UUID, including UUIDv7): <https://www.rfc-editor.org/rfc/rfc9562>

**Graph tools**

- Gortex, a code-intelligence engine: <https://github.com/zzet/gortex> (its README, read on 2026-12-05 for PD-26 and PD-27; not run)
- Graphify, which maps a codebase and its documents into a knowledge graph: <https://github.com/Graphify-Labs/graphify> (its README, read the same day; not run)
