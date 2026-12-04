# Search

`GET /v1/search` runs keyword search over the title, summary, headings and body of live, currently-indexed documents using PostgreSQL web search syntax: words, `"quoted phrases"`, `or`, and `-excluded`. Each result carries the document (with its `index_status` and `indexed_revision`), a relevance score, and up to three highlighted excerpts (`snippets`) with their heading paths.

This page shows how search works from indexing to pagination, filters, freshness and errors. Every answer shown is the one the service gives: a test sends every request and runs every command whose output is shown, against a real service, a real database and a real object store. A value in angle brackets, such as `<token>`, changes from one run to the next. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client that may search

Searching requires the `search` scope on a service token (an account of a person may always search). A client that also creates documents for this walkthrough carries those scopes too:

```sh
bun run create-client --name search-bot --scopes docs:read,docs:write,docs:delete,collections:admin,search
```

```output
{
  "client": {
    "id": "<search-bot.id>",
    "name": "search-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "docs:delete",
      "collections:admin",
      "search"
    ],
    "created_at": "<search-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

A client with only `docs:read` cannot call `/v1/search`:

```sh
bun run create-client --name reader-bot --scopes docs:read
```

```output
{
  "client": {
    "id": "<reader-bot.id>",
    "name": "reader-bot",
    "scopes": [
      "docs:read"
    ],
    "created_at": "<reader-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<reader.token>"
}
```

```http
GET /v1/search?q=reconciliation
Authorization: Bearer <reader.token>
```

```http
403 Forbidden
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/forbidden",
  "title": "Forbidden",
  "status": 403,
  "detail": "This route needs the scope \"search\". The caller has: docs:read.",
  "instance": "/v1/search",
  "request_id": "<forbidden.request.id>"
}
```

## 2. Documents must be indexed before they appear

Create a collection and three documents: an active PRD, an active runbook, and a deprecated runbook.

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
  "path": "applications/checkout/prd/reconciliation.md",
  "content": "---\ntitle: \"Payment reconciliation\"\ntype: prd\nstatus: in-review\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [checkout, reconciliation]\nlabels:\n  team: payments\nsummary: >-\n  Reconcile payments against the ledger when a capture arrives late.\nprd:\n  priority: P1\n---\n\n# Goals\n\nReconcile every payment that arrives late, before midnight.\n\n## Non-goals\n\nNo detection of fraud in this pipeline.\n"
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
    "path": "applications/checkout/prd/reconciliation.md",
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
  "path": "applications/checkout/runbooks/suspense.md",
  "content": "---\ntitle: \"Nightly suspense sweep\"\ntype: runbook\nstatus: draft\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [suspense]\nlabels:\n  team: payments\nsummary: >-\n  Clear pending suspense balances overnight.\nrunbook: {}\n---\n\n# Procedure\n\nRun the nightly reconciliation job for the suspense account and alert on drift.\n"
}
```

```http
201 Created
Location: /v1/documents/<suspense.id>
ETag: "<suspense.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<suspense.id>",
    "path": "applications/checkout/runbooks/suspense.md",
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
  "path": "applications/checkout/runbooks/legacy.md",
  "content": "---\ntitle: \"Legacy CSV reconciliation\"\ntype: runbook\nstatus: deprecated\ncollection: applications/checkout\nowners: [payments-platform]\nsummary: >-\n  Old manual reconciliation runbook.\nrunbook: {}\n---\n\n# Legacy\n\nManual reconciliation via exported CSV files.\n"
}
```

```http
201 Created
Location: /v1/documents/<legacy.id>
ETag: "<legacy.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<legacy.id>",
    "path": "applications/checkout/runbooks/legacy.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

While the documents are `pending`, search returns nothing:

```http
GET /v1/search?q=reconciliation
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation",
  "mode": "keyword",
  "results": [],
  "next_cursor": null,
  "count": null
}
```

Run the worker to index the queue (in a live stack with `ROLE=all`, the background worker indexes each write automatically within seconds; see [Jobs and the index](jobs.md)):

```sh
bun run worker
```

```output
3 jobs: 3 done.
```

## 3. Ranking, snippets and web search syntax

A match in a document's title (weight A) ranks above a match in its summary or headings (weight B), which ranks above a match in the body (weight C). The `score` of a result is the relevance of the best matching passage of that document to the query: higher is closer. Scores are compared within one query and one mode, and with nothing else: the score of one query does not compare with the score of another, and a score is not a probability. Matching terms are wrapped in `<mark>` and `</mark>`; literal `&`, `<` and `>` from the document are HTML-escaped so `<mark>` tags are unambiguous.

```http
GET /v1/search?q=reconciliation
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<prd.id>",
        "path": "applications/checkout/prd/reconciliation.md",
        "index_status": "indexed",
        "indexed_revision": 1
      },
      "score": 1,
      "snippets": [
        {
          "heading_path": "",
          "text": "Payment <mark>reconciliation</mark>",
          "source": "header",
          "section_ord": null,
          "chunk_ord": 1
        }
      ]
    },
    {
      "document": {
        "id": "<suspense.id>",
        "path": "applications/checkout/runbooks/suspense.md",
        "index_status": "indexed",
        "indexed_revision": 1
      },
      "score": 0.20000000298023224,
      "snippets": [
        {
          "heading_path": "Procedure",
          "text": "Run the nightly <mark>reconciliation</mark> job for the suspense account and alert on drift",
          "source": "document",
          "section_ord": 1,
          "chunk_ord": 1
        }
      ]
    }
  ],
  "next_cursor": null,
  "count": null
}
```

Notice that `Legacy CSV reconciliation` did not appear because its status is `deprecated` (see section 4).

`q` accepts PostgreSQL web search syntax:

- **Quoted phrases** match adjacent words in order: `"arrives late"`.
- **`or`** matches documents with either term: `fraud or suspense`.
- **`-` excludes** documents containing a term: `reconciliation -suspense`.
- **English stemming** applies to documents whose `language` starts with `en` (the default): `reconciling` matches `reconcile`, while English stopwords such as `before` or `the` are ignored. Some related English words do not share a Snowball stem (for example, `reconciliation` and `reconciled` stem to `reconcili` and `reconcil` and do not match each other). Documents in any other language are indexed and searched word for word with the `simple` configuration.

A quoted phrase:

```http
GET /v1/search?q=%22arrives+late%22
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "\"arrives late\"",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<prd.id>",
        "path": "applications/checkout/prd/reconciliation.md"
      },
      "snippets": [
        {
          "heading_path": "Goals",
          "text": "Reconcile every payment that <mark>arrives</mark> <mark>late</mark>, before midnight",
          "source": "document",
          "section_ord": 1,
          "chunk_ord": 1
        }
      ]
    }
  ],
  "next_cursor": null,
  "count": null
}
```

A quote that is never closed is read as if it had closed the query. A query is never refused for its syntax, which has no error of its own: what is refused is a `q` with nothing in it, and what section 7 lists. So this asks for the same phrase:

```http
GET /v1/search?q=%22arrives+late
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "\"arrives late",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<prd.id>",
        "path": "applications/checkout/prd/reconciliation.md"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

A hyphen with no space around it does not exclude: it makes a hyphenated word. `arrives-late` asks for that word, which finds a document that has `arrives-late` in it and not one that says `arrives late`; the two words, or the phrase, find both. An exclusion has a space before its hyphen, as below:

```http
GET /v1/search?q=arrives-late
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "arrives-late",
  "mode": "keyword",
  "results": [],
  "next_cursor": null,
  "count": null
}
```
Excluding a word with `-`:

```http
GET /v1/search?q=reconciliation+-suspense
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation -suspense",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<prd.id>",
        "path": "applications/checkout/prd/reconciliation.md"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

An exclusion is asked of the whole document, not of one passage of it: a document is left out when the excluded term, or the excluded phrase, stands anywhere in it. A document that says `reconciliation` in one section and `suspense` in another is not returned for `reconciliation -suspense`. A query made of exclusions alone, as `-suspense`, returns every document that does not say the term, each with `score` 0 and an excerpt without highlights.

An exclusion belongs to the part of the query it is written in, where `or` divides the query, as PostgreSQL reads it: `reconciliation -fraud or suspense` asks for a document about reconciliation that does not say `fraud`, or any document about suspense. A document that says `suspense` and `fraud` is returned, since the exclusion is not asked of the second part.

A query from which nothing is left to look for, as `-` alone, or English stopwords only, as `of the`, finds nothing.
## 4. Lifecycle and listing filters

When neither `lifecycle` nor `status` is sent, search applies `lifecycle=active`, which selects `draft`, `in-review` and `approved` documents and hides `rejected`, `withdrawn`, `superseded` and `deprecated` ones.

Send `lifecycle=all` to search every status, or send `status` explicitly to select specific statuses directly:

```http
GET /v1/search?q=reconciliation&status=deprecated
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<legacy.id>",
        "path": "applications/checkout/runbooks/legacy.md"
      },
      "snippets": [
        {
          "heading_path": "Legacy",
          "text": "Manual <mark>reconciliation</mark> via exported CSV files",
          "source": "document",
          "section_ord": 1,
          "chunk_ord": 1
        }
      ]
    }
  ],
  "next_cursor": null,
  "count": null
}
```

Every filter of [Listing](listing.md) — `collection`, `path`, `type`, `status`, `stage`, `owner`, `tag`, `label`, `classification`, `milestone`, `updated_after`, `updated_before` — works with the same rules: repeating a filter matches any of its values, except `label`, where a document must carry every named pair:

```http
GET /v1/search?q=reconciliation&type=runbook&label=team%3Dpayments
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<suspense.id>",
        "path": "applications/checkout/runbooks/suspense.md"
      }
    }
  ],
  "next_cursor": null,
  "count": null
}
```

## 5. Pages and counts

A page holds 20 documents by default and 100 at most (`limit`), ordered by `score` descending, then `updated_at` descending, then `id` descending. Pass `count=true` for the total across all pages, and send `next_cursor` back as `cursor` with the same `q` and `mode` to fetch the next page:

```http
GET /v1/search?q=reconciliation&lifecycle=all&limit=1&count=true
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<legacy.id>",
        "path": "applications/checkout/runbooks/legacy.md"
      }
    }
  ],
  "next_cursor": "<page1.cursor>",
  "count": 3
}
```

```http
GET /v1/search?q=reconciliation&lifecycle=all&limit=2&count=true&cursor=<page1.cursor>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "reconciliation",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<prd.id>",
        "path": "applications/checkout/prd/reconciliation.md"
      }
    },
    {
      "document": {
        "id": "<suspense.id>",
        "path": "applications/checkout/runbooks/suspense.md"
      }
    }
  ],
  "next_cursor": null,
  "count": 3
}
```

## 6. Freshness and deleted documents

Only the current revision of a document is searchable. Replacing a document's content queues a new indexing job; until the worker finishes that job, stale sections from the previous revision are never returned:

```http
PUT /v1/documents/<suspense.id>/content
Authorization: Bearer <token>
Content-Type: application/json

{
  "content": "---\ntitle: \"Nightly suspense sweep\"\ntype: runbook\nstatus: draft\ncollection: applications/checkout\nowners: [payments-platform]\ntags: [suspense]\nlabels:\n  team: payments\nsummary: >-\n  Clear pending suspense balances overnight.\nrunbook: {}\n---\n\n# Procedure\n\nRun the nightly settlement sweep and alert on imbalance.\n",
  "change_note": "Rename sweep step"
}
```

```http
200 OK
ETag: "<suspense.id>-r2"
Content-Type: application/json

{
  "document": {
    "id": "<suspense.id>",
    "revision": 2,
    "index_status": "pending",
    "indexed_revision": 1
  },
  "warnings": []
}
```

While revision 2 is pending, searching for `drift` (which existed only in revision 1) returns nothing:

```http
GET /v1/search?q=drift
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "drift",
  "mode": "keyword",
  "results": [],
  "next_cursor": null,
  "count": null
}
```

After the worker indexes revision 2, the new wording is searchable and the old wording stays gone:

```sh
bun run worker
```

```output
1 job: 1 done.
```

```http
GET /v1/search?q=imbalance
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "imbalance",
  "mode": "keyword",
  "results": [
    {
      "document": {
        "id": "<suspense.id>",
        "revision": 2,
        "index_status": "indexed",
        "indexed_revision": 2
      },
      "snippets": [
        {
          "heading_path": "Procedure",
          "text": "Run the nightly settlement sweep and alert on <mark>imbalance</mark>",
          "source": "document",
          "section_ord": 1,
          "chunk_ord": 1
        }
      ]
    }
  ],
  "next_cursor": null,
  "count": null
}
```

Deleting a document removes it from search immediately, for every caller:

```http
DELETE /v1/documents/<suspense.id>
Authorization: Bearer <token>
```

```http
204 No Content
```

```http
GET /v1/search?q=imbalance
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "query": "imbalance",
  "mode": "keyword",
  "results": [],
  "next_cursor": null,
  "count": null
}
```

## 7. What is refused

Deleted documents are never returned by search, so `include_deleted` and `only_deleted` are refused as unknown parameters, and so is a search mode not yet available in R1:

```http
GET /v1/search?q=reconciliation&mode=semantic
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
  "instance": "/v1/search",
  "errors": [
    {
      "path": "query.mode",
      "message": "is not a search mode this release supports. Send keyword, or leave it out"
    }
  ],
  "request_id": "<mode.request.id>"
}
```

A search needs a `q` with something in it. One that is empty, or blank, is refused:

```http
GET /v1/search?q=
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
  "instance": "/v1/search",
  "request_id": "<empty.request.id>",
  "errors": [
    {
      "path": "query.q",
      "message": "is empty"
    }
  ]
}
```
A query may hold at most 40 terms, a phrase counted by its words and a term that repeats counted once:

```http
GET /v1/search?q=term0+term1+term2+term3+term4+term5+term6+term7+term8+term9+term10+term11+term12+term13+term14+term15+term16+term17+term18+term19+term20+term21+term22+term23+term24+term25+term26+term27+term28+term29+term30+term31+term32+term33+term34+term35+term36+term37+term38+term39+term40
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
  "instance": "/v1/search",
  "errors": [
    {
      "path": "query.q",
      "message": "has more than 40 terms, a phrase counted by its words. Send fewer"
    }
  ],
  "request_id": "<terms.request.id>"
}
```

A query is also bounded by the work it asks of the store, and not by its terms alone: parts joined by `or` each ask for their own terms, and a term may repeat from one part to the next. The terms the store is asked to rank, counted over the parts that ask for something, a part that repeats counted once, may be at most 60. A query over that bound is a 400 about `query.q` that says so, in other words than the one above.

A cursor is bound to the `q` and `mode` that produced it; sending it with a different query is a 400:

```http
GET /v1/search?q=midnight&cursor=<page1.cursor>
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
  "instance": "/v1/search",
  "errors": [
    {
      "path": "query.cursor",
      "message": "is not a cursor this service gave for this query. Send the next_cursor of an answer as it is, with the same q and mode"
    }
  ],
  "request_id": "<cursor.request.id>"
}
```

## Where to go from here

[Listing](listing.md) covers browsing documents and collection folders without a keyword query, [Jobs and the index](jobs.md) explains the indexing worker and dead-letter retries, and [Documents](documents.md) covers creating and reading documents. The full parameter and response schema is at `/docs` of a running service, or in the [developer guide index](index.md).
