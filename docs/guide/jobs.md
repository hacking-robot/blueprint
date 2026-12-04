# Jobs and the index

Every write that changes a document, every move and every restoring puts a job on a queue, in the same transaction as the write. A worker takes the job and indexes the revision it names: its outline, its links and the chunks the search reads. Until then the document answers `index_status: pending`. From then on it answers `indexed`, and `indexed_revision` says which revision the index holds.

This page shows the three operations on jobs, and what a worker does to them. Every answer shown is the one the service gives: a test sends every request and runs every command that has its output shown, against a real service, a real database and a real object store. A value in angle brackets, such as `<token>`, changes from one run to the next. Some answers are shown with the fields that matter to their step: the service answers with the others as well.

The worker is the same image as the API, started with `ROLE=worker`. Inside the API, `ROLE=all` runs it in the same process: that is the default, and what `bun run dev` starts. To empty a queue once, from a shell or from a one-off container, `bun run worker` runs a worker until no job is due, then exits and says what it did. Stopped with Ctrl-C before then, it gives a job in hand back, as a worker that stops always does, and says so. A store that does not answer is not waited for without end: a connection that does not open and a worker that does not stop are given up after five seconds, and the closing of the connection pool, once the run is over, after eight. The script then says so and ends with the code 1, and a job in hand waits for its lease, as the job of a worker that died. The pages below use it to show what the worker does.

## 1. A client that may read jobs

Reading jobs, and putting one back on the queue, is administration: a service client needs the scope `admin` for it, beside the scopes of the documents it writes. An account of a person needs no scope.

```sh
bun run create-client --name ops-bot --scopes docs:read,docs:write,collections:admin,admin
```

```output
{
  "client": {
    "id": "<ops-bot.id>",
    "name": "ops-bot",
    "scopes": [
      "docs:read",
      "docs:write",
      "collections:admin",
      "admin"
    ],
    "created_at": "<ops-bot.created_at>",
    "revoked_at": null,
    "last_used_at": null
  },
  "token": "<token>"
}
```

## 2. A document makes a job

A collection to write into, and a document, as [Collections](collections.md) and [Documents](documents.md) show them:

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

The job is on the queue before the answer of the write returns, since the two are committed together. It waits for a worker:

```http
GET /v1/jobs?document_id=<keys.id>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "jobs": [
    {
      "id": "<keys.job.id>",
      "type": "index",
      "status": "pending",
      "attempts": 0,
      "max_attempts": 5,
      "document_id": "<keys.id>",
      "revision": 1,
      "created_at": "<keys.job.created_at>",
      "run_at": "<keys.job.run_at>",
      "locked_at": null,
      "locked_by": null,
      "finished_at": null,
      "last_error": null
    }
  ],
  "next_cursor": null
}
```

## 3. The worker indexes it

```sh
bun run worker
```

```output
1 job: 1 done.
```

The job is done, at its first attempt, and says when it ended:

```http
GET /v1/jobs/<keys.job.id>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "id": "<keys.job.id>",
  "type": "index",
  "status": "done",
  "attempts": 1,
  "max_attempts": 5,
  "document_id": "<keys.id>",
  "revision": 1,
  "created_at": "<keys.job.created_at>",
  "run_at": "<keys.job.run_at>",
  "locked_at": null,
  "locked_by": null,
  "finished_at": "<keys.job.finished_at>",
  "last_error": null
}
```

And the document says which revision the index holds:

```http
GET /v1/documents/<keys.id>
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<keys.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<keys.id>",
    "path": "applications/checkout/runbooks/rotate-keys.md",
    "revision": 1,
    "index_status": "indexed",
    "indexed_revision": 1
  }
}
```

A write that makes a new version puts a job for that version. A worker passes over the jobs of the versions the document has left, without reading their files, and indexes the current one: the index never holds the sections of a version that is not the current one.

## 4. A job that cannot be done is dead, and says why

An attempt fails when the file cannot be read: the object store cannot be reached, the file is not there, or the read is not done within `JOB_TIMEOUT_SECONDS` (30 by default). It fails too when the file trips a limit: a parse that runs longer than `JOB_TIMEOUT_SECONDS` is stopped, and so is one that takes more than `JOB_MEMORY_LIMIT_MB` (2,048 by default). A read or a parse that is stopped fails the attempt like any other, and `last_error` says which it was. The memory is read while the job runs, in the process, and once its file is read, in the heap of the job's own thread, since memory the job reuses does not show in the first. An attempt fails too when the store refuses to write the rows of the revision, or to read the document or its version; `last_error` then says what the store said. A failed job is tried again, after 5 seconds, 30 seconds, 2 minutes and 10 minutes. The fifth failed attempt makes it `dead`, and its document `failed`.

To see it, write a second document and run the worker with the object store out of reach. `--backoff 0` makes the five attempts follow at once; without it they take about twelve minutes.

```http
POST /v1/documents
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "applications/checkout/runbooks/rotate-keys-eu.md",
  "content": "---\ntitle: \"Rotate the keys in the EU region\"\ntype: runbook\ncollection: applications/checkout\nowners: [payments-platform]\nsummary: >-\n  Rotate the keys of the checkout service in the EU region without an outage.\nrunbook: {}\n---\n\n# Rotate the keys in the EU region\n\nThe same steps as in the other regions, with the keys of the EU region.\n"
}
```

```http
201 Created
Location: /v1/documents/<keys-eu.id>
ETag: "<keys-eu.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<keys-eu.id>",
    "path": "applications/checkout/runbooks/rotate-keys-eu.md",
    "revision": 1,
    "index_status": "pending",
    "indexed_revision": null
  },
  "warnings": []
}
```

```sh
S3_ENDPOINT=http://127.0.0.1:1 bun run worker --backoff 0
```

```output
1 job: 1 dead.
```

The jobs that are dead are the dead-letter state of the queue. Ask for them by `status`:

```http
GET /v1/jobs?status=dead&document_id=<keys-eu.id>
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "jobs": [
    {
      "id": "<keys-eu.job.id>",
      "type": "index",
      "status": "dead",
      "attempts": 5,
      "max_attempts": 5,
      "document_id": "<keys-eu.id>",
      "revision": 1,
      "created_at": "<keys-eu.job.created_at>",
      "run_at": "<keys-eu.job.run_at>",
      "locked_at": null,
      "locked_by": null,
      "finished_at": "<keys-eu.job.finished_at>",
      "last_error": "<keys-eu.job.last_error>"
    }
  ],
  "next_cursor": null
}
```

`last_error` is why the last attempt failed, in the words of the worker. Here it says that the file could not be read from the object store. And the document says that its index failed:

```http
GET /v1/documents/<keys-eu.id>
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<keys-eu.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<keys-eu.id>",
    "path": "applications/checkout/runbooks/rotate-keys-eu.md",
    "revision": 1,
    "index_status": "failed",
    "indexed_revision": null
  }
}
```

A dead job is never taken again on its own, and it stays in the queue with its error until someone puts it back.

## 5. The way out of a dead job

Read `last_error`, and fix what it names: the object store is back, the file is in it again, or the limits are right for the file. Then put the job back on the queue. The request has no body:

```http
POST /v1/jobs/<keys-eu.job.id>/retry
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "id": "<keys-eu.job.id>",
  "type": "index",
  "status": "pending",
  "attempts": 0,
  "max_attempts": 5,
  "document_id": "<keys-eu.id>",
  "revision": 1,
  "created_at": "<keys-eu.job.created_at>",
  "run_at": "<keys-eu.job.retried_at>",
  "locked_at": null,
  "locked_by": null,
  "finished_at": null,
  "last_error": "<keys-eu.job.last_error>"
}
```

The job is due at once, its attempts are counted from the start, its document waits for the indexer again, and the error of its last attempt stays with it until the job is done. Who put it back is recorded in the audit log as `job.retried`. If the cause is not fixed, the job is dead again after five attempts: read the error again.

Only a dead job is put back. A job that waits is taken by a worker, one that runs is being worked on, and one that is done has nothing left to do:

```http
POST /v1/jobs/<keys.job.id>/retry
Authorization: Bearer <token>
```

```http
409 Conflict
Content-Type: application/problem+json

{
  "type": "https://blueprint.example/problems/conflict",
  "title": "Conflict",
  "status": 409,
  "detail": "The job is not dead. Only a dead job is put back on the queue: one that waits is taken by a worker, one that runs is being worked on, and one that is done has nothing left to do",
  "instance": "<conflict.request.instance>",
  "request_id": "<conflict.request.id>"
}
```

With the object store back, the next worker finishes what was put back:

```sh
bun run worker
```

```output
1 job: 1 done.
```

```http
GET /v1/documents/<keys-eu.id>
Authorization: Bearer <token>
```

```http
200 OK
ETag: "<keys-eu.id>-r1"
Content-Type: application/json

{
  "document": {
    "id": "<keys-eu.id>",
    "path": "applications/checkout/runbooks/rotate-keys-eu.md",
    "revision": 1,
    "index_status": "indexed",
    "indexed_revision": 1
  }
}
```

## 6. The pages, and the rest of the list

The list answers the most recently created job first, 50 at a time and 200 at most. `status` selects one state, `document_id` one document, and `cursor` is the `next_cursor` of the page before, as for the [listing](listing.md):

```http
GET /v1/jobs?limit=1
Authorization: Bearer <token>
```

```http
200 OK
Content-Type: application/json

{
  "jobs": [
    {
      "id": "<keys-eu.job.id>",
      "type": "index",
      "status": "done",
      "attempts": 1,
      "max_attempts": 5,
      "document_id": "<keys-eu.id>",
      "revision": 1,
      "created_at": "<keys-eu.job.created_at>",
      "run_at": "<keys-eu.job.retried_at>",
      "locked_at": null,
      "locked_by": null,
      "finished_at": "<keys-eu.job.finished>",
      "last_error": null
    }
  ],
  "next_cursor": "<page.cursor>"
}
```

A job has 13 fields, and every one of them is shown above.

## 7. A queue that no worker empties

A document is not found by the search until a worker has indexed it. So `/readyz`, which checks the database and the object store, checks the queue too: it answers `503` while the oldest job waiting for a worker has waited longer than `QUEUE_MAX_LAG_SECONDS`, 60 by default. A job that waits for a later attempt, or that a worker holds, is not waiting for a worker, and does not count.

If `/readyz` says the queue is not ready, no worker is taking jobs: none runs (`ROLE=api` alone), or every worker is busy on files that take long. Start a worker, or another one: workers share the queue, and never take one job twice.
