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
  How the conductor is built: a client plugin at the repository's top level,
  outside the Bun workspaces, that walks an idea through gated stages — intent,
  spec, plan, tasks, implementation, convergence — with every artifact a
  document in Blueprint and every gate an approval by a person. The store owns
  truth and authority; the conductor owns sequence; the portal makes both
  visible. The tasks, with their status, are in tasks.md.
guide:
  applies_to: [applications/blueprint]
---

# Conductor — Implementation plan

The product's requirements are in [prd.md](../../docs/prd.md), the design in [architecture.md](../../docs/architecture.md), the product's plan in [plan.md](../../docs/plan.md), its tasks in [tasks.md](../../docs/tasks.md). The conductor's own tasks, with their status, are in [tasks.md](tasks.md).

> This plan was proposed on 2026-12-06, after a study of GitHub Spec Kit (v1.4.8, commit `be0c8d6`) and AWS AI-DLC (v2.11.5, commit `00b1e06`), reported to the product owner the same day. Revised later that day at his requirement: the stages are driven by the harness's own model, through an MCP server and per-harness command files, as Spec Kit's commands and AI-DLC's `/aidlc` are. It is a proposal until he has read it. Six decisions are open, in the last section; the name and the folder are decided (decision 2).

## 1. What the conductor is

The conductor is the client that prd.md, section 3, names when it makes generation a non-goal of the product: "The service retrieves documents; generation happens in the client." It has three parts:

- **The tools** — an MCP server, stateless, exposing the deterministic operations: starting a run, the gate check, writing a validated draft, a task check-off, the run's status, the coverage report of M4. The server holds no state and no model keys; it authenticates as a service client, and the store refuses approvals to a service client, so nothing that passes through it can approve work.
- **The playbooks** — thin command files, one per harness (`conductor install --harness kiro|claude|…`), which tell the harness's own model how to drive a stage and rule that every state change goes through the tools. This is how Spec Kit's commands and AI-DLC's `/aidlc` reach a model; the conductor does it with a file per harness, not their hundreds.
- **The store** — unchanged, and still everything: every artifact is a document (the spec a PRD-type document, the plan and the task list guide-type documents as Blueprint's own are), every gate is an approval by a person in the portal, every transition is in the audit log.

The model that drives the stages is always the harness's own — Kiro's, Claude's, Codex's — which is why the conductor holds no model keys, and why a company rule like Kiro-only costs it nothing. The deterministic parts stay code: `advance` refuses to run the next stage unless a person approved the revision the work is based on, and the refusal comes from the tool, not from the model's obedience. The store owns truth and authority, the conductor owns sequence, the portal makes both visible. A second person — the developer who implements what a planner drafted — sees the whole progression through the portal: statuses, versions, the audit log by document, the conductor's reports as documents. Nothing needs the planner's machine, and nothing in a harness session carries state that matters.

It holds the boundary the plugin decision set on 2026-12-06: toward the product, it may do only what the developer guide documents, over REST; anything it lacks becomes a store requirement through the product's normal pipeline, never a shortcut into `src/`. (The MCP endpoint of the product itself is R2's; until it ships, the store is reached over REST only.)

## 2. The rules the build keeps

- **Outside the workspaces.** The conductor lives at `conductor/`, at the repository's top level (decision 2). It is not a member of the root `workspaces` (`packages/*` and `web` only); it carries its own `package.json` and its own lockfile, and deleting the folder removes the conductor, its plan and its tasks together. What names it outside the folder goes with it — the pattern of `.dockerignore` that keeps it out of the image, the steps of CI that install it, check its types and ask the image for it, and a sentence of CONTRIBUTING.md — and nothing in `src/`, `web/` or `packages/` reads the folder.
- **No store changes in v1.** Everything the conductor needs is built: REST reads and writes with scoped tokens (R1.4, R1.5), the status lifecycle with approval by people only (R1.5), versions (R1.5), the audit log queried by document, client and time (R1.13), listing filtered by type and status (R1.7), templates (R1.13), keyword search (R1.10). The one store change that may come later is the shared-template change of decision 3, through the product's pipeline if he decides for it.
- **No local authoritative state.** The only local files are the code, the per-harness command files, the environment with its service token, and scratch, and the MCP server keeps no state between calls. A crashed session loses nothing whose outcome mattered; the outcomes are documents and recorded decisions.
- **Paths come from the store.** No artifact path or id is assembled by hand anywhere in the conductor; each is read from a store response. This is the defect the study found in Spec Kit, where eight of nine command prompts cite a constitution path that exists nowhere.
- **Forward links until R2.** Each document a run produces names its inputs in `related`; the chain is readable forwards. Backlinks arrive with the product's R2, and the conductor gains them then.
- **No model keys.** The model that drives the stages is the harness's own, and the conductor never holds a key or calls a model API. A company rule like Kiro-only, or Claude-Code-only, needs nothing from the conductor; the same playbooks and tools serve both.
- **Installed thin, once per harness.** `conductor install --harness <name>` writes that harness's command file and its MCP entry, and nothing else; uninstalling is deleting them. The per-harness files are the only things the conductor puts into a repository, and they carry no state — the run's state lives in the store, so two machines never disagree about where a run stands.

## 3. How the work is cut

Five milestones, proposed in this order. Near in detail, far in slices: M1 has a check for every task; M2 and M3 are cut into slices with what each must prove, detailed when their turn comes; M4 and M5 are stated and left.

| # | Milestone | Requirements | It proves |
|---|---|---|---|
| M1 | The spine: the folder, the typed client, the gate check, the MCP server, the first harness (Kiro, decision 5), the run record, one end-to-end run | — | A person starts a run inside Kiro; Kiro's model drives the stages by calling the conductor's tools; a plan and a task list land as draft documents; the progression is readable in the portal by someone on another machine |
| M2 | The second and third harnesses (Claude Code and ZCode, decision 5), then the conventions: the clarify loop (one question at a time, at most five, answers recorded on the document and versioned), the task-list format (phases, checkpoints, `[P]` markers, `[US]` labels), check-offs written as version writes under `If-Match` | decisions 3, 5 | The same run drives in three harnesses unchanged, a drafted task list is executable by a coding agent without the conductor's help, and a check-off survives a conflict without overwriting anyone |
| M3 | The gates: the stage list of a run (specify, clarify, plan, tasks, implement, converge), `advance` refusing an unapproved stage, a new revision re-opening the gate, rejection revising and re-presenting, never self-approving | — | The conductor cannot be talked past a gate by the model it drives: the code refuses, and the refusal is visible in the store |
| M4 | Analyze: a deterministic coverage check — every requirement of the PRD named by the plan's slices and the task list — written as a report document before approval is proposed | — | No requirement is lost between PRD and task list without a document that says so |
| M5 | Playbooks, profiles, and the remaining harnesses: the playbooks seeded into the store as guide-type documents (decision 4), profiles per kind of work — feature, bug fix, assessment, after Spec Kit's three — and the harness matrix beyond v1: Codex, Cursor, opencode, Copilot | decisions 4, 7 | The process itself is versioned, approved content, and the same run drives in every major harness |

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
| 2 | The name and the folder. Decided on 2026-12-06: `conductor/`, at the repository's top level — a daily tool, not an example. The move is `git mv`, and the links it carried were corrected with it | Nothing. Settled |
| 3 | Task-list markers. Proposal: the conductor's own convention for v1 (phases, `[P]`, `[US]` in the body it drafts); the change to the product's shared template (`src/domain/templates.ts`) waits until a drafted task list in the store shows the need, and then goes through the product's pipeline | The M2 format details |
| 4 | Where the playbooks live. Proposal: files in the folder for M1 to M3; seeded into the store as guide-type documents at M5, where they gain versions and approval | M5 |
| 5 | The harnesses of v1. Proposal: Kiro first (IDE and CLI — it is what the product owner uses), then Claude Code and ZCode — his other daily harness, the z.ai coding plan — early in M2, while the tool surface is still small; Codex, Cursor, opencode and Copilot follow at M5. The model that drives the stages is always the harness's own; the conductor holds no model keys and calls no model API | Tasks 4 and 5 of M1; the start of M2 |
| 6 | How a harness is installed. Proposal: `conductor install --harness <name>` writes that harness's command file and its MCP entry into the project and nothing else; uninstalling is deleting them; a manual copy is documented beside the command. The per-harness files carry no state | Task 5 of M1 |
| 7 | The agent measurement of plan.md, section 8. Proposal: its first run is scheduled beside M2, driven by the conductor's outputs, at his word, since it spends model quota and his time | Nothing in M1 |
