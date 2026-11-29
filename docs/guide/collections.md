# Collections

A document lives in exactly one collection: a context of kind `initiative`, `application` or `infrastructure`. A collection is addressed as `<segment>/<slug>`, with one segment per kind: `initiatives/`, `applications/` and `infrastructure/`. That address is the first two segments of the path of every document in the collection, and it is what a header names in its `collection` field and in the relations of its block.

This page shows the five operations on collections. Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown.

## 1. A client that may manage collections

Reading a collection needs the scope `docs:read`. Creating, changing and archiving one needs `collections:admin`. A client that does both needs both scopes. An account of a person needs none, because an account holds every scope. This page uses a client:

```sh
bun run create-client --name catalog-bot --scopes docs:read,collections:admin
```

```output
{
  "client": {
    "id": "<catalog-bot.id>",
    "name": "catalog-bot",
    "scopes": [
      "docs:read",
      "collections:admin"
    ],
    "created_at": "<catalog-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

## 2. Create a collection

The kind, the slug and the fields travel as JSON:

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "application",
  "slug": "checkout",
  "name": "Checkout",
  "description": "The checkout service and its contracts with ledger, pricing and the message bus.",
  "owners": ["payments-platform"],
  "default_classification": "confidential",
  "labels": { "team": "payments" }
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
    "description": "The checkout service and its contracts with ledger, pricing and the message bus.",
    "owners": ["payments-platform"],
    "default_classification": "confidential",
    "labels": { "team": "payments" },
    "status": "active",
    "created_at": "<created>",
    "updated_at": "<created>",
    "archived_at": null
  }
}
```

A kind is written in two ways, and both are fixed. In JSON, `kind` is `initiative`, `application` or `infrastructure`. In a URL the same kind is its address segment, `initiatives`, `applications` or `infrastructure`, as in the `Location` header above. Every answer carries `address`, the segment and the slug joined, so a client never needs the table that matches one spelling to the other.

The fields:

- `slug` is lowercase letters, digits and hyphens, starting with a letter or a digit, 63 characters at most. It is chosen once: it never changes, and it is never given to another collection of the same kind, not even after the collection is archived.
- `name` is 1 to 300 characters. `description` may be left out, and is 500 characters at most.
- `owners` holds 1 to 10 slugs: lowercase letters, digits, dots, underscores and hyphens, starting with a letter or a digit. Each appears once.
- `default_classification` may be left out, or be one of `public`, `internal`, `confidential` and `restricted`. A document of the collection whose header names no classification takes it; left out, such a document is `internal`.
- `labels` are key and value pairs in the syntax of Kubernetes labels, as on a document: at most 50 of them.

A key the request does not know is refused with a 400, so a misspelt field is never dropped in silence. So is a text the store could not give back as it was sent, such as one with a null character.

## 3. List and read

`GET /v1/collections` returns every collection, archived ones included, ordered by kind and then by slug. A second collection, with only what is needed, shows what the service answers for the rest:

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "infrastructure",
  "slug": "kafka",
  "name": "Kafka",
  "owners": ["platform"]
}
```

```http
201 Created
Location: /v1/collections/infrastructure/kafka
Content-Type: application/json

{
  "collection": {
    "id": "<kafka.id>",
    "kind": "infrastructure",
    "slug": "kafka",
    "address": "infrastructure/kafka",
    "name": "Kafka",
    "description": null,
    "owners": ["platform"],
    "default_classification": null,
    "labels": {},
    "status": "active",
    "created_at": "<kafka.created_at>",
    "updated_at": "<kafka.created_at>",
    "archived_at": null
  }
}
```

There are few collections, so the list is not paged:

```http
GET /v1/collections
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "collections": [
    {
      "id": "<checkout.id>",
      "kind": "application",
      "slug": "checkout",
      "address": "applications/checkout",
      "name": "Checkout",
      "description": "The checkout service and its contracts with ledger, pricing and the message bus.",
      "owners": ["payments-platform"],
      "default_classification": "confidential",
      "labels": { "team": "payments" },
      "status": "active",
      "created_at": "<created>",
      "updated_at": "<created>",
      "archived_at": null
    },
    {
      "id": "<kafka.id>",
      "kind": "infrastructure",
      "slug": "kafka",
      "address": "infrastructure/kafka",
      "name": "Kafka",
      "description": null,
      "owners": ["platform"],
      "default_classification": null,
      "labels": {},
      "status": "active",
      "created_at": "<kafka.created_at>",
      "updated_at": "<kafka.created_at>",
      "archived_at": null
    }
  ]
}
```

With `kind`, written as the segment, the list holds only that kind:

```http
GET /v1/collections?kind=infrastructure
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "collections": [
    {
      "id": "<kafka.id>",
      "kind": "infrastructure",
      "slug": "kafka",
      "address": "infrastructure/kafka",
      "name": "Kafka",
      "description": null,
      "owners": ["platform"],
      "default_classification": null,
      "labels": {},
      "status": "active",
      "created_at": "<kafka.created_at>",
      "updated_at": "<kafka.created_at>",
      "archived_at": null
    }
  ]
}
```

One collection is read at its address:

```http
GET /v1/collections/applications/checkout
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "collection": {
    "id": "<checkout.id>",
    "kind": "application",
    "slug": "checkout",
    "address": "applications/checkout",
    "name": "Checkout",
    "description": "The checkout service and its contracts with ledger, pricing and the message bus.",
    "owners": ["payments-platform"],
    "default_classification": "confidential",
    "labels": { "team": "payments" },
    "status": "active",
    "created_at": "<created>",
    "updated_at": "<created>",
    "archived_at": null
  }
}
```

## 4. Change a collection

`PATCH` sends only what changes, and a field left out stays as it is:

```http
PATCH /v1/collections/applications/checkout
Authorization: Bearer <token>
Content-Type: application/json

{
  "description": "The checkout service: its API, its outbox relay, and its contracts with ledger, pricing and the message bus.",
  "labels": { "team": "payments", "app.kubernetes.io/name": "checkout" }
}
```

```http
200 OK
Content-Type: application/json

{
  "collection": {
    "id": "<checkout.id>",
    "kind": "application",
    "slug": "checkout",
    "address": "applications/checkout",
    "name": "Checkout",
    "description": "The checkout service: its API, its outbox relay, and its contracts with ledger, pricing and the message bus.",
    "owners": ["payments-platform"],
    "default_classification": "confidential",
    "labels": { "team": "payments", "app.kubernetes.io/name": "checkout" },
    "status": "active",
    "created_at": "<created>",
    "updated_at": "<changed>",
    "archived_at": null
  }
}
```

The body needs at least one of `name`, `description`, `owners`, `default_classification` and `labels`. `kind` and `slug` are refused: they never change. `status` is refused too: a collection is archived, not edited into another status.

Three of the fields can be set to `null`, which clears them: `description`, `default_classification` and `labels`. `name` and `owners` always need a value.

```http
PATCH /v1/collections/applications/checkout
Authorization: Bearer <token>
Content-Type: application/json

{
  "description": null,
  "labels": null
}
```

```http
200 OK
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
    "default_classification": "confidential",
    "labels": {},
    "status": "active",
    "created_at": "<created>",
    "updated_at": "<cleared>",
    "archived_at": null
  }
}
```

A change that changes nothing is not an error, and it writes nothing. `updated_at` is still the time of the change before:

```http
PATCH /v1/collections/applications/checkout
Authorization: Bearer <token>
Content-Type: application/json

{
  "name": "Checkout"
}
```

```http
200 OK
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
    "default_classification": "confidential",
    "labels": {},
    "status": "active",
    "created_at": "<created>",
    "updated_at": "<cleared>",
    "archived_at": null
  }
}
```

## 5. Archive a collection

`DELETE` archives; nothing is removed:

```http
DELETE /v1/collections/infrastructure/kafka
Authorization: Bearer <token>
```

```http
204 No Content
```

The collection stays where it was, and says that it is archived:

```http
GET /v1/collections/infrastructure/kafka
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "collection": {
    "id": "<kafka.id>",
    "kind": "infrastructure",
    "slug": "kafka",
    "address": "infrastructure/kafka",
    "name": "Kafka",
    "description": null,
    "owners": ["platform"],
    "default_classification": null,
    "labels": {},
    "status": "archived",
    "created_at": "<kafka.created_at>",
    "updated_at": "<archived>",
    "archived_at": "<archived>"
  }
}
```

Archiving a collection that is archived already answers `204` again and changes nothing. Its slug stays taken for good:

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "infrastructure",
  "slug": "kafka",
  "name": "Kafka again",
  "owners": ["platform"]
}
```

```http
409 Conflict
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/conflict",
  "title": "Conflict",
  "status": 409,
  "detail": "The collection infrastructure/kafka is archived, and the slug of a collection is never reused. Choose another slug",
  "instance": "/v1/collections",
  "request_id": "<conflict.request.id>"
}
```

## What an archive means

An archived collection takes no new document. The documents that are in it stay readable and searchable, and a header in another collection may still name an archived collection in its block, because the collection exists. This version of the API has no operation that takes an archive back.

## What a header may name

The header of a document names collections twice: in its own `collection` field, and in the relations of its block, such as the `applications` of an architecture document or the `initiative` of a PRD. On every write, the service checks each of them against the collections that exist:

- A header that names a collection that does not exist is refused. The issue names the field and its line and column in the file, as the issues of any other invalid header do.
- A new document cannot be placed in an archived collection. The header is refused at its `collection` field, and the path of the document is where that is put right.
- A document that exists already is not refused when its collection is archived later.

The routes that write a document arrive with the next slice of release R1, and their page will show the request and the answer. The checks above are in place and tested against the database. Until those routes exist, there is one thing to know: a document needs a collection, so the collections come first.

## Where to go from here

The [quick start](quick-start.md) makes the first token and an account. The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages as they are written.
