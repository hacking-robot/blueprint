# Templates

Every document type has a template: a skeleton Markdown file whose header the service accepts as it is. A new document starts from one. Change what the document needs, and send the file as the content of `POST /v1/documents`, as [Documents](documents.md) shows. This page reads the templates and starts a document from one.

Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown, against a real service, a real database and a real object store. A value in angle brackets, such as `<token>`, changes from one run to the next. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client that may read and write

Reading a template goes with reading a document: a service client needs the scope `docs:read` for it, `docs:write` to send the document back, and `collections:admin` to make the collection it goes into. An account of a person needs no scope.

```sh
bun run create-client --name docs-bot --scopes docs:read,docs:write,collections:admin
```

```output
{
  "client": {
    "id": "<docs-bot.id>",
    "name": "docs-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin"
    ],
    "created_at": "<docs-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

## 2. The template of a type

`GET /v1/templates/{type}` takes one of the six types, `prd`, `architecture`, `adr`, `rfc`, `runbook` and `guide`, and answers the skeleton of that type as `text/markdown`:

```http
GET /v1/templates/prd
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
Cache-Control: private, no-cache

---
schema_version: 1
title: "Untitled PRD"
type: prd
status: draft
stage: not-started
owners: [docs-bot]
# authors: [docs-bot]  # the service adds the account that writes when the header names none
# collection: applications/checkout  # read from the path of the document when it is left out
# reviewers: [bob]
# tags: [checkout, payments]
# labels:
#   team: payments
# classification: internal
# language: en
# milestone: "v2"
# summary: >-
#   One paragraph that says what the document is about.
# links:
#   - { url: "https://github.com/acme/checkout", title: Repository, type: repo }
# related:
#   - /applications/checkout/architecture.md
# supersedes:
#   - /applications/checkout/prd/checkout-v1.md
# superseded_by: /applications/checkout/prd/checkout-v3.md  # required once the status is superseded
# The service stamps id, created, updated and revision, and approved_by and approved_at once a person approves.
# It keeps the aliases of a document that was renamed. Leave all of them out.
prd:
  priority: P2
  # initiative: initiatives/psd2
  # applications: [applications/checkout]
  # infrastructure: [infrastructure/kafka]
  # stakeholders: [finance]
---

# Untitled PRD

## Problem

*What is wrong today, and for whom.*

## Goals and non-goals

*What this document asks for, and what it leaves out on purpose.*

## Requirements

*What must be true of whatever is built.*

## Success metrics

*How it will be known that the problem is solved.*

## Open questions

*What is not decided yet, and who decides it.*
```

Three things the skeleton leaves out are on purpose:

- **The collection.** It is read from the path of the document, so the same file is valid in any collection.
- **The authors.** When a header names none, the service adds the account or the client that writes.
- **The fields the service owns**: `id`, `created`, `updated` and `revision`, `approved_by` and `approved_at`, and the aliases. The service stamps them, and a creation that sends any of them but `id` is refused.

The caller is written into the skeleton as its owner. The optional fields of the header are there as comments: take the `#` off a line, or off a whole group such as `labels:` and the line under it, and it is a valid line. The addresses they name are examples, and a collection has to exist for a header to name it. A sentence in italics in the body says what belongs under its heading, and is to be replaced.

## 3. A document started from the template

A collection to write into, as [Collections](collections.md) shows:

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "application",
  "slug": "checkout",
  "name": "Checkout",
  "owners": ["payments-platform"]
}
```

```http
201 Created
Location: /v1/collections/applications/checkout
Content-Type: application/json

{
  "collection": {
    "id": "<checkout.id>",
    "kind": "application",
    "slug": "checkout",
    "address": "applications/checkout",
    "name": "Checkout",
    "status": "active"
  }
}
```

The template sent back exactly as it was read is accepted, and makes a document still called "Untitled PRD". An author gives it its title, takes the `#` off the lines it needs, and writes the body:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/prd/checkout-v2.md",
  "content": "---\nschema_version: 1\ntitle: \"Checkout v2: reconciliation\"\ntype: prd\nstatus: draft\nstage: not-started\nowners: [docs-bot]\ncollection: applications/checkout\ntags: [checkout, payments]\nsummary: >-\n  Reconcile the payments of a day against the ledger without blocking the checkout.\nprd:\n  priority: P1\n  applications: [applications/checkout]\n---\n\n# Checkout v2: reconciliation\n\n## Problem\n\nThe checkout waits for the ledger when a payment is captured, and a slow ledger slows every capture.\n\n## Goals and non-goals\n\nReconcile the payments of a day in a job, not in the request.\n"
}
```

```http
201 Created
Location: /v1/documents/<reconciliation.id>
ETag: "<reconciliation.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<reconciliation.id>",
    "path": "applications/checkout/prd/checkout-v2.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

The header of the answer names `docs-bot` among the authors, although the file does not: the service added the client that wrote.

## 4. An ADR is dated, and its caller decides

An ADR needs a date and at least one decision maker, and an RFC needs a start date and the address of a discussion. The template dates the first two with the day of the read, in UTC, and makes the caller the decision maker:

```http
GET /v1/templates/adr
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
Cache-Control: private, no-cache

---
schema_version: 1
title: "Untitled decision"
type: adr
status: draft
# stage: implemented  # whether what the document describes is delivered
owners: [docs-bot]
# authors: [docs-bot]  # the service adds the account that writes when the header names none
# collection: applications/checkout  # read from the path of the document when it is left out
# reviewers: [bob]
# tags: [checkout, payments]
# labels:
#   team: payments
# classification: internal
# language: en
# milestone: "v2"
# summary: >-
#   One paragraph that says what the document is about.
# links:
#   - { url: "https://github.com/acme/checkout", title: Repository, type: repo }
# related:
#   - /applications/checkout/architecture.md
# supersedes:
#   - /applications/checkout/prd/checkout-v1.md
# superseded_by: /applications/checkout/prd/checkout-v3.md  # required once the status is superseded
# The service stamps id, created, updated and revision, and approved_by and approved_at once a person approves.
# It keeps the aliases of a document that was renamed. Leave all of them out.
adr:
  date: <adr.date>  # the day this template was read
  decision_makers: [docs-bot]
  # consulted: [bob]
  # informed: [payments-platform]
---

# Untitled decision

## Context and problem statement

*What this decision settles, and what made it a choice.*

## Decision drivers

*What matters for the choice.*

## Considered options

*The options that were weighed, one on a line.*

## Decision outcome

Chosen option: "…", because …

### Consequences

- Good, because …

- Bad, because …

## Pros and cons of the options

### …

## More information

*Where to read more.*
```

The body follows MADR 4.0.0, one of the sources the [header](../prd.md#71-what-research-established) surveyed. The RFC template names an address of a discussion that is a placeholder: replace it before the document is sent, since the address has to be an http or https one.

## 5. What is refused

A type that is not one of the six is refused, and the answer names them:

```http
GET /v1/templates/spec
Authorization: Bearer <token>
```

```http
400 Bad Request
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/request-validation",
  "title": "Request validation failed",
  "status": 400,
  "detail": "The request does not match the API schema.",
  "instance": "/v1/templates/spec",
  "request_id": "<spec.request>",
  "errors": [
    {
      "path": "param.type",
      "message": "Invalid option: expected one of \"prd\"|\"architecture\"|\"adr\"|\"rfc\"|\"runbook\"|\"guide\""
    }
  ]
}
```

A service client without `docs:read` is answered `403`, as on every route that reads a document.
