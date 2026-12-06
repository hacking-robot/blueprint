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

- [x] **The folder and its gate.** Create `conductor/` — settled at the repository's top level (decision 2) — with its own `package.json` (private), its own lockfile, `tsconfig.json`, Biome, a `.gitignore` that keeps `.env` and scratch out of git, and a smoke test. Check: `bun install` in the folder writes `conductor/bun.lock`; the root `bun.lock` is unchanged in git; lint and `bun check` pass in the folder; the repository's gate (lint, typecheck, test) passes at the root with the folder present. Done on 2026-12-06, on the branch `conductor-m1`, in a worktree; not committed at the time of this line.

  **What the folder holds.** `package.json` is `@blueprint/conductor`, private, with the scripts `lint`, `typecheck` and `test` and two devDependencies at the versions of the root, Biome 2.6.9 and `@types/bun` 1.4.5. `bun.lock` is the folder's own, with the conductor as its only workspace. `tsconfig.json` takes the options of the root and the files of the folder alone; `biome.json` is `"extends": "//"`. `bunfig.toml` carries the release-age gate and the settings of a run under coverage, as at the root. `.gitignore` keeps `.env`, `.env.*`, `.scratch/`, `node_modules`, `coverage` and `*.lcov` out, and `.env.example` in. `test/smoke.test.ts` holds four things, each seen to fail with the one it holds taken out: the folder is a private package outside the workspaces of the repository (the manifest made public; `conductor` added to the workspaces of the root, by a real install); it has a lockfile of its own, which git keeps in (that lockfile replaced by the root's, and removed); it keeps its environment, its install and its scratch out of git (the rule of scratch taken out); and a failure of git is not read as a path kept in.

  **The check, measured.** `bun install` in the folder writes `conductor/bun.lock`, which a frozen and a plain install then leave as it is. The root's `bun install`, frozen and plain, reports no changes with the folder present, and the root `bun.lock` keeps its checksum and its place in git. In the folder, lint passes on 4 files and `bun check` on 1. At the root, in the order of the `check` job of CI: lint on 312 files, the 308 of before and the folder's 4; the typecheck on 219, 7 and 83 files, as before; the whole suite under coverage 2,061 pass, 4 todo and 0 fail across 92 files in 210 s — the 2,057 of before and the 4 of the folder, for `bun test` at the root finds the test of the folder before any other — at 99.85 % of functions and 99.74 % of lines, with none of the 168 files in the table under the floor. The four tests pass as a fresh checkout has the folder too, with no `.env` and nothing in scratch. CI has not run on GitHub: nothing is pushed.

  **Found while measuring.** Four things, each with what it changed:
  - A `biome.json` in the folder made the lint of the root fail: Biome 2.6.9 answers "Found a nested root configuration". Written as `"extends": "//"` it is accepted, and one style serves the repository and the folder.
  - The typecheck of the root reads nothing under `conductor/`: a type error planted in the folder passed it and failed the check of the folder. Two steps were added to the `check` job of `.github/workflows/ci.yml`, the frozen install of the folder and its `bun run typecheck`.
  - Bun reads `bunfig.toml` from the directory it runs in alone: a version published the day before, pinned in the folder, resolved there without a word, and is refused since the folder has a file of its own.
  - The context of the image held `conductor/` whole, a `.env` in it too, since `.env` and `.env.*` of `.dockerignore` name the root of the context alone; `COPY . .` of the image would have copied the token of the service client into it. `conductor` has its own line in `.dockerignore` now; the context was listed before and after, in an image made to list it and removed since.

  **Seen and not done.** (1) The README lists the layout of the repository and its commands of check, and a line belongs in each for the conductor. None was written: `README.md` holds the retake of the screenshots, uncommitted in the checkout, and a branch that touched it could not merge before that work is committed. (2) On a checkout where only the root was installed, the three commands of the folder pass by reaching the install of the root through the parent folder; that holds while the dependencies of the folder are among those of the root, and it is why CI installs the folder from its own lockfile. (3) The job `Image` of CI was not run; the context of the build alone was measured.

- [ ] **The word of the product owner on the first task:** the two files it changed outside the folder, `.github/workflows/ci.yml` and `.dockerignore`, which he has not read yet; the name of the package, `@blueprint/conductor`, as `web` is `@blueprint/portal`; and whether the two lines of the README are written with the next task. The lines: in "Layout", after `examples/publish/`, `conductor/` — "the conductor: the client that walks an idea through gated stages, every artifact a document in the store; a package of its own, outside the workspace, with its plan and its tasks in conductor/docs/"; and in "Check it", `bun run --cwd conductor typecheck` — "the types of the conductor, which the typecheck of the root does not read".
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
