# Links and link rewriting

When a Markdown document is indexed, Blueprint extracts every reference with its byte offsets — inline links, images, reference definitions, autolinks, wiki links and raw HTML `src`/`href` attributes — and resolves internal targets by document id, absolute path, relative path or former path (alias).

On read, `GET /v1/documents/{id}/content` returns the stored bytes untouched by default (`links=original`), and with `links=resolved` rewrites only the URL byte ranges of resolved live document links in place to absolute API URLs under `PUBLIC_BASE_URL`, without re-parsing Markdown. `GET /v1/documents/{id}/links` lists the extracted links of the current revision with their live resolution state.

This page walks through extracting links, reading original and resolved content, handling deleted targets and stale revisions, and error responses. Every answer shown is the one the service gives: a test sends every request and runs every command whose output is shown, against a real service, a real database and a real object store. A value in angle brackets, such as `<token>`, changes from one run to the next.

## 1. Create a client and two linked documents

Reading content and listing links require `docs:read` (a human account always has it). Create a client for this walkthrough:

```sh
bun run create-client --name links-bot --scopes docs:read,docs:write,docs:delete,collections:admin
```

```output
{
  "client": {
    "id": "<links-bot.id>",
    "name": "links-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "docs:delete",
      "collections:admin"
    ],
    "created_at": "<links-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

Create a collection, a target guide, and a PRD that links to the guide, to an external URL, to a local heading fragment, and to a missing file:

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

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/guides/outbox.md",
  "content": "---\ntitle: \"Use outbox for events\"\ntype: guide\ncollection: applications/checkout\nowners: [payments-platform]\nguide:\n  applies_to: [applications/checkout]\n---\n\n# Decision\n\nWrite events to an outbox table in the same transaction.\n"
}
```

```http
201 Created
Content-Type: application/json

{
  "document": {
    "id": "<target.id>",
    "path": "applications/checkout/guides/outbox.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/prd/checkout-v2.md",
  "content": "---\ntitle: \"Checkout v2\"\ntype: prd\ncollection: applications/checkout\nowners: [payments-platform]\nprd:\n  priority: P1\n---\n\n# Overview\n\nSee [the outbox guide](../guides/outbox.md#decision), [the spec](https://example.com/spec), [overview](#overview), and [missing](./missing.md).\n"
}
```

```http
201 Created
Content-Type: application/json

{
  "document": {
    "id": "<prd.id>",
    "path": "applications/checkout/prd/checkout-v2.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

## 2. Before indexing

Until the worker indexes the current revision, `GET /v1/documents/{id}/links` reports `index_status: "pending"` and an empty `links` list, and `GET /v1/documents/{id}/content?links=resolved` returns the stored bytes untouched:

```http
GET /v1/documents/<prd.id>/links
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "document_id": "<prd.id>",
  "current_revision": 1,
  "index_status": "pending",
  "indexed_revision": null,
  "links": []
}
```

Run the worker to index both documents:

```sh
bun run worker
```

```output
2 jobs: 2 done.
```

## 3. Listing outgoing links

Once indexed, `GET /v1/documents/{id}/links` returns every reference in file order with its byte offsets, 1-based line and column, and live resolution state. External, fragment and unresolved links have `null` resolution fields:

```http
GET /v1/documents/<prd.id>/links
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "document_id": "<prd.id>",
  "current_revision": 1,
  "index_status": "indexed",
  "indexed_revision": 1,
  "links": [
    {
      "ord": 1,
      "kind": "link",
      "raw_target": "../guides/outbox.md#decision",
      "target": "../guides/outbox.md#decision",
      "target_kind": "path",
      "fragment": "decision",
      "resolved_document_id": "<target.id>",
      "resolved_document_path": "applications/checkout/guides/outbox.md",
      "resolved_document_title": "Use outbox for events",
      "resolved_url": "<target.resolved_url>",
      "start_offset": "<link1.start>",
      "end_offset": "<link1.end>",
      "line": "<link1.line>",
      "column": "<link1.column>"
    },
    {
      "ord": 2,
      "kind": "link",
      "raw_target": "https://example.com/spec",
      "target": "https://example.com/spec",
      "target_kind": "external",
      "fragment": null,
      "resolved_document_id": null,
      "resolved_document_path": null,
      "resolved_document_title": null,
      "resolved_url": null,
      "start_offset": "<link2.start>",
      "end_offset": "<link2.end>",
      "line": "<link2.line>",
      "column": "<link2.column>"
    },
    {
      "ord": 3,
      "kind": "link",
      "raw_target": "#overview",
      "target": "#overview",
      "target_kind": "fragment",
      "fragment": "overview",
      "resolved_document_id": null,
      "resolved_document_path": null,
      "resolved_document_title": null,
      "resolved_url": null,
      "start_offset": "<link3.start>",
      "end_offset": "<link3.end>",
      "line": "<link3.line>",
      "column": "<link3.column>"
    },
    {
      "ord": 4,
      "kind": "link",
      "raw_target": "./missing.md",
      "target": "./missing.md",
      "target_kind": "path",
      "fragment": null,
      "resolved_document_id": null,
      "resolved_document_path": null,
      "resolved_document_title": null,
      "resolved_url": null,
      "start_offset": "<link4.start>",
      "end_offset": "<link4.end>",
      "line": "<link4.line>",
      "column": "<link4.column>"
    }
  ]
}
```

## 4. Original vs resolved content

The default read (`GET /v1/documents/{id}/content`, or `?links=original`) returns the stored bytes untouched:

```http
GET /v1/documents/<prd.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
Cache-Control: private, no-cache

---
title: "Checkout v2"
type: prd
collection: applications/checkout
owners: [payments-platform]
prd:
  priority: P1
id: <prd.id>
created: <prd.created>
updated: <prd.updated>
revision: 1
---

# Overview

See [the outbox guide](../guides/outbox.md#decision), [the spec](https://example.com/spec), [overview](#overview), and [missing](./missing.md).
```

With `?links=resolved`, only the resolved live document URL range changes; the header, prose, external link, fragment link and unresolved link are untouched:

```http
GET /v1/documents/<prd.id>/content?links=resolved
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
Cache-Control: private, no-cache

---
title: "Checkout v2"
type: prd
collection: applications/checkout
owners: [payments-platform]
prd:
  priority: P1
id: <prd.id>
created: <prd.created>
updated: <prd.updated>
revision: 1
---

# Overview

See [the outbox guide](http://localhost:3000/v1/documents/<target.id>#decision), [the spec](https://example.com/spec), [overview](#overview), and [missing](./missing.md).
```

## 5. Soft-deleted targets stop resolving immediately

Deleting the target guide immediately turns its link unresolved on read without waiting for a re-index of the PRD:

```http
DELETE /v1/documents/<target.id>
Authorization: Bearer <token>
```

```http
204 No Content
```

```http
GET /v1/documents/<prd.id>/content?links=resolved
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
Cache-Control: private, no-cache

---
title: "Checkout v2"
type: prd
collection: applications/checkout
owners: [payments-platform]
prd:
  priority: P1
id: <prd.id>
created: <prd.created>
updated: <prd.updated>
revision: 1
---

# Overview

See [the outbox guide](../guides/outbox.md#decision), [the spec](https://example.com/spec), [overview](#overview), and [missing](./missing.md).
```

## 6. Invalid `links` parameter

Any value other than `original` or `resolved` is refused with `400`:

```http
GET /v1/documents/<prd.id>/content?links=invalid
Authorization: Bearer <token>
```

```http
400 Bad Request
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/request-validation",
  "title": "Request validation failed",
  "status": 400,
  "instance": "<bad-links.instance>",
  "request_id": "<bad-links.request.id>",
  "errors": [
    {
      "path": "query.links",
      "message": "<bad-links.message>"
    }
  ]
}
```
