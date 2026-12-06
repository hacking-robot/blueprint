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

- [ ] **The folder and its gate.** Create `conductor/` — settled at the repository's top level (decision 2) — with its own `package.json` (private), its own lockfile, `tsconfig.json`, Biome, a `.gitignore` that keeps `.env` and scratch out of git, and a smoke test. Check: `bun install` in the folder writes `conductor/bun.lock`; the root `bun.lock` is unchanged in git; lint and `bun check` pass in the folder; the repository's gate (lint, typecheck, test) passes at the root with the folder present.
- [ ] **The client.** A typed client over `openapi-fetch`, generated against the store's `/v1/openapi.json` as the developer guide's quick start does; credentials read from the environment; `whoami` on start that refuses to run as a person principal and says why. Check: against the container stack, with a service client made by `bun run create-client`, the conductor starts; started with a person's token it refuses, naming the rule.
- [ ] **The gate check.** `gateStatus(document)`: a pure function over store reads — the latest version and the audit events of a document — answering who approved, at which revision, and whether that revision is the document's current one; a newer revision re-opens the gate. Check: unit tests on recorded fixtures; one integration test against the real stack on a document approved by hand and one never approved, and one where a write after the approval re-opens it.
- [ ] **The tools (the MCP server).** A stateless MCP server exposing the deterministic operations as tools: start a run, the next stage with the gate check inside it, deliver a draft (the store's validation is the check), check off a task, the run's status. It authenticates as a service client and holds no state and no model keys. Check: with the server registered in a harness, the harness lists the tools; an advance with no person-approved revision is refused by the tool, with the reason, and the audit log shows no write for the refusal; a deliver the store refuses comes back as the store's own issues, with nothing written.
- [ ] **The first harness.** `conductor install --harness kiro` writes Kiro's command file — the stage playbooks the model follows, ruling that every state change goes through the tools — and the MCP entry, and nothing else (decision 6). Check: inside a Kiro CLI session, the model runs the specify stage end to end by calling the tools; the only files the installation wrote are the command file and the MCP entry; deleting them leaves the project as it was.
- [ ] **The run record.** A run-log document at the run's path, appended per stage, and `related` on every document a run produces naming its inputs: plan to PRD and architecture, tasks to plan, run log to all. Check: reading the run log lists the run's documents by path without any local state; each drafted document's header names its inputs; all of it visible in the portal on another machine.
- [ ] **The first end-to-end run.** One run inside Kiro CLI on the product's own documents, from the approved PRD and architecture to drafted plan and tasks (decision 5). Check: the model drives the stages by calling the tools and never holds a REST token of its own; the drafts wait for the product owner in the portal; the audit log shows every write with the service client as its author and no approval by one.

## Next (slices, detailed when their turn comes)

- [ ] **M2, the second and third harnesses and the conventions:** the same run in Claude Code and in ZCode unchanged; the clarify loop; the task-list format; check-offs as version writes under `If-Match`. Each ends in its own check (plan.md, section 3).
- [ ] **M3, the gates:** the stage list; `advance` as code behind a tool; re-open on a new revision; revise and re-present on rejection. Check of the milestone: the model cannot be talked past a gate — the tool refuses, and the refusal is visible in the store.
- [ ] **M4, analyze:** the coverage check and its report document.
- [ ] **M5, playbooks, profiles, and the remaining harnesses:** the playbooks into the store; profiles per kind of work; Codex, Cursor, opencode, Copilot.

## Decisions this list waits for

Six remain open of plan.md, section 6 — scope, task-list markers, where the playbooks live, the harnesses of v1, how a harness is installed, the agent measurement; the name and the folder are decided (decision 2, `conductor/` at the top level). None blocks M1's first two tasks; decision 5 blocks the tools' first harness and decision 6 the installer (tasks 4 and 5); the rest are as plan.md says.
