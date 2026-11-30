# Listing

A collection holds more documents than one page shows, and a person looks for one of them by what the document is: its status, its owner, a tag, the folder it is in, or a word of its title. This page shows how a list is asked for: the filters, the order, the pages, and the folders of a collection, which the portal's tree loads one level at a time.

Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. As on the other pages, the answers show the fields that matter here; a listed document has the others too, as a read of it shows.

## 1. A client that may write and delete documents

Listing needs the scope `docs:read`. The documents this page lists have to be written first, which needs `docs:write`, in a collection, which needs `collections:admin`. And the documents that are deleted are listed only to a client that may delete, which needs `docs:delete`. This page uses a client with all four:

```sh
bun run create-client --name docs-bot --scopes docs:read,docs:write,docs:delete,collections:admin
```

```output
{
  "client": {
    "id": "<docs-bot.id>",
    "name": "docs-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "docs:delete",
      "collections:admin"
    ],
    "created_at": "<docs-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

## 2. A collection and five documents to list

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

Five documents, as [Documents](documents.md) creates them. They differ in what a list filters on: the type, the status, the tags, a label, a milestone, and the folder. The last one is two folders down, which the folders of the collection count under the first of them.

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/adr/2026-11-12-use-outbox-for-events.md",
  "content": "---\ntitle: \"Use an outbox for events\"\ntype: adr\ncollection: applications/checkout\nowners: [payments-platform]\nstatus: in-review\ntags: [checkout]\nadr:\n  date: 2026-11-12\n  decision_makers: [alice]\n---\n\n# Use an outbox for events\n\nPublish through an outbox, in the transaction of the change.\n"
}
```

```http
201 Created
Location: /v1/documents/<adr.id>
ETag: "<adr.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<adr.id>",
    "path": "applications/checkout/adr/2026-11-12-use-outbox-for-events.md",
    "revision": 1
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
  "content": "---\ntitle: \"Checkout v2: asynchronous payment reconciliation\"\ntype: prd\ncollection: applications/checkout\nowners: [payments-platform]\nstatus: in-review\nstage: not-started\ntags: [checkout, reconciliation]\nmilestone: \"v2.1\"\nprd:\n  priority: P1\n---\n\n# Checkout v2: asynchronous payment reconciliation\n\nReconcile the payments of a day without blocking the checkout.\n"
}
```

```http
201 Created
Location: /v1/documents/<prd.id>
ETag: "<prd.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<prd.id>",
    "path": "applications/checkout/prd/checkout-v2.md",
    "revision": 1
  },
  "warnings": []
}
```

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [deploy]\nlabels:\n  team: payments\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n"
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
    "revision": 1
  },
  "warnings": []
}
```

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/rollout.md",
  "content": "---\ntitle: \"Roll out checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nstatus: rejected\ntags: [deploy]\nrunbook: {}\n---\n\n# Roll out checkout\n\nRoll out canary by canary, and stop at the first difference.\n"
}
```

```http
201 Created
Location: /v1/documents/<rollout.id>
ETag: "<rollout.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<rollout.id>",
    "path": "applications/checkout/runbooks/rollout.md",
    "revision": 1
  },
  "warnings": []
}
```

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/2026/rollback.md",
  "content": "---\ntitle: \"Roll back checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [deploy, rollback]\nrunbook: {}\n---\n\n# Roll back checkout\n\nRoll back to the previous image, then read the ledger.\n"
}
```

```http
201 Created
Location: /v1/documents/<rollback.id>
ETag: "<rollback.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<rollback.id>",
    "path": "applications/checkout/runbooks/2026/rollback.md",
    "revision": 1
  },
  "warnings": []
}
```

## 3. List a collection

`GET /v1/documents` answers the documents that meet the filters, one page of them, each as a read of it shows it. With nothing but `collection`, that is every document of the collection that is not deleted. The order is `sort=field:direction`; here by title, from A to Z:

```http
GET /v1/documents?collection=applications/checkout&sort=title:asc
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<prd.id>",
      "path": "applications/checkout/prd/checkout-v2.md",
      "deleted_at": null,
      "header": {
        "title": "Checkout v2: asynchronous payment reconciliation",
        "status": "in-review"
      }
    },
    {
      "id": "<deploy.id>",
      "path": "applications/checkout/runbooks/deploy.md",
      "deleted_at": null,
      "header": {
        "title": "Deploy checkout",
        "status": "draft"
      }
    },
    {
      "id": "<rollback.id>",
      "path": "applications/checkout/runbooks/2026/rollback.md",
      "deleted_at": null,
      "header": {
        "title": "Roll back checkout",
        "status": "draft"
      }
    },
    {
      "id": "<rollout.id>",
      "path": "applications/checkout/runbooks/rollout.md",
      "deleted_at": null,
      "header": {
        "title": "Roll out checkout",
        "status": "rejected"
      }
    },
    {
      "id": "<adr.id>",
      "path": "applications/checkout/adr/2026-11-12-use-outbox-for-events.md",
      "deleted_at": null,
      "header": {
        "title": "Use an outbox for events",
        "status": "in-review"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

The fields to sort by are `updated`, `created`, `title`, `milestone`, `path`, `type`, `status` and `stage`, each ascending with `:asc` and descending with `:desc`. Without `sort` the newest change comes first, the same as `updated:desc`; and without a direction, the two times are listed the newest first, and everything else ascending. Titles are compared without regard to the case of their letters, and a document that has no milestone, or no stage, comes last in an order by that field. Documents that are equal are ordered by their id, so no two documents ever trade places from one page to the next.

## 4. Filter

A document must meet every filter it is sent. A filter that is sent more than once is met by meeting any of its values. So the runbooks that carry the tag `deploy`, whether they are drafts or were rejected:

```http
GET /v1/documents?collection=applications/checkout&type=runbook&tag=deploy&status=draft&status=rejected&sort=path:asc
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<rollback.id>",
      "path": "applications/checkout/runbooks/2026/rollback.md",
      "deleted_at": null,
      "header": {
        "title": "Roll back checkout",
        "status": "draft"
      }
    },
    {
      "id": "<deploy.id>",
      "path": "applications/checkout/runbooks/deploy.md",
      "deleted_at": null,
      "header": {
        "title": "Deploy checkout",
        "status": "draft"
      }
    },
    {
      "id": "<rollout.id>",
      "path": "applications/checkout/runbooks/rollout.md",
      "deleted_at": null,
      "header": {
        "title": "Roll out checkout",
        "status": "rejected"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

By paths: `2026` comes before `deploy.md`, since paths are compared character by character.

A label is the exception: a document must have every label sent, as a selector of Kubernetes reads them. A label is written `key=value`, as in a header:

```http
GET /v1/documents?collection=applications/checkout&label=team=payments
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<deploy.id>",
      "path": "applications/checkout/runbooks/deploy.md",
      "deleted_at": null,
      "header": {
        "title": "Deploy checkout",
        "status": "draft"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

The other filters are named for what they hold: `status`, `stage`, `owner`, `classification`, `milestone` (as its header writes it), `collection` (the address of a collection, sent more than once for several), `q` (text that appears in the title or the summary, whatever the case), and `updated_after` and `updated_before` (a day, `2026-11-01`, or a date and a time with its offset; a day counts from its midnight in UTC, and the time before is left out).

A folder is `path`: a document is under a folder when its path starts with it, and the documents of the folders below are under it too. The runbooks, wherever they are:

```http
GET /v1/documents?path=applications/checkout/runbooks&sort=path:asc
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<rollback.id>",
      "path": "applications/checkout/runbooks/2026/rollback.md",
      "deleted_at": null,
      "header": {
        "title": "Roll back checkout",
        "status": "draft"
      }
    },
    {
      "id": "<deploy.id>",
      "path": "applications/checkout/runbooks/deploy.md",
      "deleted_at": null,
      "header": {
        "title": "Deploy checkout",
        "status": "draft"
      }
    },
    {
      "id": "<rollout.id>",
      "path": "applications/checkout/runbooks/rollout.md",
      "deleted_at": null,
      "header": {
        "title": "Roll out checkout",
        "status": "rejected"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

A folder is a whole name: `applications/checkout` is not the folder of a document at `applications/checkout-v2/prd/checkout-v3.md`.

## 5. Page through a list

A page holds 50 documents unless `limit` says otherwise, 200 at most. When more follow, the answer says so in `next_cursor`: send it back as `cursor`, in the same order and with the same filters, and the next page starts after the last document of this one. With `count=true`, the answer also says how many documents the filters match, on every page alike.

```http
GET /v1/documents?collection=applications/checkout&sort=path:asc&limit=2&count=true
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<adr.id>",
      "path": "applications/checkout/adr/2026-11-12-use-outbox-for-events.md",
      "deleted_at": null,
      "header": {
        "title": "Use an outbox for events",
        "status": "in-review"
      }
    },
    {
      "id": "<prd.id>",
      "path": "applications/checkout/prd/checkout-v2.md",
      "deleted_at": null,
      "header": {
        "title": "Checkout v2: asynchronous payment reconciliation",
        "status": "in-review"
      }
    }
  ],
  "next_cursor": "<page.cursor>",
  "count": 5
}
```

The cursor is opaque: a client sends it back as it came and reads nothing into it. It is made for the order of the request, and is refused with another:

```http
GET /v1/documents?collection=applications/checkout&sort=path:asc&limit=2&count=true&cursor=<page.cursor>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<rollback.id>",
      "path": "applications/checkout/runbooks/2026/rollback.md",
      "deleted_at": null,
      "header": {
        "title": "Roll back checkout",
        "status": "draft"
      }
    },
    {
      "id": "<deploy.id>",
      "path": "applications/checkout/runbooks/deploy.md",
      "deleted_at": null,
      "header": {
        "title": "Deploy checkout",
        "status": "draft"
      }
    }
  ],
  "next_cursor": "<second.cursor>",
  "count": 5
}
```

The last page ends with `"next_cursor": null`. A cursor names the last document of its page, and not a number of rows: a document written while a client pages through a list does not push the others along, so a page neither repeats a document nor skips one. This holds for every document in the order of the newest change first, which is the default, and in any other order for a document that is not written meanwhile: a document renamed while a client pages through this list by path shows where its new path puts it, which may be among the pages still to come or among those already read.

## 6. The folders of a collection

A folder tree is not read from the listing. `GET /v1/documents/folders` answers the folders directly under a collection, each with the number of documents under it, those in the folders below included. So the tree is loaded one level at a time:

```http
GET /v1/documents/folders?collection=applications/checkout
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "path": "applications/checkout",
  "folders": [
    {
      "path": "applications/checkout/adr",
      "count": 1
    },
    {
      "path": "applications/checkout/prd",
      "count": 1
    },
    {
      "path": "applications/checkout/runbooks",
      "count": 3
    }
  ]
}
```

Under `runbooks` there are three: two in the folder and one in `2026` below it. With `path`, the folders under one folder:

```http
GET /v1/documents/folders?collection=applications/checkout&path=applications/checkout/runbooks
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "path": "applications/checkout/runbooks",
  "folders": [
    {
      "path": "applications/checkout/runbooks/2026",
      "count": 1
    }
  ]
}
```

A document that is in the folder itself is no folder: `deploy.md` and `rollout.md` are not listed. The filters of the listing apply, and the folder answers only what meets them; and `path` may be sent alone, for the folders of any folder, or a kind alone (`path=applications`) for the collections that have documents.

## 7. Deleted documents

A document that is deleted leaves the lists at once. [Move, rename, delete and restore](lifecycle.md) says what a deletion keeps and for how long it can be taken back. Here the rollback runbook is deleted:

```http
DELETE /v1/documents/<rollback.id>
Authorization: Bearer <token>
If-Match: "<rollback.id>-r1"
```

```http
204 No Content
```

It is gone from the listing and from the count of its folder:

```http
GET /v1/documents/folders?collection=applications/checkout
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "path": "applications/checkout",
  "folders": [
    {
      "path": "applications/checkout/adr",
      "count": 1
    },
    {
      "path": "applications/checkout/prd",
      "count": 1
    },
    {
      "path": "applications/checkout/runbooks",
      "count": 2
    }
  ]
}
```

A client that may delete may ask for the documents that are deleted too, with `include_deleted=true`. Each of them says when it was deleted, in `deleted_at`, and a document that is not deleted says `null`. Two documents may then be at one path, as here, where the path of a deleted document is free:

```http
GET /v1/documents?path=applications/checkout/runbooks&include_deleted=true&sort=path:asc
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<rollback.id>",
      "path": "applications/checkout/runbooks/2026/rollback.md",
      "deleted_at": "<rollback.deleted_at>",
      "header": {
        "title": "Roll back checkout",
        "status": "draft"
      }
    },
    {
      "id": "<deploy.id>",
      "path": "applications/checkout/runbooks/deploy.md",
      "deleted_at": null,
      "header": {
        "title": "Deploy checkout",
        "status": "draft"
      }
    },
    {
      "id": "<rollout.id>",
      "path": "applications/checkout/runbooks/rollout.md",
      "deleted_at": null,
      "header": {
        "title": "Roll out checkout",
        "status": "rejected"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

To list the deleted documents alone, which is what the administration of the portal does, add `only_deleted=true`. It asks for deleted documents, so it needs `include_deleted=true` with it:

```http
GET /v1/documents?collection=applications/checkout&include_deleted=true&only_deleted=true
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json
Cache-Control: private, no-cache

{
  "documents": [
    {
      "id": "<rollback.id>",
      "path": "applications/checkout/runbooks/2026/rollback.md",
      "deleted_at": "<rollback.deleted_at>",
      "header": {
        "title": "Roll back checkout",
        "status": "draft"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

## 8. Who may ask for the deleted documents

The documents that are deleted are listed only to a client that may delete, since it is the one that may bring one back. A client that may only read gets the same listing as before, without them, and is refused when it asks for them. A client that may read, for the refusal:

```sh
bun run create-client --name docs-reader --scopes docs:read
```

```output
{
  "client": {
    "id": "<docs-reader.id>",
    "name": "docs-reader",
    "scopes": [
      "docs:read"
    ],
    "created_at": "<docs-reader.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<reader.token>"
}
```

```http
GET /v1/documents?collection=applications/checkout&include_deleted=true
Authorization: Bearer <reader.token>
```

```http
403 Forbidden
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/forbidden",
  "title": "Forbidden",
  "status": 403,
  "detail": "This route needs the scope \"docs:delete\". The caller has: docs:read.",
  "request_id": "<refused.request.id>"
}
```

An account of a person may do all of it, as on every route.

## 9. What is refused

A parameter the route does not read, a value that is not one of its kind, and two filters that disagree are a 400 with one issue per field. So is an order by a field the list does not know:

```http
GET /v1/documents?collection=applications/checkout&sort=name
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
  "instance": "/v1/documents",
  "errors": [
    {
      "path": "query.sort",
      "message": "is not a field a list sorts by, with its direction. Write one of updated, created, title, milestone, path, type, status, stage, followed by :asc or :desc, as title:asc"
    }
  ],
  "request_id": "<sort.request.id>"
}
```

A cursor is made for one order. Sent with another, it is refused, naming the cursor, since the page it would start is not the one the client is walking:

```http
GET /v1/documents?collection=applications/checkout&sort=title:asc&cursor=<page.cursor>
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
  "instance": "/v1/documents",
  "errors": [
    {
      "path": "query.cursor",
      "message": "is not a cursor this service gave. Send the next_cursor of an answer as it is"
    }
  ],
  "request_id": "<cursor.request.id>"
}
```

## Where to go from here

The [documents](documents.md) page says how a document is created and read, the [versions](versions.md) page how it is changed, and [Move, rename, delete and restore](lifecycle.md) what a deletion keeps. Keyword search, which takes the same filters, comes to this guide with its release.
