# The header

Every document has a header: the fields that say what it is, who owns it, where it stands in its life and which documents it relates to. The header is for finding, filtering, relating and governing a document; its content belongs to the body.

A Markdown document carries its header in its file, as YAML between two lines of `---` at the very top. A document of another file type is given its header as JSON beside the file, as [Documents](documents.md) shows. This page shows the header of a Markdown file, field by field, and what the service does with it: it reads the header, refuses what breaks a rule, writes its own fields into the file and stores that.

Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. A client and a collection

A write needs the scope `docs:write`, and a document needs a collection, which needs `collections:admin` to make:

```sh
bun run create-client --name header-bot --scopes docs:read,docs:write,collections:admin
```

```output
{
  "client": {
    "id": "<header-bot.id>",
    "name": "header-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin"
    ],
    "created_at": "<header-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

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

## 2. The shortest header that passes

Three fields and the block of the type are all a header needs. The path places the document in its collection, so the header need not:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n"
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
    "header": {
      "schema_version": 1,
      "title": "Deploy checkout",
      "type": "runbook",
      "collection": "applications/checkout",
      "summary": "Run the pipeline, then read the report.",
      "status": "draft",
      "owners": ["payments-platform"],
      "authors": ["header-bot"],
      "reviewers": [],
      "tags": [],
      "labels": {},
      "classification": "internal",
      "language": "en",
      "links": [],
      "related": [],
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
  "warnings": []
}
```

The `header` of the answer is the **effective header**: what the file sent, with every default applied and the fields the service owns set. It has every field, however few the file names. The file that was sent is the **submitted header**. A client sends little and reads much.

The block of the type is needed even where it is empty: `runbook: {}`. Without that line the write is refused at the first line of the file, since a missing field is reported there:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/rollback.md",
  "content": "---\ntitle: \"Roll back checkout\"\ntype: runbook\nowners: [payments-platform]\n---\n\n# Roll back checkout\n"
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
      "path": "runbook",
      "message": "is required",
      "line": 1,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<no-block.request.id>"
}
```

The file as it is stored is the file that was sent, with `id`, `created`, `updated` and `revision` written in before the closing `---`. Everything else is as its author wrote it:

```http
GET /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: text/markdown; charset=utf-8
ETag: "<deploy.id>-r1"

---
title: "Deploy checkout"
type: runbook
owners: [payments-platform]
runbook: {}
id: <deploy.id>
created: <deploy.created>
updated: <deploy.updated>
revision: 1
---

# Deploy checkout

Run the pipeline, then read the report.
```

## 3. What the service adds

A field the file leaves out takes its default, and three take a value from the write. No default is written into the file: only the four fields the service owns are.

| Field left out | The header then holds |
|---|---|
| `schema_version` | `1` |
| `status` | `draft` |
| `language` | `en` |
| `tags`, `reviewers`, `links`, `related`, `supersedes`, the lists of the block | Empty lists; `labels` an empty block |
| `collection` | The collection the path names |
| `classification` | The default of the collection when it has one, and `internal` otherwise |
| `authors` | The account or the client that writes |
| `summary` | The first paragraph of the body as plain text, cut to 500 characters |

An empty list of `authors` is read as none. A header that names `authors` keeps them as written, whoever writes.

## 4. The common fields

Every document has these, whatever its type.

| Field | Needed | Holds |
|---|---|---|
| `title` | Yes | Text, 1 to 300 characters, kept without the spaces at its ends |
| `type` | Yes | `prd`, `architecture`, `adr`, `rfc`, `runbook` or `guide`. It chooses the block of the document |
| `collection` | No, when the path places the document | The address of a collection, as `applications/checkout`. It must agree with the path |
| `owners` | Yes | 1 to 10 slugs: the teams or people accountable |
| `summary` | No | Text, 500 characters at most. Used in lists and in the results of a search |
| `status` | No, `draft` | Where the document stands in its approval. See section 7 |
| `stage` | No | Whether what the document describes is delivered. See section 7 |
| `authors` | No | Slugs: who wrote it |
| `reviewers` | No | Slugs: whose review is asked for |
| `tags` | No | Up to 30: a letter or a digit first, then lowercase letters, digits, `:`, `+`, `#` and `-`, 63 characters at most. Each once |
| `labels` | No | Pairs of a key and a value: letters, digits, `-`, `_` and `.`, starting and ending with a letter or a digit. A key may carry a prefix before a slash, as `app.kubernetes.io/name`, and a value may be empty |
| `classification` | No | `public`, `internal`, `confidential` or `restricted` |
| `language` | No, `en` | A language tag of two to four letters and optional subtags: `en`, `en-US`, `zh-Hans`. A search reads an `en` document with the English dictionary and any other word for word |
| `milestone` | No | Text, 100 characters at most: the release or milestone it is for. Quote a value that reads as a number |
| `links` | No | `{ url, title, type }`: `url` is needed and is http or https; `title` and `type` may be left out, and `type` is one of `repo`, `issue`, `pr`, `dashboard`, `wiki`, `other` |
| `related` | No | Document references: documents this one is read with |
| `supersedes` | No | Document references: the documents this one replaces |
| `superseded_by` | Yes while `status` is `superseded` | One document reference: the document that replaces this one |
| `schema_version` | No, `1` | The version of the header. The service reads version 1 only |

A **slug** is one to 64 characters: lowercase letters, digits, `.`, `_` and `-`, a letter or a digit first. It is the rule the service has for the name of an account, so that any account can be an owner, an author or an approver.

A value may appear once in a list. A list may be written on one line, as `[deploy, release]`, or one value to a line with a dash.

## 5. The fields the service owns

| Field | Holds |
|---|---|
| `id` | A UUIDv7 that names the document for good. It survives a rename and a move |
| `created` | The day of the creation |
| `updated` | The time of the last write |
| `revision` | The number of the current version |
| `approved_by`, `approved_at` | The person who last set the status to `approved`, and when. Written once a document has been approved, and kept after |
| `aliases` | The paths the document had before a rename or a move. Never written into the file |

A new document may choose its `id` and no other of these. Any other is refused with a word to leave it out:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/rollback.md",
  "content": "---\ntitle: \"Roll back checkout\"\ntype: runbook\nowners: [payments-platform]\nrunbook: {}\ncreated: 2026-11-30\n---\n\n# Roll back checkout\n"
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
      "path": "created",
      "message": "is set by the service. Leave it out of the header of a new document",
      "line": 6,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<service-field.request.id>"
}
```

A document that exists is another matter. A write may leave these fields out, and has them stamped again, or must send what the service holds. That is what lets a pipeline send its file again and again: the lines `id`, `created`, `updated` and `revision` of the file it read are accepted as they are, and so is a file without them. [Versions](versions.md) shows both.

## 6. The block of the type

A header has one block, named after its `type`, and no other. The block holds what makes the document findable from the initiative, the application or the infrastructure it belongs to. Every field of a block but those marked needed may be left out, and its lists are then empty. A key under `x_` is kept in a block too.

| `type` | The block needs | Its other fields |
|---|---|---|
| `prd` | `priority`: `P0` to `P3` | `initiative`, `applications`, `infrastructure`, `stakeholders` |
| `architecture` | `level`: `context`, `container` or `component` | `views`, `applications`, `infrastructure`, `initiatives`, `decisions`, `quality_attributes` |
| `adr` | `date`, and `decision_makers` with one at least | `consulted`, `informed` |
| `rfc` | `start_date`, and `discussion`, an http or https address | |
| `runbook` | Nothing | `applications`, `infrastructure` |
| `guide` | Nothing | `applies_to`, collections of any kind |

The other fields hold what their kind asks for, and the answer names the rule that is broken. `initiative`, `initiatives`, `applications` and `infrastructure` are addresses of collections of the one kind (section 8). `stakeholders`, `decision_makers`, `consulted` and `informed` are slugs, and `decisions` are document references. `date` and `start_date` are dates written `2026-11-12`. `discussion` is an http or https address. And `views` and `quality_attributes` are lowercase words joined with a hyphen, as `runtime` and `data-security`: `views: [Runtime]` is refused, where `views: [runtime]` passes.

A header with every common field, for a PRD:

```http
POST /v1/collections
Authorization: Bearer <token>
Content-Type: application/json

{
  "kind": "initiative",
  "slug": "psd2",
  "name": "PSD2",
  "owners": ["payments-platform"]
}
```

```http
201 Created
Location: /v1/collections/initiatives/psd2
Content-Type: application/json

{
  "collection": {
    "id": "<psd2.id>",
    "address": "initiatives/psd2",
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
  "content": "---\nschema_version: 1\ntitle: \"Payment reconciliation\"\ntype: prd\ncollection: applications/checkout\nstatus: in-review\nstage: in-progress\nowners: [payments-platform, alice]\nauthors: [bob]\nreviewers: [alice]\nsummary: >-\n  Reconcile payments against the ledger when a capture\n  arrives late, without blocking the checkout.\ntags: [checkout, reconciliation]\nlabels:\n  team: payments\n  app.kubernetes.io/name: checkout\nclassification: internal\nlanguage: en\nmilestone: \"2027-Q1\"\nlinks:\n  - { url: \"https://github.com/acme/checkout\", title: Repository, type: repo }\nrelated:\n  - /applications/checkout/runbooks/deploy.md\nsupersedes:\n  - /applications/checkout/prd/checkout-v1.md\nprd:\n  priority: P1\n  initiative: initiatives/psd2\n  applications: [applications/checkout]\n  stakeholders: [finance]\nx_source:\n  repo: handbook\n---\n\n# Payment reconciliation\n\nReconcile every payment that arrives late.\n"
}
```

```http
201 Created
Location: /v1/documents/<reconciliation.id>
ETag: "<reconciliation.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<reconciliation.id>",
    "revision": 1,
    "header": {
      "schema_version": 1,
      "title": "Payment reconciliation",
      "type": "prd",
      "collection": "applications/checkout",
      "summary": "Reconcile payments against the ledger when a capture arrives late, without blocking the checkout.",
      "status": "in-review",
      "stage": "in-progress",
      "owners": ["payments-platform", "alice"],
      "authors": ["bob"],
      "reviewers": ["alice"],
      "tags": ["checkout", "reconciliation"],
      "labels": {
        "team": "payments",
        "app.kubernetes.io/name": "checkout"
      },
      "classification": "internal",
      "language": "en",
      "milestone": "2027-Q1",
      "links": [
        {
          "url": "https://github.com/acme/checkout",
          "title": "Repository",
          "type": "repo"
        }
      ],
      "related": ["/applications/checkout/runbooks/deploy.md"],
      "supersedes": ["/applications/checkout/prd/checkout-v1.md"],
      "prd": {
        "priority": "P1",
        "initiative": "initiatives/psd2",
        "applications": ["applications/checkout"],
        "infrastructure": [],
        "stakeholders": ["finance"]
      },
      "x_source": {
        "repo": "handbook"
      }
    }
  },
  "warnings": [
    {
      "path": "supersedes.0",
      "message": "names a document that does not exist: /applications/checkout/prd/checkout-v1.md",
      "line": 26,
      "column": 5
    }
  ]
}
```

Three things to see in the answer. `authors` is `[bob]` and not the client, because the header names its authors: the account or the client that writes is added only when a header names none. `x_source` is kept as it was sent. And the reference to a document that does not exist is a **warning**, which comes back with the write and does not stop it.

A header with the block of another type is refused at that block:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/prd/checkout-v3.md",
  "content": "---\ntitle: \"Checkout v3\"\ntype: prd\nowners: [payments-platform]\nprd:\n  priority: P1\nrunbook: {}\n---\n\n# Checkout v3\n"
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
      "path": "runbook",
      "message": "is the block of a document of type runbook, and a header has only the block of its own type",
      "line": 7,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<two-blocks.request.id>"
}
```

## 7. Status and stage

Two fields answer two different questions.

`status` answers whether the document is approved:

| Value | Meaning |
|---|---|
| `draft` | Being written, not submitted |
| `in-review` | Submitted for review |
| `approved` | Accepted by the accountable owners: the version in force |
| `rejected` | A proposal that was not accepted |
| `withdrawn` | Pulled back by its authors before a decision |
| `superseded` | Replaced by another document, which `superseded_by` must name |
| `deprecated` | No longer applicable, kept for history and replaced by nothing |

`stage` answers whether what the document describes is delivered: `not-started`, `in-progress`, `implemented`, `deferred` or `abandoned`. It is used mostly by PRDs and RFCs. Approval and delivery are separate: a PRD can be `approved` and `not-started`.

Two rules are enforced. The first is that `superseded` names its successor:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/prd/checkout-v1.md",
  "content": "---\ntitle: \"Checkout v1\"\ntype: prd\nstatus: superseded\nowners: [payments-platform]\nprd:\n  priority: P2\n---\n\n# Checkout v1\n"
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
      "path": "superseded_by",
      "message": "is required while the status is superseded: it names the document that replaces this one",
      "line": 4,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<superseded.request.id>"
}
```

The field has no line of its own, so the issue stands at `status`, the field that requires it.

The second is that only a person may set `status` to `approved`. A service client is refused whatever its scopes, on every write. It can set every other status, and it can move a document away from `approved` with any write: [Credentials and scopes](credentials.md) shows what that means for a pipeline. Every change of status is in the [audit log](audit.md).

## 8. Document references

A **document reference** names one document, in three ways:

- its `id`, as the service stamps it;
- its absolute path, with a leading slash: `/applications/checkout/adr/2026-11-12-use-outbox-for-events.md`;
- a path relative to the folder of the document that refers: `../adr/2026-11-12-use-outbox-for-events.md`.

A path the document used to have still resolves after a rename or a move. A reference that names no document is a warning, as `supersedes` was above, and the warning says where the reference stands in the file.

Naming a document in `supersedes` changes nothing in that document. Whether it is `superseded`, and by what, is written in its own header, with its `status` and its `superseded_by`.

A **collection reference** names a collection by its address, `applications/checkout`, and each field of a block asks for one kind: `initiative` and `initiatives` an initiative, `applications` an application, `infrastructure` infrastructure, and `applies_to` any of them. A collection that does not exist stops the write, since a document must not belong to what is not there:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/nightly.md",
  "content": "---\ntitle: \"Nightly sweep\"\ntype: runbook\nowners: [payments-platform]\nrunbook:\n  applications: [applications/nope]\n---\n\n# Nightly sweep\n"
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
      "path": "runbook.applications.0",
      "message": "names a collection that does not exist: applications/nope",
      "line": 6,
      "column": 18
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<collection.request.id>"
}
```

The same holds for the `collection` of the header itself. A header may name it, and then it must be the collection the path names:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/nightly.md",
  "content": "---\ntitle: \"Nightly sweep\"\ntype: runbook\ncollection: applications/ledger\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Nightly sweep\n"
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
      "message": "names applications/ledger, but the path of the document places it in applications/checkout",
      "line": 4,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<elsewhere.request.id>"
}
```

## 9. Authoring rules

The header is read as YAML 1.2. A few rules follow from that, and each is refused with the line and the column of what is wrong. A refusal reports everything it finds in one round, from the first line of the file to the last, so that one pass fixes a header:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/nightly.md",
  "content": "---\ntitle: \"Nightly sweep\"\ntype: runbook\nowners: [payments-platform]\nstatu: approved\nmilestone: 1.10\nrunbook: {}\n---\n\n# Nightly sweep\n"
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
      "path": "statu",
      "message": "is not a field of the header. Did you mean \"status\"? A key that starts with x_ is kept as it is",
      "line": 5,
      "column": 1
    },
    {
      "path": "milestone",
      "message": "is the number 1.1, and this field is text. Quote it to keep it as text, as \"1.1\"",
      "line": 6,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<typo.request.id>"
}
```

- **Quote anything that must stay text.** `milestone: 1.10` is the number `1.1`; `milestone: "1.10"` is the text. A date and the words `yes` and `no` are read as text already.
- **An unknown key is refused.** When a field is close to it, the answer suggests that field. To add something of your own, use a key under `x_`.
- **A field may appear once.** A key that appears twice is refused at the second.
- **An empty value is refused.** `milestone:` alone is neither a default nor a value: leave the line out or give a value.
- **No YAML tags.** A tag such as `!!str` could give a value the service cannot keep.
- **Write a block scalar (`>-`) for a summary over several lines.** The lines are joined with a space.
- **The header may take 64 KiB at most.**
- **Line endings may be LF or CRLF.** A byte order mark is accepted before the first `---`, and so is a character outside the Basic Latin block, as an emoji in a title.
- **Anchors and aliases are allowed**, as `title: &t "A"` with `x_same: *t`, within a bound that the reader of YAML keeps: it counts the aliases it follows, and an alias that stands inside an anchored value counts again each time that value is read, so that a header with too many is refused. An anchor that is aliased a hundred times is refused, and so is a chain in which each anchor reads the one before, from seven on: six pass. A change of the header has a bound of its own, shown under this list: it cannot rewrite the line an anchor stands on while another field still reads it.
- **The header starts at the first byte of the file** and closes at the next line that is only `---`. Before its first line nothing may stand but blank lines, comment lines and a byte order mark. A file with no header is refused, since a Markdown document is nothing without one:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/notes.md",
  "content": "# Notes\n\nJust a file.\n"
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
      "path": "header",
      "message": "is missing. A Markdown document starts with a line --- and closes its header with a line ---",
      "line": 1,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<no-header.request.id>"
}
```

The header closes with `---` and with nothing else. A line `...` ends a document of YAML: it does not close the header, and a header that holds it is refused at that line:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/release.md",
  "content": "---\ntitle: \"Release\"\ntype: runbook\nowners: [payments-platform]\nrunbook: {}\n...\n---\n\n# Release\n"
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
      "path": "header",
      "message": "holds `...` on a line of its own, and `...` ends a YAML document. A header is one document, closed by ---: take the line out",
      "line": 6,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<document-end.request.id>"
}
```

A text the service cannot store is refused wherever the header holds one: a null character, or half of a surrogate pair. A key called `__proto__` is refused wherever there is a block of fields, in `labels`, under `x_` or at the top.

The bound on aliases is this. Seven anchors, each reading the one before it, are one too many, since every read counts again for each read it stands inside:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/handbook/chains.md",
  "content": "---\ntitle: \"Handbook\"\ntype: guide\nowners: [payments-platform]\nguide: {}\nx_1: &one [leaf]\nx_2: &two [*one]\nx_3: &three [*two]\nx_4: &four [*three]\nx_5: &five [*four]\nx_6: &six [*five]\nx_7: &seven [*six]\nx_8: &eight [*seven]\n---\n\n# Handbook\n"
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
      "path": "header",
      "message": "follows its aliases more than 100 times. Anchors and aliases are allowed, but not to that extent",
      "line": 7,
      "column": 12
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<chained.request.id>"
}
```

The bound on a change of the header is this. A file may set an anchor on one field and read it in another, and both come back as the header that was meant:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/oncall.md",
  "content": "---\ntitle: \"On call\"\ntype: runbook\nowners: &o [payments-platform]\nreviewers: *o\nrunbook: {}\n---\n\n# On call\n"
}
```

```http
201 Created
Location: /v1/documents/<oncall.id>
ETag: "<oncall.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<oncall.id>",
    "revision": 1,
    "header": {
      "owners": ["payments-platform"],
      "reviewers": ["payments-platform"]
    }
  },
  "warnings": []
}
```

A change of the header rewrites the lines of the fields that change, and nothing else. It cannot rewrite `owners` here, for `reviewers` would then read an anchor that is gone:

```http
PATCH /v1/documents/<oncall.id>
Authorization: Bearer <token>
Content-Type: application/json

{
  "header": {
    "owners": ["platform"]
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
      "path": "header",
      "message": "uses a YAML anchor that a field to change defines, and another field stands for it. That field cannot be changed on its own. Send the whole file with PUT /v1/documents/{id}/content"
    }
  ],
  "instance": "/v1/documents/<oncall.id>",
  "request_id": "<anchored.request.id>"
}
```

Send the whole file instead, with the one field changed and the other kept, as [Versions](versions.md) shows. A move meets the same refusal while `collection` is the anchor another field reads, since the move writes that line, and so does a revert to a version written when the document was in another collection.

## 10. Extensions under `x_`

A key that starts with `x_` passes through unchanged: the service keeps it, gives it back in the effective header and does not index it. It may stand at the top of the header or in the block of the type. Its value may be any YAML that is also JSON: text, a number, true or false, a list, a block, or nothing, as `x_note:` alone, which comes back as `null`. `x_source` above came back as it was sent.

What cannot be kept is refused: a whole number too large to be kept exactly, a value that is not JSON, and anything nested deeper than 64 levels.

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/notes.md",
  "content": "---\ntitle: \"Notes\"\ntype: runbook\nowners: [payments-platform]\nrunbook: {}\nx_ticket: 9007199254740993\n---\n\n# Notes\n"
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
      "path": "x_ticket",
      "message": "is a whole number too large to be kept exactly. Write it in quotes, as text",
      "line": 6,
      "column": 1
    }
  ],
  "instance": "/v1/documents",
  "request_id": "<extension.request.id>"
}
```

## 11. Choosing the id of a document

A new document may name its own `id`. It must be a UUIDv7, the form the service stamps, and free: the id of a document that exists is a 409, since an id is never reused. Given in capitals, it is kept in lowercase:

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/nightly.md",
  "content": "---\ntitle: \"Nightly sweep\"\ntype: runbook\nowners: [payments-platform]\nrunbook: {}\nid: 01A9F3C0-7C1E-7C52-9B2E-3F6A9D0B1111\n---\n\n# Nightly sweep\n"
}
```

```http
201 Created
Location: /v1/documents/01a9f3c0-7c1e-7c52-9b2e-3f6a9d0b1111
ETag: "01a9f3c0-7c1e-7c52-9b2e-3f6a9d0b1111-r1"
Content-Type: application/json

{
  "document": {
    "id": "01a9f3c0-7c1e-7c52-9b2e-3f6a9d0b1111",
    "revision": 1,
    "header": {
      "id": "01a9f3c0-7c1e-7c52-9b2e-3f6a9d0b1111",
      "status": "draft"
    }
  },
  "warnings": []
}
```

Leave the id out unless you need to know it before the document exists.

## 12. Changing the header of a document

A field of the header can be changed without sending the file again, with `PATCH /v1/documents/{id}` and a JSON merge patch; or with the whole file, with `PUT /v1/documents/{id}/content`. In the file, only the lines of the fields that change are rewritten. [Versions](versions.md) shows both, with `If-Match`, which keeps two writers from writing over each other.

## 13. A document whose file is not Markdown

A PDF, a spreadsheet or a text file holds no header, so the header is sent as JSON beside the file, with the same fields and the same rules, and it comes back in the effective header. [Documents](documents.md) shows a CSV sent that way and a PDF sent as `multipart/form-data`. An issue in a header sent as JSON has no line and column: its `path` alone says where it is.

## Where to go from here

The [templates](templates.md) page gives a file to start from for each type, with every optional field as a comment. [Listing](listing.md) filters and sorts on the fields of the header, and [Search](search.md) on its title and summary. The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages.
