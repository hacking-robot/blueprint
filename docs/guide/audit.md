# The audit log

Every write makes an event: who did what, when, to which document, and what changed. Creating a collection, making a client, creating a document, replacing its file, changing its header, moving it, deleting it and bringing it back are all in the log, and so is a service client that tried to approve a document. A change of status is said from what and to what, and an approval names who approved and when. Administrators read the log with `GET /v1/audit`: by document, by client, by actor, by action and by time range.

Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown, against a real service, a real database and a real object store. A value in angle brackets, such as `<token>`, changes from one run to the next. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client that may read the log

Reading the log is administration: a service client needs the scope `admin`. An account of a person needs no scope, so the activity of a document is open to everyone who can sign in.

```sh
bun run create-client --name auditor --scopes docs:read,docs:write,collections:admin,admin
```

```output
{
  "client": {
    "id": "<auditor.id>",
    "name": "auditor",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin",
      "admin"
    ],
    "created_at": "<auditor.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

The command made an event of its own, `client.created`. It names the person at the keyboard as `cli:` and the name of their account of the operating system, since no client has acted yet.

## 2. Writes make events

A collection and a document, as [Collections](collections.md) and [Documents](documents.md) show them:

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
  "path": "applications/checkout/runbooks/rotate-keys.md",
  "content": "---\ntitle: \"Rotate the keys\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nsummary: >-\n  Rotate the keys of the checkout service without an outage.\nrunbook: {}\n---\n\n# Rotate the keys\n\nRotate a key a day before the old one stops working, and keep both in the configuration meanwhile.\n"
}
```

```http
201 Created
Location: /v1/documents/<keys.id>
ETag: "<keys.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<keys.id>",
    "path": "applications/checkout/runbooks/rotate-keys.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

Then a change of the status of the document:

```http
PATCH /v1/documents/<keys.id>
Authorization: Bearer <token>
Content-Type: application/json

{
  "header": {
    "status": "in-review"
  },
  "change_note": "Ready for review"
}
```

```http
200 OK
ETag: "<keys.id>-r2"
Content-Type: application/json

{
  "document": {
    "id": "<keys.id>",
    "path": "applications/checkout/runbooks/rotate-keys.md",
    "revision": 2,
    "header": {
      "status": "in-review"
    }
  },
  "warnings": []
}
```

## 3. The activity of a document

Send the identifier of a document, and the log answers its events alone, the newest first:

```http
GET /v1/audit?document=<keys.id>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [
    {
      "id": "<reviewed.event>",
      "ts": "<reviewed.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.updated",
      "document_id": "<keys.id>",
      "revision": 2,
      "request_id": "<reviewed.request>",
      "detail": {
        "kind": "header",
        "from_revision": 1,
        "revision": 2,
        "change_note": "Ready for review",
        "authors": ["auditor"],
        "size_bytes": 434,
        "sha256": "<reviewed.sha>",
        "fields": ["status"],
        "status": {
          "from": "draft",
          "to": "in-review"
        }
      }
    },
    {
      "id": "<created.event>",
      "ts": "<created.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.created",
      "document_id": "<keys.id>",
      "revision": 1,
      "request_id": "<created.request>",
      "detail": {
        "document": {
          "id": "<keys.id>",
          "path": "applications/checkout/runbooks/rotate-keys.md",
          "collection": "applications/checkout",
          "type": "runbook",
          "title": "Rotate the keys",
          "status": "draft"
        },
        "authors": ["auditor"],
        "media_type": "text/markdown",
        "size_bytes": 416,
        "sha256": "<created.sha>"
      }
    }
  ],
  "next_cursor": null
}
```

An event has nine fields:

- `ts` is when it happened, by the clock of the database: the moment the write that made it began.
- `client_id` is the service client that acted, and `actor` the name of the account or of the client. A person has a name and no client, so `client_id` is `null` for a person.
- `action` is one of eighteen: `collection.created`, `collection.updated`, `collection.archived`, `client.created`, `client.revoked`, `document.created`, `document.updated`, `document.moved`, `document.reverted`, `document.deleted`, `document.restored`, `document.approval_refused`, `asset.created`, `asset.updated`, `asset.renamed`, `asset.deleted`, `asset.restored` and `job.retried`. The reference lists them with the parameter `action`.
- `document_id` and `revision` name the document the event is about and the revision the write left it at. An event about a collection, a client or a job has no document, and a refused approval left the document at no revision: both are `null` then.
- `request_id` is the identifier of the request that made the event. The answer of that request carried it in `X-Request-Id`, so a line of the log of the service is found by it.
- `detail` depends on the action. Here the change of status is in it as `status`, from what and to what, with `fields` naming the fields of the header that changed. An approval carries `approved_by` and `approved_at`.

The events of a document stay in the log after it is deleted, and its deletion and its restoring are among them.

## 4. By action, by client and by actor

Across two filters an event must meet both. Within `actor` or `action`, which may be sent more than once, it meets any of the values.

```http
GET /v1/audit?document=<keys.id>&action=document.created
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [
    {
      "id": "<created.event>",
      "ts": "<created.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.created",
      "document_id": "<keys.id>",
      "revision": 1,
      "request_id": "<created.request>",
      "detail": {
        "document": {
          "id": "<keys.id>",
          "path": "applications/checkout/runbooks/rotate-keys.md",
          "collection": "applications/checkout",
          "type": "runbook",
          "title": "Rotate the keys",
          "status": "draft"
        },
        "authors": ["auditor"],
        "media_type": "text/markdown",
        "size_bytes": 416,
        "sha256": "<created.sha>"
      }
    }
  ],
  "next_cursor": null
}
```

`client` takes the identifier of a service client. This page leaves out the event of the collection it created, to keep to the document:

```http
GET /v1/audit?client=<auditor.id>&action=document.updated&action=document.created&limit=1
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [
    {
      "id": "<reviewed.event>",
      "ts": "<reviewed.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.updated",
      "document_id": "<keys.id>",
      "revision": 2,
      "request_id": "<reviewed.request>",
      "detail": {
        "kind": "header",
        "from_revision": 1,
        "revision": 2,
        "change_note": "Ready for review",
        "authors": ["auditor"],
        "size_bytes": 434,
        "sha256": "<reviewed.sha>",
        "fields": ["status"],
        "status": {
          "from": "draft",
          "to": "in-review"
        }
      }
    }
  ],
  "next_cursor": "<page.cursor>"
}
```

`limit` asked for one event and two matched, so a page follows. Send the `next_cursor` of the answer as `cursor` for it:

```http
GET /v1/audit?client=<auditor.id>&action=document.updated&action=document.created&limit=1&cursor=<page.cursor>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [
    {
      "id": "<created.event>",
      "ts": "<created.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.created",
      "document_id": "<keys.id>",
      "revision": 1,
      "request_id": "<created.request>",
      "detail": {
        "document": {
          "id": "<keys.id>",
          "path": "applications/checkout/runbooks/rotate-keys.md",
          "collection": "applications/checkout",
          "type": "runbook",
          "title": "Rotate the keys",
          "status": "draft"
        },
        "authors": ["auditor"],
        "media_type": "text/markdown",
        "size_bytes": 416,
        "sha256": "<created.sha>"
      }
    }
  ],
  "next_cursor": null
}
```

A page holds 50 events unless `limit` says otherwise, 200 at most. A walk neither repeats nor skips an event that is not written meanwhile: a page starts after the last event of the page before, in the same order.

`actor` takes a name, which is how a person is found, since a person has no client:

```http
GET /v1/audit?actor=auditor&action=document.updated
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [
    {
      "id": "<reviewed.event>",
      "ts": "<reviewed.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.updated",
      "document_id": "<keys.id>",
      "revision": 2,
      "request_id": "<reviewed.request>",
      "detail": {
        "kind": "header",
        "from_revision": 1,
        "revision": 2,
        "change_note": "Ready for review",
        "authors": ["auditor"],
        "size_bytes": 434,
        "sha256": "<reviewed.sha>",
        "fields": ["status"],
        "status": {
          "from": "draft",
          "to": "in-review"
        }
      }
    }
  ],
  "next_cursor": null
}
```

## 5. By time range

`from` and `to` take a day, `2026-11-29`, or a date and a time with its offset, `2026-11-29T10:00:00Z`. A day counts from its midnight in UTC. An event is in the range from `from` itself, and up to but not including `to`, so that two ranges in a row share no event. With the times of the two events above:

```http
GET /v1/audit?document=<keys.id>&from=<created.ts>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [
    {
      "id": "<reviewed.event>",
      "ts": "<reviewed.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.updated",
      "document_id": "<keys.id>",
      "revision": 2,
      "request_id": "<reviewed.request>",
      "detail": {
        "kind": "header",
        "from_revision": 1,
        "revision": 2,
        "change_note": "Ready for review",
        "authors": ["auditor"],
        "size_bytes": 434,
        "sha256": "<reviewed.sha>",
        "fields": ["status"],
        "status": {
          "from": "draft",
          "to": "in-review"
        }
      }
    },
    {
      "id": "<created.event>",
      "ts": "<created.ts>",
      "client_id": "<auditor.id>",
      "actor": "auditor",
      "action": "document.created",
      "document_id": "<keys.id>",
      "revision": 1,
      "request_id": "<created.request>",
      "detail": {
        "document": {
          "id": "<keys.id>",
          "path": "applications/checkout/runbooks/rotate-keys.md",
          "collection": "applications/checkout",
          "type": "runbook",
          "title": "Rotate the keys",
          "status": "draft"
        },
        "authors": ["auditor"],
        "media_type": "text/markdown",
        "size_bytes": 416,
        "sha256": "<created.sha>"
      }
    }
  ],
  "next_cursor": null
}
```

```http
GET /v1/audit?document=<keys.id>&to=<created.ts>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "events": [],
  "next_cursor": null
}
```

The creation itself is left out by `to`. When a time is written with a `+` in its offset, as `2026-11-29T10:00:00+02:00`, the `+` is sent as `%2B`, since a `+` in a query string is a space.

## 6. What is refused

`to` has to be after `from`, since no event can be between a time and itself:

```http
GET /v1/audit?document=<keys.id>&from=<reviewed.ts>&to=<created.ts>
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
  "instance": "/v1/audit",
  "request_id": "<range.request>",
  "errors": [
    {
      "path": "query.to",
      "message": "is not after from, so no event can be between them. The time in to is left out of the range"
    }
  ]
}
```

Also refused with `400`: a parameter the route does not read; an identifier of a document or of a client that is no UUID; an `action` that is not one of the eighteen, or an `actor` that is empty; a time outside the years `0001` to `9999` in UTC; a `limit` out of range; and a `cursor` that is not the `next_cursor` of an answer of the audit, as one written by hand or the `next_cursor` of another listing. A document, a client or an actor that does not exist is no error: the page is empty. A service client without the `admin` scope is answered `403`.
