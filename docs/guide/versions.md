# Versions

Every write on a document makes a version: an immutable snapshot of its file and its header, with its number, its author, its time and an optional change note. A version is never changed, and nothing in it is lost when the document moves on. This page shows how a document is changed, how a client makes sure it does not write over a change it never saw, and how the versions are read and one of them written again.

Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client that may write documents

Reading a document needs the scope `docs:read`, and writing one needs `docs:write`. A document needs a collection, so this page also creates one, which needs `collections:admin`. An account of a person needs none of them. This page uses a client with all three:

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

## 3. A document to change

A Markdown document is created as [Documents](documents.md) shows. It starts at revision 1:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [deploy]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n"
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
    "revision": 1,
    "index_status": "pending",
    "created_at": "<deploy.created_at>",
    "updated_at": "<deploy.created_at>",
    "header": {
      "title": "Deploy checkout",
      "status": "draft",
      "tags": ["deploy"]
    }
  },
  "warnings": []
}
```

The answer has the other fields of a document too; only some are shown here. What matters on this page is the `ETag`: it names the revision the answer describes, `"<id>-r<revision>"`. It comes with quotes around it, and it may be written from the identifier of a document and the number of a revision: the service takes `If-Match` with the one it gave, read from an answer, and one written so, with the quotes or without. Reading it is still the way that cannot be wrong, since it names the revision that is current at that moment. A weak `ETag` (`W/"…"`) never matches, and is answered `412`.

## 4. Replace the content

`PUT` sends the file again, as a creation does, without the path, which the document has. The header of the request names the revision the client read. That is what keeps two writers from writing over each other without knowing: the write lands only if the document is still at that revision.

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r1"

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [deploy]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, read the report, then sign off the release.\n",
  "change_note": "Say that the release is signed off"
}
```

```http
200 OK
ETag: "<deploy.id>-r2"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "revision": 2,
    "updated_at": "<replaced.at>",
    "sha256": "<replaced.sha256>"
  },
  "warnings": []
}
```

The document is at revision 2. The new version has the file that was sent, and the change note, which is kept with the version and shown in its list. The note may be left out; when it is sent it is text of 1 to 500 characters. It is the one thing in the list of versions that says what a write was for, so a pipeline does well to write in it what it wrote and from where, as [the application of the guide](client.md) does with `Published from the handbook`. Reading the content shows the new file, with the fields the service owns written into its header:

```http
GET /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
ETag: "<deploy.id>-r2"

---
title: "Deploy checkout"
type: runbook
collection: applications/checkout
owners: [payments-platform]
tags: [deploy]
runbook: {}
id: <deploy.id>
created: <deploy.created>
updated: <replaced.stamp>
revision: 2
---

# Deploy checkout

Run the pipeline, read the report, then sign off the release.
```

The body is the text that was sent, byte for byte. For a document whose file is not Markdown, the header is sent again as JSON beside the file, as at the creation; a file that is not text travels only as `multipart/form-data`, with the parts `file`, `header` and `change_note`. Send the file as a part with a file name, as a file. A part made of plain text has no file name, and a browser, as the HTML standard tells it, changes the line endings of such a part to CR and LF, so the file would be stored with other bytes than it was written with.

## 5. A write that changes nothing

A client that read a document and sends it back unchanged makes no version. The answer is the document as it already was, at the same revision:

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r2"

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [deploy]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, read the report, then sign off the release.\n"
}
```

```http
200 OK
ETag: "<deploy.id>-r2"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "revision": 2,
    "updated_at": "<replaced.at>"
  },
  "warnings": []
}
```

The revision is still 2 and the time of the last change is the one before. Nothing is compared that the service wrote itself: a file that differs from the stored one only in the lines of `id`, `created`, `updated` and `revision` is the same file. So a pipeline that keeps its own source, without those lines, can send it again and again, and only a real change makes a version.

## 6. A write that came too late

Another client changed the document after this one read it. The `ETag` this client holds names a revision that is no longer current, and the write is refused before anything is written:

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r1"

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [deploy]\nrunbook: {}\n---\n\n# Deploy checkout\n\nWritten over a change nobody saw.\n"
}
```

```http
412 Precondition Failed
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/precondition-failed",
  "title": "Precondition failed",
  "status": 412,
  "request_id": "<too-late.request.id>"
}
```

The `detail` of the answer names the current revision and its `ETag`. It is not shown here because it holds the identifier of the document. The client reads the document again, merges what it wanted to change, and writes with the new `ETag`.

`If-Match` is not required. Without it a write is unconditional, and the last one wins. `*` matches any revision.

## 7. Change the header without sending the file

Status, owners, tags and the other fields of the header can be changed without the file. `PATCH /v1/documents/{id}` takes a JSON merge patch: each key inside `header` names a field, a value replaces that field, an object merges into a field that is a block, and `null` takes the field out so that it takes its default:

```http
PATCH /v1/documents/<deploy.id>
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r2"

{
  "header": {
    "status": "in-review",
    "tags": ["deploy", "release"]
  }
}
```

```http
200 OK
ETag: "<deploy.id>-r3"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "revision": 3,
    "updated_at": "<changed.at>",
    "header": {
      "status": "in-review",
      "tags": ["deploy", "release"]
    }
  },
  "warnings": []
}
```

The text of the document is untouched. In the file, only the lines of the changed fields are rewritten, and everything else stays as its author wrote it:

```http
GET /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
ETag: "<deploy.id>-r3"

---
title: "Deploy checkout"
type: runbook
collection: applications/checkout
owners: [payments-platform]
tags:
  - deploy
  - release
runbook: {}
id: <deploy.id>
created: <deploy.created>
updated: <changed.stamp>
revision: 3
status: in-review
---

# Deploy checkout

Run the pipeline, read the report, then sign off the release.
```

A patch that changes nothing is not an error: it answers with the document as it is and writes nothing. The fields the service owns (`id`, `created`, `updated`, `revision`, `approved_by`, `approved_at`, `aliases`) cannot be changed: a value that is not the one the service holds is refused.

## 8. The versions

Every version is listed with its number, its author, its time, its change note, the header it had, and the checksum and the size of its file. The newest comes first:

```http
GET /v1/documents/<deploy.id>/versions
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<deploy.id>-r3"
Content-Type: application/json

{
  "current_revision": 3,
  "versions": [
    {
      "revision": 3,
      "author": "docs-bot",
      "author_client_id": "<docs-bot.id>",
      "created_at": "<changed.at>",
      "change_note": null,
      "sha256": "<third.sha256>",
      "size_bytes": "<third.size>"
    },
    {
      "revision": 2,
      "author": "docs-bot",
      "author_client_id": "<docs-bot.id>",
      "created_at": "<replaced.at>",
      "change_note": "Say that the release is signed off",
      "sha256": "<replaced.sha256>",
      "size_bytes": "<second.size>"
    },
    {
      "revision": 1,
      "author": "docs-bot",
      "author_client_id": "<docs-bot.id>",
      "created_at": "<deploy.created_at>",
      "change_note": null,
      "sha256": "<first.sha256>",
      "size_bytes": "<first.size>"
    }
  ],
  "next_cursor": null
}
```

`current_revision` is the revision of the document now, so a list can mark the current version. The author is an account or a service client: `author_client_id` is the client, and is null when a person wrote the version.

A page holds 50 versions unless `limit` says otherwise, 200 at most. When more follow, `next_cursor` is what to send as `cursor` for the page after, which starts after the last version of this one. A first page sends none.

## 9. Read a version

Any version is one read away, with the header the document had at it:

```http
GET /v1/documents/<deploy.id>/versions/2
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<deploy.id>-r2"
Content-Type: application/json

{
  "version": {
    "revision": 2,
    "author": "docs-bot",
    "created_at": "<replaced.at>",
    "change_note": "Say that the release is signed off",
    "sha256": "<replaced.sha256>",
    "size_bytes": "<second.size>",
    "header": {
      "title": "Deploy checkout",
      "status": "draft",
      "tags": ["deploy"]
    }
  }
}
```

Its content is the file of that version, as it was stored:

```http
GET /v1/documents/<deploy.id>/versions/1/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
ETag: "<deploy.id>-r1"

---
title: "Deploy checkout"
type: runbook
collection: applications/checkout
owners: [payments-platform]
tags: [deploy]
runbook: {}
id: <deploy.id>
created: <deploy.created>
updated: <deploy.stamp>
revision: 1
---

# Deploy checkout

Run the pipeline, then read the report.
```

The `ETag` of the answer is the one the document had at that revision. A version the document has not is a 404.

## 10. Write an older version again

A revert makes a new version whose file and header are those of an older one. History is never lost: the versions the document had stay, and the revert is one more of them.

```http
POST /v1/documents/<deploy.id>/revert
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r3"

{
  "revision": 1,
  "change_note": "Back to the first text"
}
```

```http
200 OK
ETag: "<deploy.id>-r4"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "revision": 4,
    "updated_at": "<reverted.at>",
    "sha256": "<fourth.sha256>",
    "header": {
      "status": "draft",
      "tags": ["deploy"]
    }
  },
  "warnings": []
}
```

The document is at revision 4, with the text and the header of revision 1, but for `revision` and `updated`, which say the new version and its time: so the checksum of its file is not that of version 1. The author of the new version is the client that reverted, and its time is now. Reverting to the current version changes nothing.

## 11. Only a person may approve

A service client cannot set the status of a document to `approved`, whatever its scopes. The refusal is the same on every write, the creation included, and it is written to the audit trail:

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nstatus: approved\ntags: [deploy]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, read the report, then sign off the release.\n"
}
```

```http
403 Forbidden
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/forbidden",
  "title": "Forbidden",
  "status": 403,
  "detail": "Only a person can set the status of a document to approved. A service client cannot approve a document, whatever its scopes. Leave the status as it is, and ask a person to approve in the portal",
  "errors": [
    {
      "path": "status",
      "message": "is set to approved, which only a person can do. A service client cannot approve a document",
      "line": 6,
      "column": 1
    }
  ],
  "request_id": "<refused.request.id>"
}
```

A service client can never move a document **to** `approved`: not by a creation, a replacement, a change of its header or a revert. It can move a document **away** from it with any write. A file that says `approved`, as the document already does, is accepted and the approval stays. That is not an approval: an approval is setting the status, which only an account of a person can do. But a file that says another status, or none, makes the document a draft or that status again. So a pipeline publishes the file as it read it from the service, which carries the status the document has. [Credentials and scopes](credentials.md) shows each case.

## Where to go from here

The [documents](documents.md) page says how a document is created and read, and what is refused. Renaming, moving, deleting and restoring a document are in [Move, rename, delete and restore](lifecycle.md): a move to another collection makes a version, and a revert keeps the document where it is. The [listing](listing.md) page says how the documents that meet filters are asked for. The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages as they are written.
