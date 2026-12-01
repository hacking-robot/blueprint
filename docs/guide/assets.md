# Assets

Assets are supporting files attached to a document — images, diagrams, PDFs, Office files and text data — addressed by a strict basename inside their parent document.

Every uploaded file has its media type detected from its bytes (never from the client's `Content-Type` header). Executables, scripts and HTML/XHTML are refused with `422`. Only safe raster images and plain text/data formats are served inline; active content such as SVG and all other formats are served as an attachment with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`.

This page walks through uploading, rejecting disallowed files, downloading with security headers, replacing and listing versions, soft-deleting and restoring, and resolving asset links on read. Every answer shown is the one the service gives: a test sends every request and runs every command whose output is shown, against a real service, a real database and a real object store. A value in angle brackets, such as `<token>`, changes from one run to the next.

## 1. Create a client, a collection and a document

Reading assets needs `docs:read`, uploading and replacing/renaming need `assets:write`, and deleting, listing deleted assets and restoring need `docs:delete`. A human account always has every scope.

```sh
bun run create-client --name assets-bot --scopes docs:read,docs:write,docs:delete,assets:write,collections:admin
```

```output
{
  "client": {
    "id": "<assets-bot.id>",
    "name": "assets-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "docs:delete",
      "assets:write",
      "collections:admin"
    ],
    "created_at": "<assets-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

Create a collection and a Markdown document that references `checkout-flow.svg`:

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
  "path": "applications/checkout/prd/checkout-v2.md",
  "content": "---\ntitle: \"Checkout v2\"\ntype: prd\ncollection: applications/checkout\nowners: [payments-platform]\nprd:\n  priority: P1\n---\n\n# Architecture\n\n![Checkout flow](checkout-flow.svg)\n"
}
```

```http
201 Created
Content-Type: application/json

{
  "document": {
    "id": "<doc.id>",
    "path": "applications/checkout/prd/checkout-v2.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

Index the document with the worker so its outgoing links are extracted:

```sh
bun run worker
```

```output
1 job: 1 done.
```

## 2. Upload one or more assets

An upload, and a replacement below, may take longer than the 30 s that other requests have: both have five minutes, since the body of an upload is the largest the service reads. One that takes longer is answered `503` with a `request-timeout` problem, and so is one whose body stops arriving for 30 s. An upload cut off while its body is still arriving writes nothing; one cut off while the service is already storing its files is written all the same. Read the list of assets before you send again one that was answered `503`.

Upload files to `POST /v1/documents/{id}/assets` as `multipart/form-data`, using part names `file` or `files` (up to 20 files per request; each file at most `MAX_ASSET_BYTES`, 25 MiB by default). Even if the client declares `text/plain`, the service detects `image/svg+xml` from the bytes and immediately updates the document's `referenced` link state:

```http
POST /v1/documents/<doc.id>/assets
Authorization: Bearer <token>
Content-Type: multipart/form-data; boundary=bp-upload

--bp-upload
Content-Disposition: form-data; name="files"; filename="checkout-flow.svg"
Content-Type: text/plain

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40"/></svg>
--bp-upload
Content-Disposition: form-data; name="files"; filename="notes.txt"
Content-Type: text/plain

Payment reconciliation runs hourly.
--bp-upload--
```

```http
201 Created
Location: /v1/documents/<doc.id>/assets
Content-Type: application/json

{
  "assets": [
    {
      "id": "<svg.id>",
      "document_id": "<doc.id>",
      "name": "checkout-flow.svg",
      "content_type": "image/svg+xml",
      "size_bytes": 98,
      "sha256": "<svg.v1.sha256>",
      "current_version": 1,
      "referenced": true,
      "created_at": "<svg.created_at>",
      "updated_at": "<svg.updated_at>",
      "deleted_at": null
    },
    {
      "id": "<notes.id>",
      "document_id": "<doc.id>",
      "name": "notes.txt",
      "content_type": "text/plain",
      "size_bytes": 35,
      "sha256": "<notes.sha256>",
      "current_version": 1,
      "referenced": false,
      "created_at": "<notes.created_at>",
      "updated_at": "<notes.updated_at>",
      "deleted_at": null
    }
  ]
}
```

Disallowed content — such as HTML or an executable script — is rejected with `422`, even when disguised under a `.txt` filename:

```http
POST /v1/documents/<doc.id>/assets
Authorization: Bearer <token>
Content-Type: multipart/form-data; boundary=bp-bad

--bp-bad
Content-Disposition: form-data; name="file"; filename="disguised.txt"
Content-Type: text/plain

<!DOCTYPE html><html lang="en"><body class="x">nope</body></html>
--bp-bad--
```

```http
422 Unprocessable Entity
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/validation",
  "title": "Validation failed",
  "status": 422,
  "errors": [
    {
      "path": "body.file",
      "message": "\"disguised.txt\" contains HTML or XHTML content, which is not allowed"
    }
  ]
}
```

## 3. List assets and download with security headers

`GET /v1/documents/{id}/assets` lists live assets in byte order with their size, detected media type, SHA-256 checksum and whether the indexed current revision references them:

```http
GET /v1/documents/<doc.id>/assets
Authorization: Bearer <token>
```

```http
200 OK
Cache-Control: private, no-cache
Content-Type: application/json

{
  "document_id": "<doc.id>",
  "assets": [
    {
      "id": "<svg.id>",
      "document_id": "<doc.id>",
      "name": "checkout-flow.svg",
      "content_type": "image/svg+xml",
      "size_bytes": 98,
      "sha256": "<svg.v1.sha256>",
      "current_version": 1,
      "referenced": true,
      "deleted_at": null
    },
    {
      "id": "<notes.id>",
      "document_id": "<doc.id>",
      "name": "notes.txt",
      "content_type": "text/plain",
      "size_bytes": 35,
      "sha256": "<notes.sha256>",
      "current_version": 1,
      "referenced": false,
      "deleted_at": null
    }
  ]
}
```

Downloading `checkout-flow.svg` serves it as an attachment with the sandboxing policy (active content is never served inline):

```http
GET /v1/documents/<doc.id>/assets/checkout-flow.svg
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: image/svg+xml
Content-Disposition: attachment; filename="checkout-flow.svg"
ETag: "<svg.id>-v1"
Cache-Control: private, no-cache
X-Content-Type-Options: nosniff
Content-Security-Policy: sandbox; default-src 'none'

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40"/></svg>
```

Downloading `notes.txt` serves it inline as UTF-8 text with the same `nosniff` and sandboxing policy:

```http
GET /v1/documents/<doc.id>/assets/notes.txt
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/plain; charset=utf-8
ETag: "<notes.id>-v1"
Cache-Control: private, no-cache
X-Content-Type-Options: nosniff
Content-Security-Policy: sandbox; default-src 'none'

Payment reconciliation runs hourly.
```

## 4. Link rewriting for assets

Reading the parent document with `?links=resolved` rewrites the relative reference `checkout-flow.svg` in place to its absolute API asset URL (while the default `?links=original` returns the stored bytes untouched):

```http
GET /v1/documents/<doc.id>/content?links=resolved
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8

---
title: "Checkout v2"
type: prd
collection: applications/checkout
owners: [payments-platform]
prd:
  priority: P1
id: <doc.id>
created: <doc.created>
updated: <doc.updated>
revision: 1
---

# Architecture

![Checkout flow](http://localhost:3000/v1/documents/<doc.id>/assets/checkout-flow.svg)
```

## 5. Replace an asset and download an older version

Send `PATCH /v1/documents/{id}/assets/{name}` as `multipart/form-data` with a `file` part to create a new version (`If-Match` is honoured):

```http
PATCH /v1/documents/<doc.id>/assets/checkout-flow.svg
Authorization: Bearer <token>
If-Match: "<svg.id>-v1"
Content-Type: multipart/form-data; boundary=bp-v2

--bp-v2
Content-Disposition: form-data; name="file"; filename="checkout-flow.svg"
Content-Type: image/svg+xml

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 40"><circle cx="20" cy="20" r="10"/></svg>
--bp-v2--
```

```http
200 OK
ETag: "<svg.id>-v2"
Content-Type: application/json

{
  "asset": {
    "id": "<svg.id>",
    "name": "checkout-flow.svg",
    "content_type": "image/svg+xml",
    "size_bytes": 99,
    "sha256": "<svg.v2.sha256>",
    "current_version": 2,
    "referenced": true
  }
}
```

List all versions (newest first) and download version 1 directly:

```http
GET /v1/documents/<doc.id>/assets/checkout-flow.svg/versions
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<svg.id>-v2"
Content-Type: application/json

{
  "asset_id": "<svg.id>",
  "name": "checkout-flow.svg",
  "current_version": 2,
  "versions": [
    {
      "version": 2,
      "content_type": "image/svg+xml",
      "size_bytes": 99,
      "sha256": "<svg.v2.sha256>",
      "author": "assets-bot",
      "author_client_id": "<assets-bot.id>",
      "created_at": "<v2.created_at>"
    },
    {
      "version": 1,
      "content_type": "image/svg+xml",
      "size_bytes": 98,
      "sha256": "<svg.v1.sha256>",
      "author": "assets-bot",
      "author_client_id": "<assets-bot.id>",
      "created_at": "<v1.created_at>"
    }
  ],
  "next_cursor": null
}
```

```http
GET /v1/documents/<doc.id>/assets/checkout-flow.svg/versions/1
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: image/svg+xml
Content-Disposition: attachment; filename="checkout-flow.svg"
ETag: "<svg.id>-v1"
Content-Security-Policy: sandbox; default-src 'none'

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40"/></svg>
```

## 6. Soft-delete, list deleted assets, and restore

`DELETE /v1/documents/{id}/assets/{name}` soft-deletes the asset (requires `docs:delete`). It leaves default lists immediately while staying restorable by its `id` during retention:

```http
DELETE /v1/documents/<doc.id>/assets/checkout-flow.svg
Authorization: Bearer <token>
```

```http
204 No Content
```

A caller with `docs:delete` can list deleted assets with `include_deleted=true` (and optionally `only_deleted=true`):

```http
GET /v1/documents/<doc.id>/assets?include_deleted=true&only_deleted=true
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "document_id": "<doc.id>",
  "assets": [
    {
      "id": "<svg.id>",
      "name": "checkout-flow.svg",
      "current_version": 2,
      "referenced": false,
      "deleted_at": "<svg.deleted_at>"
    }
  ]
}
```

Because the name `checkout-flow.svg` is now free, another upload may take it; restoring the older deleted asset at the same name is then refused with `409 Conflict`:

```http
POST /v1/documents/<doc.id>/assets
Authorization: Bearer <token>
Content-Type: multipart/form-data; boundary=bp-new

--bp-new
Content-Disposition: form-data; name="file"; filename="checkout-flow.svg"
Content-Type: image/svg+xml

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><line x1="0" y1="0" x2="100" y2="20"/></svg>
--bp-new--
```

```http
201 Created
Content-Type: application/json

{
  "assets": [
    {
      "id": "<svg.new.id>",
      "name": "checkout-flow.svg",
      "current_version": 1,
      "referenced": true
    }
  ]
}
```

```http
POST /v1/assets/<svg.id>/restore
Authorization: Bearer <token>
```

```http
409 Conflict
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/conflict",
  "title": "Conflict",
  "status": 409
}
```

Supplying a replacement `name` brings the deleted asset back under that free name, keeping its version history intact:

```http
POST /v1/assets/<svg.id>/restore
Authorization: Bearer <token>
Content-Type: application/json

{
  "name": "checkout-flow-archive.svg"
}
```

```http
200 OK
Location: /v1/documents/<doc.id>/assets/checkout-flow-archive.svg
ETag: "<svg.id>-v2"
Content-Type: application/json

{
  "asset": {
    "id": "<svg.id>",
    "name": "checkout-flow-archive.svg",
    "current_version": 2,
    "deleted_at": null
  }
}
```
