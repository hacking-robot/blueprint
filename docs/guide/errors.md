# Errors

When a request fails, the service answers with a **problem details document** (RFC 9457): JSON that says what kind of problem it is, what happened, and where. It is the same shape for every error and every route, so a client handles them all one way.

This page shows each status the service answers with, and what to do about it. Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well. The commands call the service at `$BLUEPRINT_URL` with the token of the page in `$BLUEPRINT_TOKEN`:

```sh
export BLUEPRINT_URL=http://localhost:3000
export BLUEPRINT_TOKEN=<token>
```

## 1. A client, a collection and a document

```sh
bun run create-client --name notes-bot --scopes docs:read,docs:write,collections:admin
```

```output
{
  "client": {
    "id": "<notes-bot.id>",
    "name": "notes-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin"
    ],
    "created_at": "<notes-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

This client cannot search: it has no scope `search`, which section 5 makes use of.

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
    "address": "applications/checkout",
    "status": "active"
  }
}
```

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n"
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

## 2. The shape of an error

A document that does not exist:

```http
GET /v1/documents/0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111
Authorization: Bearer <token>
```

```http
404 Not Found
Content-Type: application/problem+json
X-Request-Id: <missing.request.id>

{
  "type": "https://blueprint.example/problems/not-found",
  "title": "Not found",
  "status": 404,
  "detail": "No document exists at this path or identifier.",
  "instance": "/v1/documents/0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111",
  "request_id": "<missing.request.id>"
}
```

| Field | Holds |
|---|---|
| `type` | A stable address that names the kind of problem. There are eleven: `request-validation`, `unauthorized`, `forbidden`, `not-found`, `conflict`, `precondition-failed`, `payload-too-large`, `unsupported-media-type`, `validation`, `internal` and `request-timeout`. Branch on this, not on the words |
| `title` | The name of the kind, or of what went wrong in a few words |
| `status` | The HTTP status, again |
| `detail` | What happened, in a sentence written to be read. Absent when there is nothing to add to the title, as when fields are at fault or the service failed |
| `instance` | The path of the request that failed |
| `request_id` | The identifier of the request, also sent in the `X-Request-Id` header. Quote it when reporting an error |
| `errors` | One entry per field that failed: its `path`, a `message`, and, for a field of a Markdown header, its `line` and `column` in the file. Absent when no field in particular is at fault |

A `path` names a field from where the request holds it: `body.path`, `query.limit`, `param.id`, or a field of a header as `status` and `runbook.applications.0`. A line and a column are counted from 1. A column counts UTF-16 code units, as an editor does, so a character outside the Basic Multilingual Plane takes two.

The media type is `application/problem+json`.

## 3. The request id

Every answer carries an `X-Request-Id` header, and every error repeats it in its body. The service makes one for each request, and a client may send its own, which lets a log of the client and a log of the service be read together:

```http
GET /v1/documents?limit=ten
Authorization: Bearer <token>
X-Request-Id: release-2026-12-04-4711
```

```http
400 Bad Request
Content-Type: application/problem+json
X-Request-Id: release-2026-12-04-4711

{
  "type": "https://blueprint.example/problems/request-validation",
  "title": "Request validation failed",
  "status": 400,
  "detail": "The request does not match the API schema.",
  "errors": [
    {
      "path": "query.limit",
      "message": "Invalid input: expected number, received NaN"
    }
  ],
  "instance": "/v1/documents",
  "request_id": "release-2026-12-04-4711"
}
```

Write it with letters, digits, `-`, `_` and `=`, 255 characters at most. Anything else is replaced by one of the service.

## 4. 400: the request does not match

The request is not one the route can read. Nothing is written, and the same request sent again fails the same way, so there is nothing to retry: `errors` names each field to fix.

A body that is not JSON, or is empty where one is needed:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{"path": "applications/checkout/runbooks/rollback.md", "content":
```

```http
400 Bad Request
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/request-validation",
  "title": "Malformed JSON in request body",
  "status": 400,
  "errors": [
    {
      "path": "body",
      "message": "Malformed JSON in request body"
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<malformed.request.id>"
}
```

A field of the body of the wrong kind, or missing. Everything wrong is listed at once:

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "team",
  "slug": 7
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
  "errors": [
    {
      "path": "body.kind",
      "message": "Invalid option: expected one of \"initiative\"|\"application\"|\"infrastructure\""
    },
    {
      "path": "body.slug",
      "message": "Invalid input: expected string, received number"
    },
    {
      "path": "body.name",
      "message": "Invalid input: expected string, received undefined"
    },
    {
      "path": "body.owners",
      "message": "Invalid input: expected array, received undefined"
    }
  ],
  "instance": "/v1/collections",
  "request_id": "<shape.request.id>"
}
```

A query parameter of the wrong kind was the first example of this page. Four more:

```http
GET /v1/documents?limit=1&limit=2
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
  "errors": [
    {
      "path": "query.limit",
      "message": "was sent more than once. Send it once"
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<twice.request.id>"
}
```

A parameter may be sent more than once only where [Listing](listing.md) says so: a filter such as `status` or `tag`. On a route that reads a query parameter, one it does not read is refused too, at `query`. A route that reads none, as `GET /v1/whoami`, leaves what it was sent alone.

```http
GET /v1/documents?cursor=abc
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
  "errors": [
    {
      "path": "query.cursor",
      "message": "is not a cursor this service gave. Send the next_cursor of an answer as it is"
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<cursor.request.id>"
}
```

A cursor is opaque: send `next_cursor` back as it is, with the same filters and the same order. It is made for one order, and one made for another order is refused; so is one that is no cursor at all, as `abc`.

A path parameter that is not what it must be:

```http
GET /v1/documents/not-a-uuid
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
  "errors": [
    {
      "path": "param.id",
      "message": "must be a UUID"
    }
  ],
  "instance": "/v1/documents/not-a-uuid",
  "request_id": "<param.request.id>"
}
```

## 5. 401 and 403: credentials and scopes

A 401 says the caller is not known: no credentials, credentials not recognised, or a scheme the service does not take. [Credentials and scopes](credentials.md) shows the three answers.

A 403 says the caller is known and may not do this. The `detail` names the scope the route needs and those the caller has:

```http
GET /v1/search?q=pipeline
Authorization: Bearer <token>
```

```http
403 Forbidden
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/forbidden",
  "title": "Forbidden",
  "status": 403,
  "detail": "This route needs the scope \"search\". The caller has: docs:read, docs:write, collections:admin.",
  "instance": "/v1/search",
  "request_id": "<scope.request.id>"
}
```

No operation changes the scopes of a client: make another client with the scope. The other 403 is the approval of a document by a service client, which no scope allows; its `errors` name the `status` field, with its place in a Markdown file.

## 6. 404 and 409: nothing there, and something there already

A 404 means no route, or nothing live at this identifier, path or name: a document, a version, an asset, a collection, a client or a job. The first answer of this page shows it. A method that a path does not take is a 404 too, as `DELETE` on the content of a document.

A 409 means the request wants to create what exists already, or to do what can no longer be done. A path that a document which is not deleted has:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout again\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Deploy checkout\n"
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
  "request_id": "<taken.request.id>"
}
```

Nothing is written, and the document that has the path is not changed. To write to that document, resolve the path to find it and replace its content with `If-Match`, as [Versions](versions.md) shows. The other 409s are of the same kind: a collection, a client or an asset of a name that exists, the asset on an upload or a rename; an id a header chooses that a document has; a slug of an archived collection (never reused); a restoring after the retention has passed, of an asset whose document is deleted, or to a path or a name that another took meanwhile; and the retrying of a job that is not dead.

## 7. 412: a write that came too late

A write sent with `If-Match` is refused when the document, or the asset, has moved on from the revision the `ETag` names. Nothing is written, and the change that landed first stays:

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r9"

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, read the report, then sign off the release.\n"
}
```

```http
412 Precondition Failed
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/precondition-failed",
  "title": "Precondition failed",
  "status": 412,
  "detail": "If-Match does not hold the ETag of the current revision. The document is at revision 1, whose ETag is \"<deploy.id>-r1\". Read it again, and send that ETag",
  "instance": "/v1/documents/<deploy.id>/content",
  "request_id": "<late.request.id>"
}
```

The `detail` names the current revision and its `ETag`. What to do depends on what changed:

- Read the document again. If the change you wanted still applies to what it says now, merge it and send the file with the new `ETag`.
- If another writer made the same change, there is nothing to do.
- To write over whatever is there, leave `If-Match` out or send `*`: the last write wins.

A weak `ETag` (`W/"…"`) never matches, nor does a value that is not an `ETag`: both are answered 412.

## 8. 413 and 415: too large, and in a form the route does not read

A 413 names the limit in its `detail`. A document may be 2 MiB, measured as it will be stored, with the lines the service writes into its header. A file that is a little under the limit as you send it can be a little over once stamped. An asset may be 25 MiB, and a request body 12 MiB and 128 KiB.

The file below has a header of seven lines and then 2,100,000 bytes of `a`, more than a document may be:

```sh
{ printf '{"path":"applications/checkout/runbooks/big.md","content":"---\\ntitle: Big\\ntype: runbook\\nowners: [payments-platform]\\nrunbook: {}\\n---\\n\\n'; head -c 2100000 /dev/zero | tr '\0' a; printf '"}'; } | curl -sS -X POST "$BLUEPRINT_URL/v1/documents" -H "Authorization: Bearer $BLUEPRINT_TOKEN" -H "Content-Type: application/json" --data-binary @-
```

```output
{"type":"https://blueprint.example/problems/payload-too-large","title":"Payload too large","status":413,"detail":"The document is 2100074 bytes, and a document may be at most 2097152 bytes","instance":"/v1/documents","request_id":"<document.request.id>"}
```

The number is the size of the file as it was sent. The limit is applied to the file as it will be stored too, so a file that is under the limit as you send it can be over it once the service has written its four lines in. The same header with 2,097,026 bytes of `a` is 52 bytes under the limit as it is sent:

```sh
{ printf '{"path":"applications/checkout/runbooks/big.md","content":"---\\ntitle: Big\\ntype: runbook\\nowners: [payments-platform]\\nrunbook: {}\\n---\\n\\n'; head -c 2097026 /dev/zero | tr '\0' a; printf '"}'; } | curl -sS -X POST "$BLUEPRINT_URL/v1/documents" -H "Authorization: Bearer $BLUEPRINT_TOKEN" -H "Content-Type: application/json" --data-binary @-
```

```output
{"type":"https://blueprint.example/problems/payload-too-large","title":"Payload too large","status":413,"detail":"The document is 2097203 bytes, and a document may be at most 2097152 bytes","instance":"/v1/documents","request_id":"<stamped.request.id>"}
```

The four lines the service stamps take 103 bytes, which put the stored file over. Count with them.

A body larger than the service reads at all is refused before it is parsed, whatever it holds. Here 12,713,985 spaces are sent where a JSON body is expected:

```sh
head -c 12713985 /dev/zero | tr '\0' ' ' | curl -sS -X PATCH "$BLUEPRINT_URL/v1/documents/<deploy.id>" -H "Authorization: Bearer $BLUEPRINT_TOKEN" -H "Content-Type: application/json" --data-binary @-
```

```output
{"type":"https://blueprint.example/problems/payload-too-large","title":"Payload too large","status":413,"detail":"The request body is larger than the 12713984 bytes the service reads","instance":"/v1/documents/<deploy.id>","request_id":"<body.request.id>"}
```

The limits are settings of the service, so the numbers in the answers are the ones to read. Far above them stands a limit of the server itself: a body over that is cut off with an empty 413, and no document.

A 415 says the `Content-Type` is not one the route reads. A Markdown file sent as Markdown is not JSON:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: text/markdown

---
title: "Roll back checkout"
type: runbook
owners: [payments-platform]
runbook: {}
---

# Roll back checkout
```

```http
415 Unsupported Media Type
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/unsupported-media-type",
  "title": "Unsupported media type",
  "status": 415,
  "detail": "Send the document as JSON, with a Content-Type of application/json, or as multipart/form-data.",
  "instance": "/v1/documents",
  "request_id": "<markdown.request.id>"
}
```

The `detail` says what to send. A document travels as JSON, with its file in `content`, or as `multipart/form-data`, and so does an asset file. Every other body is JSON, and a missing `Content-Type` is refused as a wrong one. The name of a media type is read without regard to its case, and a parameter such as `; charset=utf-8` is allowed.

## 9. 422: well formed, but against a rule

A 422 is a request the route could read and the service refuses. The `errors` say which field and why: a header that breaks a rule of [the header](header.md), a file whose bytes are not those of its type, an asset of a refused kind, or a reference that names a collection that does not exist. For a field of a Markdown header the issue carries its line and column; for a header sent as JSON it carries its path alone:

```http
PATCH /v1/documents/<deploy.id>
Authorization: Bearer <token>
Content-Type: application/json

{
  "header": {
    "status": "blessed"
  }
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
      "message": "must be one of: draft, in-review, approved, rejected, withdrawn, superseded, deprecated"
    }
  ],
  "instance": "/v1/documents/<deploy.id>",
  "request_id": "<blessed.request.id>"
}
```

Like a 400, nothing is written and the same request fails again: fix what the `errors` name.

## 10. 500 and 503: the service failed, or did not answer in time

Neither can be shown, since neither is made by a request that is wrong. Both are problem documents too.

A **500** is a fault of the service or of its stores. Its body names the kind (`internal`) and the request, and nothing more: what happened is in the log of the service, under the `request_id`. Send the request again later; if it fails the same way, it is a fault to report, with that identifier.

A **503** with the type `request-timeout` means the request was not answered within its time: 30 seconds on every route but the upload and the replacement of an asset, which have 5 minutes. **A write that times out may still have been written**, since the time can run out while the service is storing: read the document before you send the write again, as the next section says. A 503 from `GET /readyz` is not a problem document but the readiness report, which names the dependency that does not answer.

## 11. What to do about each

| Status | The kind (`type`) | What to do |
|---|---|---|
| 400 | `request-validation` | Fix the request where `errors` say. Do not send it again as it is |
| 401 | `unauthorized` | Send credentials, the right ones, with the scheme `Bearer` or `Basic`. A token that worked and no longer does was revoked |
| 403 | `forbidden` | Use a client that holds the scope named, or an account. An approval needs a person |
| 404 | `not-found` | Check the identifier, the path or the route. A document may have moved: its former path still resolves |
| 409 | `conflict` | The thing you want to make exists: read it and change it instead. Past a retention, nothing can be done |
| 412 | `precondition-failed` | Read again, merge, and send the `ETag` of what you read |
| 413 | `payload-too-large` | Send less. The limit is in the `detail` |
| 415 | `unsupported-media-type` | Send the `Content-Type` the `detail` names |
| 422 | `validation` | Fix what `errors` name. Do not send it again as it is |
| 500 | `internal` | Try again later. Report the `request_id` if it goes on |
| 503 | `request-timeout` | Check whether a write landed before sending it again |

## 12. Repeating a request

A network fails and a timeout passes; a client that retries must not write twice.

- **A read** can be sent again at any time.
- **A creation** can be sent again as it is. The second request is answered 409, since the first made the path or the name taken, and nothing is written twice. A 409 on a retry means the first request landed: resolve the path to find what it made.
- **A write with `If-Match`** can be sent again with the same `If-Match`. If the first request landed, the second is answered 412.
- **A write without `If-Match`** is unconditional: the last one wins. Send it again only if writing the same change twice is harmless.
- **After a 503 or a lost answer**, read before you write: a write may have landed.

There is no idempotency key in this version.

## Where to go from here

[A typed client](client.md) builds a client whose errors are typed, so that a `403` and a `412` are told apart before it runs. [Credentials and scopes](credentials.md) has every answer about credentials. The reference of the API lists every error each operation can give, with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages.
