# Quick start

This page takes you from a fresh checkout of Blueprint, with an empty database, to your first calls: a token, an account, a client made over the API, and who you are. It needs Bun 1.4.5 and Docker, both running. Every answer shown here is the one the service gives: a test sends every request and runs every command that has its output shown.

## 1. Start the service

Blueprint runs in Docker containers. Two commands start everything:

```sh
bun install
bun run dev
```

`bun run dev` builds the image, starts the database and the object store, applies the migrations and runs the API in the foreground; Ctrl-C stops all of it. The service listens on <http://localhost:3000>, and it answers as soon as it is up. The request is written here as what reaches the service; with `curl` it is `curl http://localhost:3000/healthz`.

The web interface, the portal, is off unless the setting `PORTAL_ENABLED` is on: `PORTAL_ENABLED=true bun run dev` also starts the portal's development server on <http://localhost:5173>, and the API then answers the portal's page at `/` and wherever a browser asks for a path that is not one of the API's, with a `GET` or a `HEAD` (a write to such a path is still a `404`). The portal has its sign-in page and no screen yet, and every path this guide shows is one of the API's either way.

```http
GET /healthz
```

```http
200 OK
Content-Type: application/json

{
  "status": "ok",
  "service": "blueprint",
  "version": "0.0.0",
  "role": "all",
  "uptime_seconds": "<uptime>"
}
```

`/readyz` says whether the database and the object store answer. Everything in angle brackets, such as `<uptime>`, is a value that changes from one run to the next.

## 2. Make the first token

Every route under `/v1` needs credentials, except `GET /v1/openapi.json`, which serves the reference: a service token for an application, an agent or a pipeline, or the account of a person. The first token cannot be made over the API, because creating a client needs credentials already. A script makes it, straight in the database. Run it in another terminal while the stack runs:

```sh
bun run create-client --name my-pipeline --scopes docs:read,docs:write
```

It prints the client and its token, once. The service keeps only the hash of the token, so this is the only time the token is shown:

```output
{
  "client": {
    "id": "<client.id>",
    "name": "my-pipeline",
    "scopes": [
      "docs:read",
      "docs:write"
    ],
    "created_at": "<client.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

The scopes say what the client may do. They are `docs:read`, `docs:write`, `docs:delete`, `assets:write`, `search`, `collections:admin` and `admin`.

If the script said that a client of that name exists already, the database was not empty: it lives in a Docker volume, which survives a new checkout. Revoke that client as in step 7, with a token you still hold, or choose another name and use that name from here on.

## 3. Ask who you are

Send the token in the `Authorization` header, after `Bearer`. `GET /v1/whoami` returns who the service knows you as:

```http
GET /v1/whoami
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "kind": "service",
  "name": "my-pipeline",
  "scopes": [
    "docs:read",
    "docs:write"
  ]
}
```

Keep the token out of logs and of the shell's history. If it leaks, revoke the client at once, as in the last step of this page.

## 4. Make an account for a person

People sign in with an account, and only people may approve a document. An account is an entry of the setting `AUTH_BASIC_USERS`, with the password as a hash. A script writes the entry and asks for the password, which is typed without being echoed:

<!-- check: { "stdin": "alice-password\n" } -->

```sh
bun run hash-password --name alice
```

```output
alice:scrypt$65536$8$1$<salt>$<hash>
```

Give the entry to the service in the environment and restart it: when the stack starts, `AUTH_BASIC_USERS='alice:scrypt$…' bun run dev`, or in a `.env` file of the repository, as `AUTH_BASIC_USERS="alice:scrypt\$65536\$8…"`, in double quotes with a backslash before each `$`. The hash contains `$`, which a reader would otherwise take for the start of a variable, and the account would then take another password than the one you typed. Single quotes keep it as written in the shell, and in a `.env` file as Docker Compose reads it. But Bun reads a `.env` file of the repository as well, for every command it runs on the host, and takes `$` for a variable even inside single quotes: the form with the backslashes is the one both read as written. One account per person: the account is what a document records as having approved it.

## 5. Call the API as the account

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

An account holds every scope, which is what lets it create the next client over the API, where the first token needed the script.

## 6. Make a client over the API

The body is JSON with the name of the client and the scopes of its token. The name is lowercase letters, digits and hyphens.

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

`GET /v1/clients` lists every client, the most recently created first. `my-pipeline` was used in step 3, so the service has recorded when it was last seen:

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
      "id": "<client.id>",
      "name": "my-pipeline",
      "scopes": ["docs:read", "docs:write"],
      "created_at": "<client.created_at>",
      "revoked_at": null,
      "last_used_at": "<client.last_used_at>"
    }
  ]
}
```

## 7. Revoke a client

A token that leaks, or a pipeline that is retired, is dealt with by revoking its client:

```http
DELETE /v1/clients/<docs-bot.id>
Authorization: Basic YWxpY2U6YWxpY2UtcGFzc3dvcmQ=
```

```http
204 No Content
```

The token stops working at once, and the service answers a problem details document that says why, with an identifier that is also in the `X-Request-Id` header of the answer:

```http
GET /v1/whoami
Authorization: Bearer <docs-bot.token>
```

```http
401 Unauthorized
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "The credentials are not recognised.",
  "instance": "/v1/whoami",
  "request_id": "<request.id>"
}
```

## Where to go from here

The reference of the API describes every operation with an example: it is at `/docs` of the running service, <http://localhost:3000/docs>. The [guide](index.md) has the other pages. A document needs a collection to live in: [Collections](collections.md) shows how to create one, and [Documents](documents.md) how to write the first one. [Credentials and scopes](credentials.md) says what a client is and what each scope allows, [Errors](errors.md) what every answer of an error means and what to do about it, and [A typed client](client.md) how to work from TypeScript with every call checked before it is sent, through the smallest application that works with Blueprint.
