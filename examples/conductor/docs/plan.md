---
schema_version: 1
title: "Conductor — Implementation plan"
type: guide
status: draft
collection: applications/blueprint
owners: [blueprint]
authors: [david]
tags: [plan, conductor, plugin, blueprint]
classification: internal
summary: >-
  How the conductor is built: a client plugin, beside examples/publish and
  outside the Bun workspaces, that walks an idea through gated stages — intent,
  spec, plan, tasks, implementation, convergence — with every artifact a
  document in Blueprint and every gate an approval by a person. The store owns
  truth and authority; the conductor owns sequence; the portal makes both
  visible. The tasks, with their status, are in tasks.md.
guide:
  applies_to: [applications/blueprint]
---

# Conductor — Implementation plan

The product's requirements are in [prd.md](../../../docs/prd.md), the design in [architecture.md](../../../docs/architecture.md), the product's plan in [plan.md](../../../docs/plan.md), its tasks in [tasks.md](../../../docs/tasks.md). The conductor's own tasks, with their status, are in [tasks.md](tasks.md).

> This plan was proposed on 2026-12-06, after a study of GitHub Spec Kit (v1.4.8, commit `be0c8d6`) and AWS AI-DLC (v2.11.5, commit `00b1e06`), reported to the product owner the same day. It is a proposal until he has read it. Six decisions are open; they are in the last section.

## 1. What the conductor is

The conductor is the client that prd.md, section 3, names when it makes generation a non-goal of the product: "The service retrieves documents; generation happens in the client." It is a program a person runs that drives a model through the stages of a piece of work and keeps every artifact in Blueprint:

- Every artifact is a document in the store: the spec (a PRD-type document), the plan and the task list (guide-type documents, as Blueprint's own are), the run log, and the reports the conductor writes. Nothing that matters lives only on the machine that ran the conductor.
- Every gate is an approval by a person. The conductor authenticates as a service client, and the store refuses approvals by service clients, so the conductor cannot approve its own work; no prompt obedience is relied on for that.
- Every advance is decided by code, not by the model. `advance` is a deterministic function that reads the store and refuses to run the next stage unless a person approved the revision the work is based on.
- The store owns truth and authority, the conductor owns sequence, the portal makes both visible. A second person — the developer who implements what a planner drafted — sees the whole progression through the portal: statuses, versions, the audit log by document, the conductor's reports as documents. Nothing needs the planner's machine.

It holds the boundary the plugin decision set on 2026-12-06: it may do only what the developer guide documents, over REST now and over MCP when it ships; anything it lacks becomes a store requirement through the product's normal pipeline, never a shortcut into `src/`.

## 2. The rules the build keeps

- **Outside the workspaces.** The conductor lives at `examples/conductor/` (the name is decision 2). It is not a member of the root `workspaces` (`packages/*` and `web` only); it carries its own `package.json` and its own lockfile, and deleting the folder removes the conductor, its plan and its tasks together.
- **No store changes in v1.** Everything the conductor needs is built: REST reads and writes with scoped tokens (R1.4, R1.5), the status lifecycle with approval by people only (R1.5), versions (R1.5), the audit log queried by document, client and time (R1.13), listing filtered by type and status (R1.7), templates (R1.13), keyword search (R1.10). The one store change that may come later is the shared-template change of decision 3, through the product's pipeline if he decides for it.
- **No local authoritative state.** The only local files are the code, the playbooks (until decision 4 moves them into the store), the environment with its credentials, and scratch. A crashed run loses nothing whose outcome mattered; the outcomes are documents and recorded decisions.
- **Paths come from the store.** No artifact path or id is assembled by hand anywhere in the conductor; each is read from a store response. This is the defect the study found in Spec Kit, where eight of nine command prompts cite a constitution path that exists nowhere.
- **Forward links until R2.** Each document a run produces names its inputs in `related`; the chain is readable forwards. Backlinks arrive with the product's R2, and the conductor gains them then.

## 3. How the work is cut

Five milestones, proposed in this order. Near in detail, far in slices: M1 has a check for every task; M2 and M3 are cut into slices with what each must prove, detailed when their turn comes; M4 and M5 are stated and left.

| # | Milestone | Requirements | It proves |
|---|---|---|---|
| M1 | The spine: the folder, the typed client, the gate check, the drafting playbook, the run record, one end-to-end run | — | A person runs one command; the conductor reads the approved PRD and architecture of a named application from the store, drafts a plan and a task list with the model, writes them as draft documents, and the progression is readable in the portal by someone on another machine |
| M2 | The conventions: the clarify loop (one question at a time, at most five, answers recorded on the document and versioned), the task-list format (phases, checkpoints, `[P]` markers, `[US]` labels), check-offs written as version writes under `If-Match` | decision 3 | A drafted task list is executable by a coding agent without the conductor's help, and a check-off survives a conflict without overwriting anyone |
| M3 | The gates: the stage list of a run (specify, clarify, plan, tasks, implement, converge), `advance` refusing an unapproved stage, a new revision re-opening the gate, rejection revising and re-presenting, never self-approving | — | The conductor cannot be talked past a gate by the model it drives: the code refuses, and the refusal is visible in the store |
| M4 | Analyze: a deterministic coverage check — every requirement of the PRD named by the plan's slices and the task list — written as a report document before approval is proposed | — | No requirement is lost between PRD and task list without a document that says so |
| M5 | Playbooks and profiles: the playbooks seeded into the store as guide-type documents (decision 4), profiles per kind of work — feature, bug fix, assessment, after Spec Kit's three | decisions 4, 6 | The process itself is versioned, approved content |

v1 is proposed as M1 to M3 (decision 1). M1 alone already gives plan.md, section 8, its instrument: the agent measurement compares work done with documents read from the store against the same documents in a `docs/` folder.

## 4. The stages of a run, and the gates

A run is one idea's path through the conductor. Its documents live under the application they serve, at paths of the form `/applications/<app>/planning/<run-slug>/…` (proposed here; the store resolves them, the conductor never assembles them):

| Stage | Writes | Gate to leave it |
|---|---|---|
| specify | the spec: a PRD-type document, `draft` | the person approves the revision (in the portal) |
| clarify | clarifications recorded on the spec, one new version per session | the spec stands approved |
| plan | the plan: a guide-type document, `draft` | approval of the revision the tasks will be based on |
| tasks | the task list: a guide-type document, `draft` | approval of the revision implementation will be based on |
| implement | check-offs as new versions; the coding agent does the work, the conductor keeps the list | each task's check, visible to anyone |
| converge | a report document naming what remains, appended as new tasks | the report says converged, or the new tasks take the path again |

Rejection at a gate is `Request Changes`: the conductor revises, writes a new draft revision, and re-presents; it never writes a status change to approved, which the store refuses to a service client in any case. A revision newer than the approved one re-opens the gate — the approval is bound to the revision, which is the conductor's form of AI-DLC's source-bound receipt.

What the conductor deliberately does not build is the study's other lesson: no state machine of AI-DLC's size (its orchestrator tool is about 29,000 lines), no event taxonomy of 144 kinds (the audit log is that), no per-harness packaging, no generation inside the store.

## 5. Sources

- GitHub Spec Kit, v1.4.8 (2026-12-04, commit `be0c8d6`): the conventions worth taking — the task-list format with phases, checkpoints and `[P]`; clarify as one question at a time, capped; converge reconciling until converged. Its gates are prompt-level; nothing mechanical enforces them. Its eight-of-nine constitution path defect is the reason for the paths rule above.
- AWS AI-DLC, v2.11.5 (2026-12-06, commit `00b1e06`), and its Workflows 2.0 specification: the gate discipline worth taking — authority, binding to the reviewed content, the ledger, sensors at gates; and the cautionary tale — the engine that guards them is a 29,000-line tool, because its state lived in files. The conductor gets the discipline from the store instead.

## 6. Decisions the plan waits for

| # | Decision | Blocks |
|---|---|---|
| 1 | The scope of v1. Proposal: M1 to M3; M4 and M5 are written when their turn comes | The detail of M4 and M5 |
| 2 | The name and the folder. Proposal: `conductor` at `examples/conductor/`, as drafted; a rename is `git mv` and touches nothing else | Nothing. The folder exists under the proposal |
| 3 | Task-list markers. Proposal: the conductor's own convention for v1 (phases, `[P]`, `[US]` in the body it drafts); the change to the product's shared template (`src/domain/templates.ts`) waits until a drafted task list in the store shows the need, and then goes through the product's pipeline | The M2 format details |
| 4 | Where the playbooks live. Proposal: files in the folder for M1 to M3; seeded into the store as guide-type documents at M5, where they gain versions and approval | M5 |
| 5 | The model policy. Proposal: the conductor holds its own provider configuration — the GLM Coding Plan for development, AWS Bedrock for production runs, per the AI provider policy; the key lives in the conductor's environment and never in the store | Task 4 of M1, the drafting playbook |
| 6 | The agent measurement of plan.md, section 8. Proposal: its first run is scheduled beside M2, driven by the conductor's outputs, at his word, since it spends model quota and his time | Nothing in M1 |
