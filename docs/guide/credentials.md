# Credentials and scopes

Every route under `/v1` but the OpenAPI document needs credentials. There are two kinds of caller, and the service tells them apart on every request: a **service client**, which is an application, an agent or a pipeline holding a token, and an **account of a person**. What a caller may do follows from its kind: an account may do everything, and a client only what its scopes say.

This page shows how each kind is made and sent, what the seven scopes allow, and what the service answers when credentials or a scope are missing. Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

## 1. The two kinds of caller

| | A service client | An account of a person |
|---|---|---|
| For | An application, an agent, a pipeline | A person, in the portal or with `curl` |
| Made by | `POST /v1/clients`, or a script when no token exists yet | An entry of the setting `AUTH_BASIC_USERS` |
| Sent as | `Authorization: Bearer <token>` | `Authorization: Basic <base64 of name:password>` |
| Scopes | Those granted when the client was made, and no others | Every scope |
| May approve a document | Never, whatever its scopes | Yes |
| Named on a write as | The client | The account |

## 2. A client and its token

A client is made with a name and its scopes. The first client cannot be made over the API, since that needs credentials already: a script makes it in the database, while the stack runs, as the [quick start](quick-start.md) shows. This page uses a client that may read and write documents, manage collections and search:

```sh
bun run create-client --name ci-publisher --scopes docs:read,docs:write,collections:admin,search
```

```output
{
  "client": {
    "id": "<ci-publisher.id>",
    "name": "ci-publisher",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin",
      "search"
    ],
    "created_at": "<ci-publisher.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

A token begins with `bp_`, followed by 43 characters. It is shown once, here and in the answer that creates a client: the service keeps only its hash, so a token that is lost is not shown again. Make another client and revoke the first. The prefix makes a leaked token recognisable in a log.

Send the token after `Bearer`. `GET /v1/whoami` takes any valid credentials and needs no scope, which makes it the way to check a token:

```http
GET /v1/whoami
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "kind": "service",
  "name": "ci-publisher",
  "scopes": [
    "docs:read",
    "docs:write",
    "collections:admin",
    "search"
  ]
}
```

## 3. The seven scopes

| Scope | Allows |
|---|---|
| `docs:read` | To read documents, their versions and their links, assets, collections and templates, and to resolve a reference |
| `docs:write` | To create a document, replace its content, change its header, move it and write an older version again |
| `docs:delete` | To delete a document or an asset and bring it back, and to list the ones that are deleted |
| `assets:write` | To upload, replace and rename an asset |
| `search` | To call `GET /v1/search` |
| `collections:admin` | To create, change and archive a collection |
| `admin` | To list, create and revoke clients; to list, read and retry jobs; to read the audit log |

A client holds exactly the scopes it was given. No scope implies another: `collections:admin` does not include `docs:write`, and `admin` alone reads no document. So give a client what its work needs and nothing more. `ci-publisher` has four scopes, and listing the clients is not among them:

```http
GET /v1/clients
Authorization: Bearer <token>
```

```http
403 Forbidden
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/forbidden",
  "title": "Forbidden",
  "status": 403,
  "detail": "This route needs the scope \"admin\". The caller has: docs:read, docs:write, collections:admin, search.",
  "instance": "/v1/clients",
  "request_id": "<no-admin.request.id>"
}
```

The `detail` names the scope the route needs and those the caller has. No operation changes the scopes of a client: make another client with the scopes needed, move the pipeline to its token, and revoke the first, as section 8 shows.

## 4. An account for a person

A person signs in with an account, and only a person may approve a document. An account is an entry of the setting `AUTH_BASIC_USERS`, with the password as a hash. A script writes the entry and asks for the password, which is typed without being echoed:

<!-- check: { "stdin": "alice-password\n" } -->

```sh
bun run hash-password --name alice
```

```output
alice:scrypt$65536$8$1$<salt>$<hash>
```

Give the entry to the service in the environment, in single quotes, as the [quick start](quick-start.md) shows, and restart it. Outside production the entry may hold the password itself.

The credentials of a person travel in the `Authorization` header too: `Basic`, followed by `name:password` in base64. For `alice` and her password that is `YWxpY2U6YWxpY2UtcGFzc3dvcmQ=`; `curl -u alice:alice-password` writes it for you.

```http
GET /v1/whoami
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
```

```http
200 OK
Content-Type: application/json

{
  "kind": "human",
  "name": "alice",
  "scopes": [
    "docs:read",
    "docs:write",
    "docs:delete",
    "assets:write",
    "search",
    "collections:admin",
    "admin"
  ]
}
```

Three things follow from how an account is checked. The password travels with every request, so the service must be reached over TLS wherever a password is not public. A name and a password that were verified are remembered for five minutes, because the hash is slow on purpose. A name that does not exist costs the same time as a wrong password, so the time an answer takes does not say which names exist.

One account per person: the account is what a document records as having approved it.

## 5. Make a client over the API

An account may always make a client, and so may a client that holds `admin`. The body names the client and the scopes of its token:

```http
POST /v1/clients
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
Content-Type: application/json

{
  "name": "docs-bot",
  "scopes": ["docs:read"]
}
```

```http
201 Created
Location: /v1/clients/<docs-bot.id>
Content-Type: application/json

{
  "client": {
    "id": "<docs-bot.id>",
    "name": "docs-bot",
    "scopes": ["docs:read"],
    "created_at": "<docs-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<docs-bot.token>"
}
```

The name is lowercase letters, digits and hyphens, a letter or a digit first, 63 characters at most. A client needs at least one scope. Each creation is written to the [audit log](audit.md), with the account or the client that made it.

## 6. What is refused

A body that breaks the rule of the name or of the scopes is refused before anything is made, and the answer names each field:

```http
POST /v1/clients
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
Content-Type: application/json

{
  "name": "Docs Bot",
  "scopes": ["docs:read", "write"]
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
      "path": "body.name",
      "message": "must be lowercase letters, digits and hyphens, at most 63 characters"
    },
    {
      "path": "body.scopes.1",
      "message": "Invalid option: expected one of \"docs:read\"|\"docs:write\"|\"docs:delete\"|\"assets:write\"|\"search\"|\"collections:admin\"|\"admin\""
    }
  ],
  "instance": "/v1/clients",
  "request_id": "<refused.request.id>"
}
```

A client with no scope at all is refused with `body.scopes: at least one scope is needed`. A name that a client which is not revoked has is refused, and nothing is made:

```http
POST /v1/clients
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
Content-Type: application/json

{
  "name": "docs-bot",
  "scopes": ["docs:read"]
}
```

```http
409 Conflict
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/conflict",
  "title": "Conflict",
  "status": 409,
  "detail": "A client named \"docs-bot\" already exists. Revoke it first, or choose another name.",
  "instance": "/v1/clients",
  "request_id": "<taken.request.id>"
}
```

## 7. The clients, and when a token was last used

`GET /v1/clients` lists every client, the most recently created first and the revoked among them. The hash of a token is never returned. Present the token once more; of the answer only the kind and the name are shown:

```http
GET /v1/whoami
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "kind": "service",
  "name": "ci-publisher"
}
```

Then ask for the list: `ci-publisher` is there, with the time of a request that presented it:

```http
GET /v1/clients
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
```

```http
200 OK
Content-Type: application/json

{
  "clients": [
    {
      "id": "<docs-bot.id>",
      "name": "docs-bot",
      "scopes": ["docs:read"],
      "created_at": "<docs-bot.created_at>",
      "revoked_at": null,
      "last_used_at": null
    },
    {
      "id": "<ci-publisher.id>",
      "name": "ci-publisher",
      "scopes": [
        "docs:read",
        "docs:write",
        "collections:admin",
        "search"
      ],
      "created_at": "<ci-publisher.created_at>",
      "revoked_at": null,
      "last_used_at": "<ci-publisher.last_used_at>"
    }
  ]
}
```

`last_used_at` is the time of a request that presented the token. The service writes it when a process of it sees a token it has not written for in the last minute, since a write per request would be too many. A client that keeps making requests shows the time of one of them, within about a minute of the last; one that has stopped shows when it was last active, to the minute. A client whose token was never used, as one made for a pipeline that is not running yet, shows `null`.

Present the token again and ask for the list again: less than a minute has passed, and the time has not moved. Of both answers only some fields are shown:

```http
GET /v1/whoami
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "kind": "service",
  "name": "ci-publisher"
}
```

```http
GET /v1/clients
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
```

```http
200 OK
Content-Type: application/json

{
  "clients": [
    {
      "name": "docs-bot",
      "last_used_at": null
    },
    {
      "name": "ci-publisher",
      "last_used_at": "<ci-publisher.last_used_at>"
    }
  ]
}
```

## 8. Revoke a client

A token that leaks, a pipeline that is retired: revoke its client. Its token stops working at once.

```http
DELETE /v1/clients/<docs-bot.id>
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
```

```http
204 No Content
```

Revoking a client that was revoked already changes nothing and is not an error: the answer is 204 again. An identifier no client has is a 404:

```http
DELETE /v1/clients/0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
```

```http
404 Not Found
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/not-found",
  "title": "Not found",
  "status": 404,
  "detail": "No client exists at this path or identifier.",
  "instance": "/v1/clients/0193f3a0-6c1e-7c52-9b2e-3f6a9d0b1111",
  "request_id": "<missing.request.id>"
}
```

The token of the revoked client is not recognised from then on:

```http
GET /v1/whoami
Authorization: Bearer <docs-bot.token>
```

```http
401 Unauthorized
Content-Type: application/problem+json
WWW-Authenticate: Bearer realm="blueprint"

{
  "type": "https://blueprint.example/problems/unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "The credentials are not recognised.",
  "instance": "/v1/whoami",
  "request_id": "<revoked.request.id>"
}
```

The name of a revoked client is free: a client can be made under it again. Two clients of one name are told apart by their identifiers, and every event of the [audit log](audit.md) names the identifier of the client that acted.

```http
POST /v1/clients
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
Content-Type: application/json

{
  "name": "docs-bot",
  "scopes": ["docs:read"]
}
```

```http
201 Created
Location: /v1/clients/<again.id>
Content-Type: application/json

{
  "client": {
    "id": "<again.id>",
    "name": "docs-bot",
    "scopes": ["docs:read"],
    "created_at": "<again.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<again.token>"
}
```

## 9. Only a person may approve

A service client cannot set the status of a document to `approved`, whatever its scopes. A collection and a document to approve:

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

The refusal is the same on every write, the creation included. It names the field, with its place in the file when the header is in one: a change of the header sent as JSON has no place to name.

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/deploy.md",
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nstatus: approved\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, then read the report.\n"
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
  "instance": "/v1/documents",
  "request_id": "<approval.request.id>"
}
```

Nothing is written, and the attempt is in the audit log as `document.approval_refused`. A client creates the document as a draft, by leaving the status out:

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
    "revision": 1,
    "header": {
      "status": "draft",
      "authors": ["ci-publisher"]
    }
  },
  "warnings": []
}
```

A person approves it with a change of the header, or with a whole file that says `status: approved`. The service records who did and when:

```http
PATCH /v1/documents/<deploy.id>
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
Content-Type: application/json

{
  "header": {
    "status": "approved"
  }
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
    "header": {
      "status": "approved",
      "approved_by": "alice",
      "approved_at": "<approved.at>"
    }
  },
  "warnings": []
}
```

**A client can never move a document to `approved`: not by a creation, a replacement, a change of the header or a revert. It can move a document away from it, as any write can.** A pipeline that publishes its own file again takes the approval away, because the file it keeps has no status or says `draft`:

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r2"

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, read the report, then sign off the release.\n"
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
    "header": {
      "status": "draft",
      "approved_by": "alice",
      "approved_at": "<approved.at>"
    }
  },
  "warnings": []
}
```

The document is a draft again. `approved_by` and `approved_at` stay, because they record the latest approval. So a pipeline publishes the file as it read it from the service, which carries the status the document has, or else a person approves again after every publish. Approved again, the time is that of the new approval:

```http
PATCH /v1/documents/<deploy.id>
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
Content-Type: application/json

{
  "header": {
    "status": "approved"
  }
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
    "header": {
      "status": "approved",
      "approved_by": "alice",
      "approved_at": "<approved.again.at>"
    }
  },
  "warnings": []
}
```

From there a file that says `approved` as the document does is accepted, and the approval stays, with its time:

```http
PUT /v1/documents/<deploy.id>/content
Authorization: Bearer <token>
Content-Type: application/json
If-Match: "<deploy.id>-r4"

{
  "content": "---\ntitle: \"Deploy checkout\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nstatus: approved\nrunbook: {}\n---\n\n# Deploy checkout\n\nRun the pipeline, read the report, then sign off the release.\n"
}
```

```http
200 OK
ETag: "<deploy.id>-r5"
Content-Type: application/json

{
  "document": {
    "id": "<deploy.id>",
    "revision": 5,
    "header": {
      "status": "approved",
      "approved_by": "alice",
      "approved_at": "<approved.again.at>"
    }
  },
  "warnings": []
}
```

That is not an approval. An approval is setting the status, which only an account of a person can do: every other status is open to every client that may write, as the [header](header.md) page says.

## 10. Credentials the service does not take

A route under `/v1` is answered 401 in three cases, and the `detail` says which. No credentials:

```http
GET /v1/whoami
```

```http
401 Unauthorized
Content-Type: application/problem+json
WWW-Authenticate: Bearer realm="blueprint"

{
  "type": "https://blueprint.example/problems/unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "This route needs the credentials of an account, or a service token.",
  "instance": "/v1/whoami",
  "request_id": "<none.request.id>"
}
```

Credentials that are not recognised: a token no client has, a token of another shape, a wrong password or a name that does not exist:

```http
GET /v1/whoami
Authorization: Bearer bp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
```

```http
401 Unauthorized
Content-Type: application/problem+json
WWW-Authenticate: Bearer realm="blueprint"

{
  "type": "https://blueprint.example/problems/unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "The credentials are not recognised.",
  "instance": "/v1/whoami",
  "request_id": "<unknown.request.id>"
}
```

A scheme the service does not take, such as `Digest`:

```http
GET /v1/whoami
Authorization: Digest username="alice"
```

```http
401 Unauthorized
Content-Type: application/problem+json
WWW-Authenticate: Bearer realm="blueprint"

{
  "type": "https://blueprint.example/problems/unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "The Authorization header carries \"digest\". This API takes Basic credentials or a Bearer token.",
  "instance": "/v1/whoami",
  "request_id": "<scheme.request.id>"
}
```

The challenge is always for `Bearer` and never for `Basic`, so that a browser does not open its own sign-in window where the portal has a sign-in page. A path that does not exist under `/v1` is answered 401 without credentials and 404 with them, so that no route is listed to a caller without credentials.

`GET /healthz`, `GET /readyz`, `GET /v1/openapi.json` and `GET /docs` need none.

## 11. Keeping a token safe

- A token is shown once. Keep it in a secret store or in the environment of the pipeline, never in code, in a log or on the command line, where the shell's history keeps it.
- Give a client the scopes its work needs and no more. A client that only reads cannot lose a document.
- `GET /v1/clients` says when a token was last used, to the minute. A token used when its pipeline was not running is a leak.
- Revoke a leaked token at once with `DELETE /v1/clients/{id}`. It stops working at once, without waiting for the pipeline that holds it.

## Where to go from here

What a client may write is in [Documents](documents.md) and [Versions](versions.md), and the fields of a header in [The header](header.md). [Errors](errors.md) shows every answer that is not a success and what to do about it, and [A typed client](client.md) builds a client whose calls are checked before it runs.

The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages.
