---
schema_version: 1
title: "Conductor — Task list"
type: guide
status: draft
collection: applications/blueprint
owners: [blueprint]
authors: [david]
tags: [tasks, conductor, checklist, blueprint]
classification: internal
summary: >-
  Every task of the conductor's milestones, with its state and the check that
  ends it. It follows plan.md and is updated as tasks are done.
guide:
  applies_to: [applications/blueprint]
---

# Conductor — Task list

The order, and the reason for it, are in [plan.md](plan.md). A task is done when its check passes. `[ ]` is open and `[x]` is done. This file is updated as work progresses.

## Now

- [ ] **The folder and its gate.** Create `examples/conductor/` with its own `package.json` (private), its own lockfile, `tsconfig.json`, Biome, a `.gitignore` that keeps `.env` and scratch out of git, and a smoke test. Check: `bun install` in the folder writes `examples/conductor/bun.lock`; the root `bun.lock` is unchanged in git; lint and `bun check` pass in the folder; the repository's gate (lint, typecheck, test) passes at the root with the folder present.
- [ ] **The client.** A typed client over `openapi-fetch`, generated against the store's `/v1/openapi.json` as the developer guide's quick start does; credentials read from the environment; `whoami` on start that refuses to run as a person principal and says why. Check: against the container stack, with a service client made by `bun run create-client`, the conductor starts; started with a person's token it refuses, naming the rule.
- [ ] **The gate check.** `gateStatus(document)`: a pure function over store reads — the latest version and the audit events of a document — answering who approved, at which revision, and whether that revision is the document's current one; a newer revision re-opens the gate. Check: unit tests on recorded fixtures; one integration test against the real stack on a document approved by hand and one never approved, and one where a write after the approval re-opens it.
- [ ] **The drafting playbook.** Reads the approved PRD and architecture of a named application, drafts a plan and a task list with the model (provider per decision 5), and writes them as draft documents of the same types the product's own documents carry, at the run's path. Check: a run against the stack produces two documents the portal's read screen shows; their headers pass the store's validation; every path and id it wrote was taken from a store response, held by a test that fails if a path is assembled by hand.
- [ ] **The run record.** A run-log document at the run's path, appended per stage, and `related` on every document a run produces naming its inputs: plan to PRD and architecture, tasks to plan, run log to all. Check: reading the run log lists the run's documents by path without the conductor's local state; each drafted document's header names its inputs; all of it visible in the portal on another machine.
- [ ] **The first end-to-end run.** One run on the product's own documents, from the approved PRD and architecture to drafted plan and tasks. Check: the run completes without a hand step; the drafts wait for the product owner in the portal; the audit log shows every write with the service client as its author and no approval by one.

## Next (slices, detailed when their turn comes)

- [ ] **M2, the conventions:** the clarify loop; the task-list format; check-offs as version writes under `If-Match`. Each ends in its own check (plan.md, section 3).
- [ ] **M3, the gates:** the stage list; `advance` as code; re-open on a new revision; revise and re-present on rejection. Check of the milestone: the conductor cannot be talked past a gate by the model it drives.
- [ ] **M4, analyze:** the coverage check and its report document.
- [ ] **M5, playbooks and profiles:** the playbooks into the store; profiles per kind of work.

## Decisions this list waits for

The six of plan.md, section 6 — scope, name, task-list markers, where the playbooks live, the model policy, the agent measurement. None blocks M1's first two tasks; decision 5 blocks the drafting playbook; the rest are as plan.md says.
