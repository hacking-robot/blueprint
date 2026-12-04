# Documents

A document is a file with a header, at a path inside a collection. The path starts with the address of the collection: `applications/checkout/runbooks/deploy.md` is the file `deploy.md` in the folder `runbooks` of the collection `applications/checkout`. A path names one document at a time.

A Markdown document carries its header in its file, as YAML frontmatter between two lines of `---`. The service reads it, writes the fields it owns into it, and stores the file. A document of another file type is given its header as JSON beside the file, and its file is stored as it is.

This page shows the four operations on documents. Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client that may write documents

Reading a document needs the scope `docs:read`, and creating one needs `docs:write`. A document needs a collection, so this page also creates one, which needs `collections:admin`. An account of a person needs none of them. This page uses a client with all three:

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

## 2. A collection to write into

The collection of [Collections](collections.md), with only what is needed:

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
    "description": null,
    "owners": ["payments-platform"],
    "default_classification": null,
    "labels": {},
    "status": "active",
    "created_at": "<created>",
    "updated_at": "<created>",
    "archived_at": null
  }
}
```

## 3. Create a Markdown document

The body holds the path and the whole file, as text. The header leaves out the four fields the service owns, which it writes in:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nsummary: >-\n  Deploy the checkout service with its pipeline, then read the report.\nrelated:\n  - /applications/checkout/adr/2026-11-12-use-outbox-for-events.md\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n"
}
```

```http
201 Created
Location: /v1/documents/<deploy.id>
ETag: "<deploy.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "path": "applications/checkout/runbooks/deploy.md",
    "collection": "applications/checkout",
    "media_type": "text/markdown",
    "size_bytes": "<deploy.size>",
    "sha256": "<deploy.sha256>",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null,
    "aliases": [],
    "created_at": "<deploy.created_at>",
    "updated_at": "<deploy.created_at>",
    "header": {
      "schema_version": 1,
      "title": "Deploy checkout",
      "type": "runbook",
      "collection": "applications/checkout",
      "summary": "Deploy the checkout service with its pipeline, then read the report.",
      "status": "draft",
      "owners": ["payments-platform"],
      "authors": ["docs-bot"],
      "reviewers": [],
      "tags": [],
      "labels": {},
      "classification": "internal",
      "language": "en",
      "links": [],
      "related": ["/applications/checkout/adr/2026-11-12-use-outbox-for-events.md"],
      "supersedes": [],
      "id": "<deploy.id>",
      "created": "<deploy.created>",
      "updated": "<deploy.updated>",
      "revision": 1,
      "aliases": [],
      "runbook": {
        "applications": [],
        "infrastructure": []
      }
    }
  },
  "warnings": [
    {
      "path": "related.0",
      "message": "names a document that does not exist: /applications/checkout/adr/2026-11-12-use-outbox-for-events.md",
      "line": 9,
      "column": 5
    }
  ]
}
```

What the answer says:

- `id` is a UUIDv7 that the service gives the document. It never changes, and no other document gets it.
- The `header` is the effective header: what the file sent, with its defaults applied and the four service fields set. `status` is `draft` because the header named none, `authors` holds the client because the header named none, and `classification` is `internal` because neither the header nor the collection named one.
- The `warnings` name the documents the header refers to that do not exist. They do not stop the write. A collection that does not exist does stop it, as the last section shows.
- `index_status` is `pending`: the document waits for the indexer, and becomes `indexed` once a worker has indexed it, as [Jobs and the index](jobs.md) shows.
- The `ETag` names the revision: `"<id>-r<revision>"`.

A document reference in a header is an id, an absolute path with a leading slash, or a path relative to the document's own folder. `/applications/checkout/adr/2026-11-12-use-outbox-for-events.md` is absolute; `../adr/2026-11-12-use-outbox-for-events.md` from `runbooks/deploy.md` would name the same document.

## 4. Read it

The metadata of the document, with its effective header. The header below is the one of the answer above, so it is not repeated:

```http
GET /v1/documents/<deploy.id>
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<deploy.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "path": "applications/checkout/runbooks/deploy.md",
    "collection": "applications/checkout",
    "media_type": "text/markdown",
    "size_bytes": "<deploy.size>",
    "sha256": "<deploy.sha256>",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null,
    "aliases": [],
    "created_at": "<deploy.created_at>",
    "updated_at": "<deploy.created_at>"
  }
}
```

The content is another read. It is the file as the service stored it: the file that was sent, with `id`, `created`, `updated` and `revision` written into its header before the closing `---`. Everything after the header is untouched, byte for byte:

```http
GET /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
ETag: "<deploy.id>-r1"
Content-Security-Policy: sandbox; default-src 'none'

---
title: "Deploy checkout"
type: runbook
collection: applications/checkout
owners: [payments-platform]
summary: >-
  Deploy the checkout service with its pipeline, then read the report.
related:
  - /applications/checkout/adr/2026-11-12-use-outbox-for-events.md
runbook: {}
id: <deploy.id>
created: <deploy.created>
updated: <deploy.updated>
revision: 1
---

# Deploy checkout

Run the pipeline, then read the report.
```

## 5. Resolve a reference

A link in a document names another by its id or by its path. `GET /v1/resolve` finds the document either way, and by a path it had before a rename. A path may start with a slash, as a header writes it:

```http
GET /v1/resolve?reference=/applications/checkout/runbooks/deploy.md
Authorization: Bearer <token>
```

```http
200 OK
Location: /v1/documents/<deploy.id>
ETag: "<deploy.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "path": "applications/checkout/runbooks/deploy.md",
    "revision": 1
  },
  "resolved_by": "path"
}
```

`resolved_by` says what the reference was: `id`, `path` or `alias`. A reference that names no document gets a 404.

A reference may end in a fragment, as a link in a document does. The fragment names a part of the document, so it is left out and the document is found:

```http
GET /v1/resolve?reference=/applications/checkout/runbooks/deploy.md#goals
Authorization: Bearer <token>
```

```http
200 OK
Location: /v1/documents/<deploy.id>
ETag: "<deploy.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "revision": 1
  },
  "resolved_by": "path"
}
```

## 6. A path names one document

A second document at the path of the first is refused, and the first is not changed:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout again\"\ntype: runbook\nowners: [payments-platform]\nrunbook: {}\n---\n"
}
```

```http
409 Conflict
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/conflict",
  "title": "Conflict",
  "status": 409,
  "detail": "A document that is not deleted has this path already: applications/checkout/runbooks/deploy.md. Choose another path",
  "instance": "/v1/documents",
  "request_id": "<conflict.request.id>"
}
```

The service refuses the path before it reads the header, so the answer is the same whatever the file holds.

What a path may hold is fixed, so that it can be written in a header, in a link, in a URL and in the `Location` header of an answer without anything to escape:

- It has no leading slash, and is at most 1,024 characters.
- Each part of it, between two slashes, is at most 200 characters, the extension of the file included, and holds ASCII letters, digits, `.`, `_` and `-`, starting with a letter or a digit. So there is no space in it, no dot file and no `..`, and no letter outside the Basic Latin block, as `é`. A capital letter is a letter: a folder may be called `Rollback-EU` and a file `Deploy-old.md`.
- The first two parts are the address of a collection, `initiatives`, `applications` or `infrastructure`, then the slug of the collection.
- The last part is the file, and it ends in an extension that names a type a document may have (section 7), written in small letters: `.md` names a type and `.MD` does not.
- Between the two there may be any number of folders, or none: `applications/checkout/architecture.md` and `applications/checkout/prd/v2/checkout.md` are both paths.

A path that breaks a rule is refused as a request that does not match the API, and the answer says which part and why:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy checkout.md",
  "content": "# Deploy checkout\n"
}
```

```http
400 Bad Request
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/request-validation",
  "title": "Request validation failed",
  "status": 400,
  "detail": "The request does not match the API schema.",
  "instance": "/v1/documents",
  "request_id": "<path.request.id>",
  "errors": [
    {
      "path": "body.path",
      "message": "has a segment that is not a name the service can keep: \"deploy checkout.md\". Use letters, digits, \".\", \"_\" and \"-\", starting with a letter or a digit"
    }
  ]
}
```

The same answer comes for an extension in capital letters, since the extension is read as it stands:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/rollback.MD",
  "content": "# Roll back checkout\n"
}
```

```http
400 Bad Request
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/request-validation",
  "title": "Request validation failed",
  "status": 400,
  "detail": "The request does not match the API schema.",
  "instance": "/v1/documents",
  "request_id": "<extension.request.id>",
  "errors": [
    {
      "path": "body.path",
      "message": "ends in \".MD\", which is not a file type a document may have. A document is one of: md, markdown, txt, csv, json, yaml, yml, pdf, docx, pptx, xlsx"
    }
  ]
}
```

## 7. A document whose file is not Markdown

A file of another type holds no header, so the document is given its header as JSON. The file types a document may have are `md` and `markdown`, the text types `txt`, `csv`, `json`, `yaml` and `yml`, and `pdf`, `docx`, `pptx` and `xlsx`. A text file can travel as JSON:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/reconciliation-report.csv",
  "content": "day,amount\n2026-11-27,1180.50\n2026-11-28,1214.00\n",
  "header": {
    "title": "Reconciliation report of 2026-11-28",
    "type": "runbook",
    "owners": ["payments-platform"],
    "runbook": {}
  }
}
```

```http
201 Created
Location: /v1/documents/<report.id>
Content-Type: application/json

{
  "document": {
    "id": "<report.id>",
    "path": "applications/checkout/runbooks/reconciliation-report.csv",
    "collection": "applications/checkout",
    "media_type": "text/csv",
    "revision": 1
  },
  "warnings": []
}
```

The header has the fields of one in a file, under the same rules, and this one is the shortest that passes: a title, a type, the owners and the block of the type, which is there even when it is empty. An issue in it has no line and column, so the answer names the field alone. The collection is not named: the path of the document places it there, and the answer gives it. A header may name the collection, and then it must be the one the path names; one that names another is refused with a `422` that says so.

The answer has the fields of the one in section 3, with `text/csv` as its type and no warning; only some of them are shown. The file comes back as it was sent, with the type of its path:

```http
GET /v1/documents/<report.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/csv; charset=utf-8

day,amount
2026-11-27,1180.50
2026-11-28,1214.00
```

A file that is not text, such as a PDF or a spreadsheet, cannot travel as JSON. It is sent as `multipart/form-data`, with three parts: `path`, `file` and, since the file holds no header, `header` as JSON text. With `curl`:

```sh
curl http://localhost:3000/v1/documents \
  -H "Authorization: Bearer $TOKEN" \
  -F "path=applications/checkout/slides/overview.pdf" \
  -F 'header={"title": "Checkout overview", "type": "guide", "owners": ["payments-platform"], "guide": {"applies_to": ["applications/checkout"]}}' \
  -F "file=@overview.pdf;type=application/pdf"
```

The service reads the type from the bytes of the file, never from what the client says: a file named `.pdf` whose bytes are not those of a PDF is refused with a 422. A type a document may not have, such as `.html` or `.svg`, is refused from the path alone. A file that is not text is a download: the answer carries `Content-Disposition: attachment`.

## 8. What is refused

A header that does not follow the rules is refused, and the answer names each field with its line and column in the file:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/rollback.md",
  "content": "---\ntitle: \"Roll back checkout\"\ntype: runbook\nowners: [payments-platform]\nstatus: aproved\nrunbook: {}\n---\n"
}
```

```http
422 Unprocessable Entity
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/validation",
  "title": "Header validation failed",
  "status": 422,
  "errors": [
    {
      "path": "status",
      "message": "must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated",
      "line": 5,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<refused.request.id>"
}
```

Two more rules are checked against what exists. A header that names a collection that does not exist is refused, at the field that names it:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout-eu/runbooks/rollback.md",
  "content": "---\ntitle: \"Roll back checkout in Europe\"\ntype: runbook\ncollection: applications/checkout-eu\nowners: [payments-platform]\nrunbook: {}\n---\n"
}
```

```http
422 Unprocessable Entity
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/validation",
  "title": "Header validation failed",
  "status": 422,
  "errors": [
    {
      "path": "collection",
      "message": "names a collection that does not exist: applications/checkout-eu",
      "line": 4,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<unknown-collection.request.id>"
}
```

And a new document cannot be placed in an archived collection. Archiving the collection:

```http
DELETE /v1/collections/applications/checkout
Authorization: Bearer <token>
```

```http
204 No Content
```

The documents that are in the collection stay readable. A new one is refused at its `collection` field:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy-eu.md",
  "content": "---\ntitle: \"Deploy checkout in Europe\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nrunbook: {}\n---\n"
}
```

```http
422 Unprocessable Entity
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/validation",
  "title": "Header validation failed",
  "status": 422,
  "errors": [
    {
      "path": "collection",
      "message": "is archived, and an archived collection takes no new documents. Create the document in a collection that is active",
      "line": 4,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<archived.request.id>"
}
```

## Where to go from here

Replacing the content, changing the header and the history of versions are in [Versions](versions.md). Renaming, moving, deleting and restoring a document are in [Move, rename, delete and restore](lifecycle.md), and asking for the documents that meet filters is in [Listing](listing.md). The [collections](collections.md) page says what an archive means. The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages as they are written.
