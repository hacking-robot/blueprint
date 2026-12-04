# Move, rename, delete and restore

A document keeps its `id` for good. It can be renamed, moved to another folder or to another collection, deleted and brought back, and a link to it goes on working: every path it had still resolves to it, until another document takes that path. This page shows how a document is moved, what a deletion keeps, and how it is undone.

Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client that may move and delete documents

Moving a document is a write on it, and needs `docs:write`. Deleting one and bringing it back need `docs:delete`, which is a scope of its own: a pipeline may write documents all day and never delete one. A document needs a collection, so this page also creates two, which needs `collections:admin`. An account of a person needs none of them. This page uses a client with all four:

```sh
bun run create-client --name docs-keeper --scopes docs:read,docs:write,docs:delete,collections:admin
```

```output
{
  "client": {
    "id": "<docs-keeper.id>",
    "name": "docs-keeper",
    "scopes": [
      "docs:read",
      "docs:write",
      "docs:delete",
      "collections:admin"
    ],
    "created_at": "<docs-keeper.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

## 2. Two collections to move between

The collections of [Collections](collections.md), with only what is needed:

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

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "application",
  "slug": "payments",
  "name": "Payments",
  "owners": ["payments-platform"]
}
```

```http
201 Created
Location: /v1/collections/applications/payments
Content-Type: application/json

{
  "collection": {
    "id": "<payments.id>",
    "kind": "application",
    "slug": "payments",
    "address": "applications/payments",
    "name": "Payments",
    "description": null,
    "owners": ["payments-platform"],
    "default_classification": null,
    "labels": {},
    "status": "active",
    "created_at": "<payments.created>",
    "updated_at": "<payments.created>",
    "archived_at": null
  }
}
```

## 3. A document to move

A Markdown document is created as [Documents](documents.md) shows. It starts at revision 1:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/prd/reconcile.md",
  "content": "---\ntitle: \"Reconcile payments\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Reconcile payments\n\nRead the ledger, then report every difference.\n"
}
```

```http
201 Created
Location: /v1/documents/<reconcile.id>
ETag: "<reconcile.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<reconcile.id>",
    "path": "applications/checkout/prd/reconcile.md",
    "revision": 1,
    "aliases": [],
    "updated_at": "<created.at>",
    "header": {
      "collection": "applications/checkout",
      "classification": "internal"
    }
  },
  "warnings": []
}
```

The answer has the other fields of a document too; only some are shown here.

## 4. Rename it

A move is a change of the document that sends a `path` instead of fields of the header. Inside the collection it makes no version: nothing its author wrote changed, and the file is the same. The path it had becomes a former path of the document:

```http
PATCH /v1/documents/<reconcile.id>
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<reconcile.id>-r1"

{
  "path": "applications/checkout/prd/reconcile-payments.md"
}
```

```http
200 OK
ETag: "<reconcile.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<reconcile.id>",
    "path": "applications/checkout/prd/reconcile-payments.md",
    "revision": 1,
    "aliases": ["applications/checkout/prd/reconcile.md"],
    "updated_at": "<created.at>"
  },
  "warnings": []
}
```

The revision is still 1 and the time of the last change is the one of the creation. A path may be sent with fields of the header in the same request, and then the change of the header makes a version as it always does. The new path must name the same kind of file as the old one, since the file is kept as it is, and no document that is not deleted may have it.

A former path goes on resolving to the document:

```http
GET /v1/resolve?reference=/applications/checkout/prd/reconcile.md
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<reconcile.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<reconcile.id>",
    "path": "applications/checkout/prd/reconcile-payments.md",
    "revision": 1
  },
  "resolved_by": "alias"
}
```

## 5. Move it to another collection

The collection of a header follows the path of its document, so a move to another collection changes the header, and makes a version as any change of the header does. Where the file writes its `collection` line, that line is rewritten where it stands; where the file leaves it out, nothing is written, since a header may take the collection from its path:

```http
PATCH /v1/documents/<reconcile.id>
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<reconcile.id>-r1"

{
  "path": "applications/payments/runbooks/reconcile-payments.md",
  "change_note": "Reconciliation belongs to payments"
}
```

```http
200 OK
ETag: "<reconcile.id>-r2"
Content-Type: application/json

{
  "document": {
    "id": "<reconcile.id>",
    "path": "applications/payments/runbooks/reconcile-payments.md",
    "collection": "applications/payments",
    "revision": 2,
    "aliases": [
      "applications/checkout/prd/reconcile.md",
      "applications/checkout/prd/reconcile-payments.md"
    ],
    "updated_at": "<moved.at>",
    "header": {
      "collection": "applications/payments"
    }
  },
  "warnings": []
}
```

In the file, only the line of the collection was rewritten:

```http
GET /v1/documents/<reconcile.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
ETag: "<reconcile.id>-r2"

---
title: "Reconcile payments"
type: runbook
collection: applications/payments
owners: [payments-platform]
runbook: {}
id: <reconcile.id>
created: <reconcile.created>
updated: <moved.stamp>
revision: 2
---

# Reconcile payments

Read the ledger, then report every difference.
```

What a file leaves out is read where the document lives now: a file that names no `classification` takes the default of the new collection.

The collection must exist and must not be archived. An archived collection takes no document, new or moved, and the answer is a 422 about `body.path`, as it is for a creation. The collection of the header cannot be set on its own: a change that sends another collection than the one the document is in is refused, and says to send a `path`.

## 6. A former path belongs to the document that has it

A path leads to one document. When another document that is not deleted takes a path, by a creation, a move or a restoring, that path stops being a former path of the document that had it:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/prd/reconcile.md",
  "content": "---\ntitle: \"Reconcile in the shop\"\ntype: runbook\ncollection: applications/checkout\nowners: [shop]\nrunbook: {}\n---\n\n# Reconcile in the shop\n\nA runbook of its own now.\n"
}
```

```http
201 Created
Location: /v1/documents/<shop.id>
ETag: "<shop.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<shop.id>",
    "path": "applications/checkout/prd/reconcile.md",
    "revision": 1
  },
  "warnings": []
}
```

The former path now leads to the document that has it:

```http
GET /v1/resolve?reference=/applications/checkout/prd/reconcile.md
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<shop.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<shop.id>",
    "path": "applications/checkout/prd/reconcile.md",
    "revision": 1
  },
  "resolved_by": "path"
}
```

The first document keeps its other former path, `applications/checkout/prd/reconcile-payments.md`.

## 7. Delete a document

Deleting is reversible for a while, and removes nothing at once. `DELETE` answers `204`, with no body. `If-Match` may be sent, as here, and may be left out, as on every write: without it the document is deleted whatever revision it is at, and with one that names another revision nothing is deleted and the answer is the `412` of [a write that came too late](versions.md#6-a-write-that-came-too-late):

```http
DELETE /v1/documents/<shop.id>
Authorization: Bearer <token>
If-Match: "<shop.id>-r1"
```

```http
204 No Content
```

From then on the document is not found: not by its id, not by its path, and not by a former path. It leaves the lists and the search.

```http
GET /v1/documents/<shop.id>
Authorization: Bearer <token>
```

```http
404 Not Found
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/not-found",
  "title": "Not found",
  "status": 404,
  "detail": "No document exists at this path or identifier.",
  "request_id": "<gone.request.id>"
}
```

Deleting a document that is deleted already is not an error, and answers `204` again, whatever `If-Match` names: the header is read on a document that is there, not on one that is gone.

```http
DELETE /v1/documents/<shop.id>
Authorization: Bearer <token>
If-Match: "<shop.id>-r9"
```

```http
204 No Content
```

## 8. Bring it back

A deleted document keeps its row, its file, its versions and its former paths. While the retention lasts, 30 days by default, it can be brought back where it was:

```http
POST /v1/documents/<shop.id>/restore
Authorization: Bearer <token>
```

```http
200 OK
Location: /v1/documents/<shop.id>
ETag: "<shop.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<shop.id>",
    "path": "applications/checkout/prd/reconcile.md",
    "revision": 1
  }
}
```

The request has no body. The document is at the revision it had when it was deleted. Its `index_status` is `pending` and a job is queued for its revision, as for a new document; but a document that was indexed before it was deleted is found by the search again at once, and only one that was never indexed waits for the worker. A document that is not deleted is answered as it is, and nothing is written.

After the retention the document can no longer be restored, and the answer is a 409 that says when it was deleted. The setting `RETENTION_DELETED_DAYS` sets how long the retention is.

## 9. A path that was taken meanwhile

The path of a deleted document is free, and another document may take it. A restoring is then refused with a 409 whose `detail` names the document that has the path:

```http
DELETE /v1/documents/<reconcile.id>
Authorization: Bearer <token>
If-Match: "<reconcile.id>-r2"
```

```http
204 No Content
```

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/payments/runbooks/reconcile-payments.md",
  "content": "---\ntitle: \"Reconcile payments, 2027\"\ntype: runbook\ncollection: applications/payments\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Reconcile payments, 2027\n\nA new runbook on the old path.\n"
}
```

```http
201 Created
Location: /v1/documents/<newer.id>
ETag: "<newer.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<newer.id>",
    "path": "applications/payments/runbooks/reconcile-payments.md",
    "revision": 1
  },
  "warnings": []
}
```

```http
POST /v1/documents/<reconcile.id>/restore
Authorization: Bearer <token>
```

```http
409 Conflict
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/conflict",
  "title": "Conflict",
  "status": 409,
  "request_id": "<taken.request.id>"
}
```

The `detail` is not shown here because it holds the identifier of the other document. To bring the deleted document back all the same, name another path. It must be in the collection the document was deleted from, and name the same kind of file. The path the document had does not become a former path of it: that path is somebody's now.

```http
POST /v1/documents/<reconcile.id>/restore
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/payments/runbooks/reconcile.md"
}
```

```http
200 OK
Location: /v1/documents/<reconcile.id>
ETag: "<reconcile.id>-r2"
Content-Type: application/json

{
  "document": {
    "id": "<reconcile.id>",
    "path": "applications/payments/runbooks/reconcile.md",
    "collection": "applications/payments",
    "revision": 2,
    "aliases": ["applications/checkout/prd/reconcile-payments.md"]
  }
}
```

The document is back at the revision it had, with the former path nobody took.

## Where to go from here

The [versions](versions.md) page says how a document is changed and how its history is read: a move to another collection is a version, and a revert after it keeps the document where it is. The [documents](documents.md) page says how a reference is resolved. A deleted document leaves every list, and a client that may delete can ask for the documents that are deleted: the [listing](listing.md) page shows both. The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages as they are written.
