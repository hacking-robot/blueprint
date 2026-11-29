---
schema_version: 1
title: "Blueprint — User Interface Design"
type: architecture
status: draft
collection: applications/blueprint
owners: [blueprint]
authors: [david]
created: 2026-11-29
updated: 2026-11-29
revision: 8
tags: [architecture, ui, frontend, blueprint]
classification: internal
summary: >-
  Design of the Blueprint portal, the browser application people use to find,
  read, write and approve R&D documents: the screens, the behaviour of each
  screen, the states they must handle, how the portal is built on the Blueprint
  API, the two settings that switch it on and point it at a backend, and how it
  is served from the backend, from a static server, or from S3 behind CloudFront.
architecture:
  level: component
  applications: [applications/blueprint]
  quality_attributes: [usability, accessibility]
---

# Blueprint — User Interface Design

> This is a design to be reviewed. Nothing in it has been built or tested.
>
> This is the design of the **Blueprint portal**, the browser application people use. Blueprint is the whole product; its API and the portal are separate parts of one code base. The requirements it serves are in [prd.md](prd.md), the API it calls is described in [architecture.md](architecture.md).

## 1. Purpose and scope

The portal is where people find, read, write and approve R&D documents. AI agents and pipelines work on the same documents through the API and MCP; they never see the portal, but everything they do must look right in it.

The portal is an optional part of Blueprint. A deployment can run the backend alone. One setting switches the portal on, and another points it at a backend, so the two can run on the same server, on separate servers, or with the portal as static files in S3 behind CloudFront (section 13).

### 1.1 The jobs it must do well

| Job | Who mostly | Sections |
|---|---|---|
| Find a document, by name or by meaning | Everyone | 6.2, 6.3 |
| Read a document and understand its status, relations and history | Everyone | 6.4, 6.7 |
| Write or upload a document without fighting the header | Authors | 6.5, 6.6, 6.11 |
| See and fix what is wrong with a document | Authors | 6.8, 7.3 |
| Approve a document | Reviewers | 7.1 |
| Manage collections, tokens and the queue | Operators | 6.12 |
| See who changed what, and when | Auditors | 6.10, 6.12 |

### 1.2 Out of scope

- Final branding: logo, colours and typography are tokens here, to be set once.
- Native mobile apps.
- A rich-text editor. Documents are Markdown and stay Markdown.

## 2. People and what they need

| Person | Needs from the portal |
|---|---|
| **Reader** (anyone in R&D) | Search that understands intent, a clean reading view, links that work, a clear answer to "is this approved and current?" |
| **Author** (PM, engineer, architect) | A template to start from, live feedback on the header, an editor with preview, drag-and-drop for images |
| **Reviewer** (R&D lead, architecture board) | A queue of documents awaiting review, a one-click approval that records their name, the history behind a decision |
| **Operator** (platform) | The queue, indexing state, tokens, a safe reindex |
| **Auditor** | Who approved what and when; the content of a document at a given date |

## 3. Design principles

1. **The document is the page.** Reading has no clutter. Metadata lives in a header band and a right rail.
2. **The header is a form, not YAML.** People fill fields. The raw YAML is one click away for those who want it.
3. **Show what the system knows.** Status, stage, revision, indexing state and issues are always visible, never hidden in a menu.
4. **Nothing is lost.** Every save creates a revision. Deleting is reversible for 30 days, and the confirmation says so.
5. **Fast for people who return daily.** Keyboard shortcuts, saved views, recent items.
6. **Made for documents written by people and by AI alike.** A document created by an agent a second ago appears immediately, with its problems and a one-click way to fix them.
7. **Accessible by default.** Keyboard, screen reader, colour independence.

## 4. Concepts as the portal shows them

| Concept | How it appears |
|---|---|
| **Collection** | One of three groups in the side navigation: Initiatives, Applications, Infrastructure |
| **Document** | A page. Its identity is the title and its path; the id is shown under "Copy link" |
| **Path** | A breadcrumb. Folders are shown in a tree on the collection page, loaded one level at a time |
| **Type** | `prd`, `architecture`, `adr`, `rfc`, `runbook`, `guide`. An icon and a label |
| **Status** | `draft`, `in-review`, `approved`, `rejected`, `withdrawn`, `superseded`, `deprecated`. A coloured badge |
| **Stage** | `not-started`, `in-progress`, `implemented`, `deferred`, `abandoned`. An outlined badge, shown when set |
| **Header** | The "Header" tab: a form grouped into Common fields, the type's fields, and System fields (read-only) |
| **Facts** | The right-rail card that shows the type's fields, so a reader sees at once which initiative a PRD belongs to |
| **Revision** | "r4". Every save adds one |
| **Asset** | A file attached to a document: images, diagrams, PDFs |
| **Issue** | Something wrong the system found: a broken link, a missing file, an unknown reference |
| **Index state** | `pending`, `indexing`, `indexed`, `failed`. A small icon next to the revision |

## 5. The application frame

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ ▣ Blueprint   Find documents…  ⌘K           Hybrid ▾   + New ▾   ◉ jane    │
├──────────────┬─────────────────────────────────────────────────┬───────────┤
│ Home         │ Applications › Checkout › architecture.md      │ On this   │
│              │                                                  │ page      │
│ BROWSE       │ ┌─────────────────────────────────────────────┐ │           │
│ Initiatives  │ │ architecture · approved                     │ │ 1 Context │
│ Applications │ │ Checkout: container view and event flow     │ │ 2 Services│
│  ▸ Checkout  │ │ payments-platform · r4 · 2 days ago · ✓     │ │ 3 Events  │
│    Ledger    │ └─────────────────────────────────────────────┘ │           │
│ Infrastructure│                                                  │ Facts     │
│  ▸ Kafka     │ Read · Header · Versions · Links · Assets ·      │ Level     │
│              │ Activity                                         │  container│
│ VIEWS        │                                                  │ Views     │
│ My drafts    │  The document text…                              │  container│
│ In review    │                                                  │  runtime  │
│ Needs fixing │                                                  │ Links 12  │
│ Recent       │                                                  │ Assets 3  │
└──────────────┴─────────────────────────────────────────────────┴───────────┘
```

| Region | Contents | Behaviour |
|---|---|---|
| Top bar | Product name (link to Home), search field, search mode, New menu, signed-in user with a sign-out action, and a link to the user manual | Always visible |
| Side navigation | Browse (three groups with counts), Views, Recent | Collapsible; state kept in the browser |
| Breadcrumb | Collection, folders, file | Each step is a link. A folder step opens the collection page with that folder selected |
| Content | The page | |
| Right rail | On a document: outline and Facts. On a list or search: filters | Hidden below 1280 px; becomes a button that opens a panel |

**The user manual.** The frame links to the user manual (prd.md, FR-G4), so it is one click from every screen in the frame. The link holds the address where the manual is read: plan.md, decision 11, settles it, and the portal does not build that address itself.

**Navigation entries:**

- **Browse.** Initiatives, Applications, Infrastructure. Each expands to its collections. An archived collection is greyed out.
- **Views.** *My drafts* (documents the signed-in user authored with status `draft`), *In review* (`in-review`), *Needs fixing* (documents with issues, R2), and views the user saved.
- **Recent.** The last ten documents the user opened, kept in the browser.

**Keyboard shortcuts:**

| Key | Action |
|---|---|
| `⌘K` or `Ctrl+K`, `/` | Open search |
| `n` | New document |
| `e` | Edit the current document |
| `⌘S` or `Ctrl+S` | Save in the editor |
| `Esc` | Close a dialog or a panel |
| `?` | Show shortcuts |

## 6. Screens

Every screen lists its purpose, a wireframe where it helps, behaviour, states and the API calls it makes. Release markers (R1, R2, R3) follow prd.md.

### 6.1 Home

**Purpose:** answer "what needs me today?" and give a way in.

```text
┌──────────────────────────────────────────────────────────────────┐
│ Good morning, jane                                               │
│                                                                  │
│ NEEDS YOU                              RECENTLY UPDATED          │
│ ┌────────────────────────────────────┐ ┌────────────────────────┐│
│ │ In review for you          3       │ │ Checkout: container…   ││
│ │  ▸ Checkout v2 PRD         in-review│ │ Checkout · 2 days ago  ││
│ │  ▸ Use outbox for events   in-review│ │ Kafka runbook          ││
│ │  ▸ PSD2 reporting PRD      in-review│ │ Payments · 3 days ago  ││
│ ├────────────────────────────────────┤ │ …                      ││
│ │ With issues (R2)           5       │ └────────────────────────┘│
│ │ Indexing failed (R2)       1       │                           │
│ └────────────────────────────────────┘ ┘────────────────────────┘│
│ Pinned: Applications › Checkout   Initiatives › PSD2   + Pin     │
└──────────────────────────────────────────────────────────────────┘
```

- **Needs you:** documents with status `in-review` where the signed-in user is a reviewer or an owner. If `reviewers` is empty, owners see the document.
- **Recently updated:** the ten most recently updated documents, with collection and time.
- **Pinned collections:** a per-user list kept in the browser.
- **Empty instance:** when there are no documents, the page shows three steps with buttons: create a collection, create a document, invite a colleague.
- **API:** `GET /v1/documents?status=in-review&owner=…`, `GET /v1/documents?sort=updated:desc&limit=10`, `GET /v1/collections`. Issue and failure counts arrive with R2.

### 6.2 Search

**Purpose:** find a document by words or by meaning.

```text
┌──────────────────────────────────────────────────────────────────┐
│ [ how do we avoid double charging?           ]  Hybrid ▾   Search│
│ Active documents ✕   Type: PRD ✕   Application: Checkout ✕     │
├────────────────────────────────────┬─────────────────────────────┤
│ 12 results                        │ FILTERS                     │
│ ┌────────────────────────────────┐ │ Type                       │
│ │ Checkout v2: asynchronous…     │ │  □ prd  □ architecture     │
│ │ applications/checkout/prd-v2.md│ │  □ adr  □ rfc …            │
│ │ prd · in-review · applications │ │ Status                     │
│ │ …we must <mark>avoid charging  │ │  □ draft  □ in-review …    │
│ │ the customer twice</mark> when…│ │ Stage                      │
│ │ Applications: Checkout, Ledger │ │ Collection                 │
│ └────────────────────────────────┘ │  □ Initiatives (3)         │
│ ┌────────────────────────────────┐ │  □ Applications (12)       │
│ │ Reconciliation design          │ │ Owner · Tags · Labels      │
│ │ …2 more matching sections  ▸   │ │ Milestone · Updated        │
│ └────────────────────────────────┘ │ Classification              │
│                        Load more → │                        Reset│
└────────────────────────────────────┴─────────────────────────────┘
```

- **Query.** The field accepts the keyword syntax: quoted phrases, `or`, and `-` to exclude. A hint under the field shows this until the first successful search.
- **Mode.** Hybrid is the default. Keyword and Semantic are the alternatives (R2). In R1 only keyword search exists and the selector is hidden.
- **Active documents.** A filter that excludes rejected, superseded, deprecated and withdrawn documents is on by default, as a visible chip that can be removed.
- **Filters.** The same panel as on collection pages (6.3), with one addition: collections are grouped by kind and show counts.
- **Result card.** Title, path, type, status, the collection, the snippet with highlights and the heading it came from. One card per document; when other sections of the same document match, a line "N more matching sections" expands them (R2).
- **Debug.** Signed-in users can switch on scores, which show the keyword and semantic rank of each result (R2).
- **States.** No results: offer to remove filters, switch to semantic (R2), and check the spelling. Results may lag by a few seconds after a write; a note appears when documents are still `indexing`.
- **API:** `GET /v1/search?q=&mode=&…filters`, `GET /v1/search?…&group_by=section` (R2), `GET /v1/documents/facets` (R2).

### 6.3 Collection

**Purpose:** see what a team or an initiative has written, and get into a folder.

```text
┌──────────────────────────────────────────────────────────────────┐
│ Applications › Checkout                          + New document  │
│ Checkout service · owners: payments-platform · 24 documents      │
│ Documents   Folders   About                                      │
├──────────────────────────────────────────────────────────────────┤
│ Active documents ✕   Type ▾   Status ▾   Sort: Updated ▾         │
│ Title                            Type     Status    Updated      │
│ Checkout: container view and…    architec… approved  2 days ago  │
│ Checkout v2 PRD                  prd      in-review 3 days ago  │
│ adr/2026-11-12-use-outbox-for-…  adr      approved  17 days ago │
│ runbooks/deploy-checkout.md      runbook  approved  20 days ago  │
│ …                                                       Load more│
└──────────────────────────────────────────────────────────────────┘
```

- **Header.** Name, description, owners, number of live documents. An archived collection shows a banner and no New button.
- **Documents tab.** A table with the filters on top. Columns: Title with its path below, Type, Status, Stage, Owners, Updated. Clicking a column sorts. "Load more" uses the cursor.
- **Folders tab.** A tree of the folder prefixes under the collection, loaded one level at a time from `GET /v1/documents/folders`, so that a large collection is not read in full to draw the tree. Each folder shows the number of live documents under it. Selecting a folder filters the table by path prefix. The selected folder is kept in the address (`?path=…`), so that a folder can be linked to, and a folder step of the breadcrumb opens it. New documents can be created in a folder.
- **About tab.** The collection's fields, editable by administrators.
- **Row menu.** Open, Edit header, Approve (when allowed), Delete.
- **States.** Empty collection: "No documents yet" with a New button. No match for the filters: a Reset button.
- **API:** `GET /v1/documents?collection=applications/checkout` (with `path=` inside a folder), `GET /v1/documents/folders?collection=…&path=…` (the tree), `GET /v1/collections/applications/checkout`, `PATCH /v1/collections/{kind}/{slug}`.

### 6.4 Document: Read

**Purpose:** read the document and know what it is.

The page is the application frame of section 5. The parts specific to a document:

- **Header band.** Type, status and stage badges; title; a line with owners, the last author, the time of the last update, the revision and the index state. When the document is approved, the line also reads "Approved by alice on 20 November 2026".
- **Actions.** Edit (primary), Approve or Withdraw approval (when it applies, see 7.1), and a menu: Edit header, New document here, Upload a file, Download, Copy link, Copy API path, Delete.
- **Article.** The rendered document. Code blocks are highlighted, tables are formatted, Mermaid diagrams are drawn, and internal links open the target document in Blueprint.
- **Right rail.** An outline built from the headings, and the Facts card with the type's fields as links to the collections and documents they name. Below it: counts of links and assets.
- **Tabs.** Read, Header, Versions, Links, Assets, Activity.
- **Old revision.** At `/d/{id}/v/{revision}` a banner reads "Revision 2 of 5" with buttons to open the latest and to compare.
- **Non-Markdown documents.** PDFs open in the browser's viewer. Any other type shows a card with the file name, its type and size, and a Download button.
- **Raw HTML.** A document containing raw HTML shows a small notice above the article. The HTML is rendered but sanitised.
- **API:** `GET /v1/documents/{id}`, `GET /v1/documents/{id}/content?links=resolved`, `GET /v1/documents/{id}/versions/{n}/content` (old revision).

### 6.5 Document: Edit

**Purpose:** change the content safely.

```text
┌──────────────────────────────────────────────────────────────────┐
│ Editing  r4 → r5          ⌘S Save as new revision   Discard      │
│ Change note (optional) [                             ]           │
├───────────────────────────────┬──────────────────────────────────┤
│ 1 ---                         │ Checkout: container view         │
│ 2 title: Checkout: container… │ ═══════════════════════════       │
│ 3 type: architecture          │                                  │
│ 4 status: in-review           │ The checkout service is split    │
│ 5 …                           │ into three containers.           │
│ 6 ---                         │                                  │
│ 7 # Checkout: container view  │ ┌──────────────┐                 │
│ 8                             │ │  container   │                 │
│ 9 The checkout service is…    │ └──────────────┘                 │
├───────────────────────────────┴──────────────────────────────────┤
│ ⚠ Line 4: status must be one of draft, in-review, approved, …    │
└──────────────────────────────────────────────────────────────────┘
```

- **Layout.** Markdown source on the left, preview on the right. Three switches: split, source only, preview only.
- **Editor.** A code editor with Markdown and YAML highlighting, line numbers and an undo history.
- **Save.** "Save as new revision" sends the content with the revision it was started from. An optional change note is stored with the revision. Saving with no changes says so and creates nothing.
- **Discard.** Leaving with unsaved changes asks for confirmation.
- **Images and files.** Dropping or pasting a file uploads it as an asset and inserts the relative link at the cursor. In a document that does not exist yet, the files are kept in the browser and uploaded at the first save.
- **Link help.** Typing `[/` searches documents and inserts a relative link. Typing `![` searches the document's assets.
- **Problems.** Validation problems are listed under the editor with their line and column. Clicking one moves the cursor there. See 7.3.
- **API:** `PUT /v1/documents/{id}/content` with `If-Match`, `POST /v1/documents/{id}/assets`.

### 6.6 Document: Header

**Purpose:** see and change what a document is, without touching its text.

- **Layout.** A form in three groups: Common fields (title, type, collection, status, stage, owners, authors, reviewers, tags, labels, classification, language, milestone, links, related, supersedes), the type's fields, and System fields (id, created, updated, revision, approved by, approved at, aliases) which are read-only.
- **Type fields.** Only the group for the document's type is shown. Changing the type swaps the group and warns that fields of the old type will be lost.
- **Fields with references.** Collections and documents are chosen with a search picker, so a reference cannot point to something that does not exist.
- **Tags and labels.** Tags are entered with suggestions from tags already in use. Labels are key and value pairs.
- **Extensions.** Fields starting with `x_` are shown in a small editable list under "Extensions".
- **Raw YAML.** A toggle shows the header as YAML and allows editing it directly. Errors reported by the API are mapped back to the fields when possible.
- **Save.** Saving sends only the header. The document text is untouched and a revision is created.
- **API:** `PATCH /v1/documents/{id}` with `If-Match`, `GET /v1/collections`, `GET /v1/documents?q=` (for pickers).

### 6.7 Document: Versions

**Purpose:** see how a document changed, and go back if needed.

- **List.** One row per revision: number, author, time, change note, size. The current revision is marked.
- **Compare.** Selecting two rows shows the differences side by side, with changed lines highlighted in the Markdown source.
- **View.** Any revision opens read-only with the banner of 6.4.
- **Revert.** "Revert to this revision" asks for confirmation, then creates a new revision with the same content. It never deletes history.
- **API:** `GET /v1/documents/{id}/versions`, `GET /v1/documents/{id}/versions/{n}`, `GET /v1/documents/{id}/versions/{n}/diff?against={m}` (R2), `POST /v1/documents/{id}/revert`.

### 6.8 Document: Links (R2)

**Purpose:** see what a document points to, what points to it, and what is broken.

- **Issues.** At the top, the list of issues: broken document links, missing assets, anchors that do not exist, raw HTML, header warnings. Each row has the line, a description and a "Fix" button that opens the editor at that line.
- **Outgoing links.** A table of links in the document: text, target, whether it resolves, line. Unresolved targets are marked.
- **Backlinks.** Documents that link to this one, with the sentence in which the link appears.
- **Recompute.** A button asks the API to re-resolve the links.
- **API:** `GET /v1/documents/{id}/issues`, `GET /v1/documents/{id}/links`, `GET /v1/documents/{id}/backlinks`.

### 6.9 Document: Assets

**Purpose:** manage the files attached to a document.

- **List.** Name, preview for images, type, size, time of the last update, and whether the current revision uses it. Unused assets are marked.
- **Upload.** A drop zone that accepts several files. Names are taken from the files and checked for allowed characters.
- **Replace.** Replacing a file creates a new version of the asset. Older versions stay listed and can be downloaded.
- **Open.** Images open enlarged, PDFs open in the browser, anything else downloads.
- **Delete.** Asks for confirmation and warns when the current revision uses the file.
- **Deleted assets.** For administrators, a switch shows the assets of the document that were deleted within the retention period, marked as deleted with the time. Each has a Restore button. The restore is refused when a new asset has taken the name, and the portal says so.
- **Text assets.** Text-type assets are shown with their content when small.
- **API:** `GET/POST /v1/documents/{id}/assets` (with `include_deleted=true` for the deleted ones), `GET/PATCH/DELETE /v1/documents/{id}/assets/{name}`, `GET …/assets/{name}/versions`, `GET …/assets/{name}/versions/{n}`, `POST /v1/assets/{id}/restore`.

### 6.10 Document: Activity

**Purpose:** see who did what to this document.

- **Events.** One row per event: time, actor, action, and the change for status changes ("in-review → approved"). Versions, status changes, approvals, header changes, deletions and restorations all appear.
- **Actors.** A human account is shown with its name. A service client is shown with its name and a "service" badge, so an edit made by an agent is recognisable as such.
- **API:** `GET /v1/audit?document={id}`.

### 6.11 New document

**Purpose:** start a document the right way.

1. **Choose the type.** Six cards, one per type, each with a line of description and the fields it requires.
2. **Place it.** Collection (searched by kind), folder (optional), file name (derived from the title, editable), title.
3. **Edit.** The editor opens with the template of that type. The header is filled in: title, type, collection, the signed-in user as owner and author, status `draft`.

- **Upload instead.** Dropping a file on the first step creates a non-Markdown document. Markdown files become Markdown documents. Any other file type opens the Header form with the file attached.
- **Path in use.** When a document already exists at that path, the form says so and links to it.
- **API:** `GET /v1/templates/{type}`, `POST /v1/documents`, `GET /v1/collections`.

### 6.12 Admin

**Purpose:** operate Blueprint. Visible to accounts with an administration scope.

| Section | Contents | API |
|---|---|---|
| Collections | All collections by kind. Create, edit, archive | `GET/POST /v1/collections`, `PATCH /v1/collections/{kind}/{slug}` |
| Clients and tokens | Service clients with their scopes and last use. Creating one shows the token once. Revoking | `GET/POST /v1/clients`, `DELETE /v1/clients/{id}` |
| Jobs | Pending, running and dead jobs with their error. Retry | `GET /v1/jobs`, `POST /v1/jobs/{id}/retry` |
| Search index | The index profile, document counts by index state. Reindex a document, a collection or everything, with progress | `POST /v1/admin/reindex` (R2) |
| Storage | Number and size of stored blobs. Run garbage collection | `POST /v1/admin/gc` |
| Deleted documents | Documents deleted within the retention period. Restore | `GET /v1/documents?include_deleted=true`, `POST /v1/documents/{id}/restore` |
| Audit log | Filter by document, client, actor, action and time range | `GET /v1/audit` |

Human accounts themselves are a configured list and are not managed here; the page says where they are configured.

## 7. Flows that cross screens

### 7.1 Approval

Only a human account can approve, and every human account may.

- **Where.** The Approve button is in the header band of a document whose status is `draft`, `in-review` or `rejected`. It is never shown to service clients, which do not use the portal.
- **What it does.** A confirmation dialog: "Approve *Checkout v2 PRD*? Your name and the time will be recorded in the document." On confirmation the status is set to `approved`. The service records `approved_by` and `approved_at` and stamps them into the header.
- **After.** The badge turns green and the header band shows "Approved by jane, just now".
- **Moving on.** Once approved, a document can be marked `superseded` or `deprecated` from the Header tab. Superseding requires choosing the document that replaces it.
- **Failure.** If the service rejects the change, the dialog shows the reason and the document is reloaded.

### 7.2 Saving and conflicts

- Every save sends the revision the edit started from. If someone saved in between, the service answers that the revision changed.
- The portal then shows a comparison: "alice saved revision 5 while you were editing revision 4", with their text and yours. Two choices: reload the document, or save yours as a new revision on top of theirs.
- If the content is identical to the current revision, the service creates nothing and the portal says so.

### 7.3 Validation

- **While typing.** The header is checked in the browser with the same rules the service applies, through a shared schema. Problems appear immediately in the form and in the editor.
- **On save.** The service checks again. Its answer lists each problem with a field, a line and a column. The portal marks them in the editor and lists them underneath.
- **Not blocking.** Unknown document references are warnings, not errors. They appear on the Links tab.

### 7.4 Index state

- A document shows its index state next to the revision: queued, indexing, indexed, or failed.
- The page re-reads the document every few seconds while it is queued or indexing.
- A failed document shows a "Failed" mark with the error and a Retry button. It can still be read and edited.

### 7.5 Uploading files

- Types are checked by the service against the file's content, not its name. A rejected file is reported per file, and the others in the batch continue.
- The size limits are shown in the drop zone before the upload starts.
- **Progress.** Each file shows its progress while it uploads and can be cancelled until it is complete. A file that is refused, or is over the limit, keeps its reason until it is removed from the list.
- **The limits are not kept in the portal.** They are settings of the backend, so the portal reads them from the API. Which read gives them is question Q9.

### 7.6 Deleting and restoring

- Deleting a document or an asset asks for confirmation and states that it can be restored for 30 days.
- Deleted documents are listed in Admin under "Deleted documents", with a Restore button.
- Deleted assets are listed on the document's Assets tab, for administrators, with a Restore button (6.9). A new asset may have taken the name in the meantime; the restore is then refused, and the portal says so.

### 7.7 Signing in

- **The portal has a sign-in page.** The person enters an account. The portal checks it against the API (`GET /v1/whoami`) and keeps the credentials for the lifetime of the tab, in the browser's session storage.
- **The portal sends the credentials itself.** Every call to the API carries the `Authorization` header. This is what makes the portal work in every deployment of 13.1: on the same origin as the backend, or on another server.
- **Images, downloads and inline PDFs are fetched the same way.** The portal requests them with the header and shows them from local copies. A plain `<img>` tag cannot send the header.
- **No process is needed on the portal's side.** Because the portal signs in and sends the credentials itself, it runs as plain static files, including in an S3 bucket behind CloudFront.
- **Sign-out** clears the credentials. Closing the tab does the same.
- **A real session** replaces the stored credentials with the move to OpenID Connect.
- **Storing credentials in the browser** is only as safe as the portal's pages. Markdown is sanitised before it is rendered (13.3), and the portal sets a content security policy.

This replaces an earlier proposal to rely on the browser's own sign-in prompt. That works only when the portal and the backend share an origin, which static hosting rules out.

### 7.8 Following links

- A link to another document opens that document in Blueprint.
- A link to an asset opens it with the asset viewer.
- A link to the outside opens in a new tab.
- The service returns resolved links that point at the API. The portal rewrites document links to its own routes and opens assets through its own requests, with the credentials.

## 8. States every screen must handle

| State | Presentation |
|---|---|
| Loading | A skeleton of the page's shape. Never a blank page |
| Empty | A short sentence and the one action that fixes it |
| Error | A panel with what failed, the request id and a Retry button |
| Not signed in (401) | The sign-in page, with the reason after a failed attempt. After three failures, it also says who to ask |
| Not found (404) | A page with a search field and a link to Home |
| Already exists (409) | Inline: "A document already exists at this path", with a link to it. For an asset: "An asset with this name exists". It is also the answer when a deleted asset cannot be restored because its name is taken |
| Revision changed (412) | The comparison of 7.2 |
| Invalid (422) | Problems marked at their field or line |
| Uploading | Per file: its name, its progress and a Cancel button. A refused or oversized file keeps its reason; the other files of the batch go on (7.5) |
| Too many requests (429) | A message with the seconds to wait, then an automatic retry |
| Service not ready (503) | A plain maintenance page |
| Portal switched off | Applies when the backend serves the portal. No portal pages exist. The backend answers `/` with a plain `404` that says the portal is disabled. The API, MCP and health routes are unaffected |
| Backend unreachable or not allowed | A panel with the backend address the portal was given and a Retry button. In static hosting this usually means the backend does not allow the portal's origin |
| Configuration missing | The portal finds no `config.json` where it was served from. It cannot start, and says so with the address it looked at |
| Index pending or failed | A mark next to the revision, with details on hover |

Every error carries the request id from the API response, so a report can be matched to the logs.

## 9. Visual system

The values are tokens. Their defaults are proposals.

| Token group | Proposal |
|---|---|
| Typography | The system's interface font for reading. A monospace font for code, the header in raw form and paths. Article text at 16 to 18 px with a line length of at most 80 characters |
| Density | Comfortable by default, with a compact setting for tables |
| Colour | A neutral palette. Colour carries meaning only in badges and alerts |
| Dark mode | Follows the system setting, with a manual switch |
| Icons | One open icon set, used with a text label wherever meaning matters |

**Status badges.** Each has a text label, so colour is never the only signal.

| Status | Colour | Note |
|---|---|---|
| `draft` | Neutral grey | |
| `in-review` | Amber | |
| `approved` | Green | |
| `rejected` | Red | |
| `withdrawn` | Orange | |
| `superseded` | Purple | Title followed by "superseded by …" |
| `deprecated` | Grey, title struck through | |

**Type icons.** `prd`: document. `architecture`: stacked boxes. `adr`: a branching path. `rfc`: a speech bubble. `runbook`: a wrench. `guide`: a compass.

**Stage badges.** Outlined, in the neutral colour, to keep them clearly secondary to the status.

## 10. Accessibility and screen sizes

- Target: WCAG 2.2 level AA. Contrast, visible focus, no information by colour alone.
- All flows are usable with the keyboard. Dialogs trap focus and return it on close. The folder tree follows the tree pattern of ARIA.
- Screen reader names for icon buttons, live regions for save results and index state changes.
- **Wide (1280 px and more):** three regions as in section 5.
- **Medium (768 to 1279 px):** the right rail becomes a button. The editor shows source or preview, not both.
- **Narrow (below 768 px):** one column, made for reading. Editing is possible but not optimised.

## 11. Components

| Component | Used on | Notes |
|---|---|---|
| `StatusBadge`, `StageBadge`, `TypeIcon` | Everywhere | Section 9 |
| `HeaderBand` | Document | Badges, title, meta line, actions |
| `DocTabs` | Document | Read, Header, Versions, Links, Assets, Activity |
| `FilterBar`, `FilterPanel`, `FacetGroup` | Search, Collection | One implementation for both (facets R2) |
| `DocTable` | Collection, Admin | Sorting, cursor paging, row menu |
| `SearchResultCard` | Search | Snippet with highlights |
| `FolderTree` | Collection | Path prefixes, one level loaded at a time |
| `SplitEditor` | Edit, New | Source, preview, problems |
| `HeaderForm` | Header, New | Common, type and system groups |
| `ReferencePicker` | HeaderForm | Collections and documents |
| `DiffView` | Versions, conflicts | Side by side |
| `Timeline` | Versions, Activity | |
| `AssetCard`, `DropZone` | Assets, Edit, New | Previews, multi-file upload with its progress, versions, restore of a deleted asset |
| `IssueList` | Links, Edit, Home | With "Fix" |
| `EmptyState`, `ErrorPanel`, `ConfirmDialog`, `Toast` | Everywhere | Section 8 |
| `IndexStateMark` | Document rows, HeaderBand | Re-reads while pending |

## 12. Routes and the API calls behind them

| Route | Screen | API |
|---|---|---|
| `/` | Home | `GET /v1/documents` (two queries), `GET /v1/collections` |
| `/search` | Search | `GET /v1/search` |
| `/c/{kind}` | Collections of a kind | `GET /v1/collections?kind=` |
| `/c/{kind}/{slug}`, with `?path=` for a folder | Collection | `GET /v1/documents?collection=`, `GET /v1/documents/folders`, `GET /v1/collections/{kind}/{slug}` |
| `/d/{id}` and `/d/{id}/v/{revision}` | Read | `GET /v1/documents/{id}`, `GET …/content?links=resolved` |
| `/d/{id}/edit` | Edit | `PUT /v1/documents/{id}/content`, `POST …/assets` |
| `/d/{id}/header` | Header | `PATCH /v1/documents/{id}` |
| `/d/{id}/versions` | Versions | `GET …/versions`, `POST …/revert` |
| `/d/{id}/links` | Links (R2) | `GET …/issues`, `GET …/links`, `GET …/backlinks` |
| `/d/{id}/assets` | Assets | `GET/POST /v1/documents/{id}/assets`, `GET …/assets/{name}/versions`, `POST /v1/assets/{id}/restore` |
| `/d/{id}/activity` | Activity | `GET /v1/audit?document=` |
| `/new` | New document | `GET /v1/templates/{type}`, `POST /v1/documents` |
| `/admin/{section}` | Admin | Section 6.12 |
| any | Frame | `GET /v1/whoami` |

The API tables of prd.md and architecture.md were completed at the same time as this document, with the endpoints the portal needs: the revision diff, facets, restoring a deleted document, retrying a job, garbage collection, the audit log and service clients. On 2026-11-29 they were completed again for the portal's tree of folders, the versions of an asset and the restoring of a deleted asset (FR-L7, FR-A4, FR-A5).

When the portal is switched off, none of the routes in this table exist.

## 13. How the portal is built and switched on

The shape in 13.1, the two settings and the three deployments are what the product owner confirmed on 2026-11-29: the portal shares the repository with the backend, one setting switches it on, a second points it at a backend, and it runs in S3 behind CloudFront or in a container on a server. Bun, React and Mantine are decided as well. Locally everything runs in containers, and `bun run dev` starts backend and frontend as the settings say. The rest of the stack in 13.2 is a proposal.

### 13.1 Shape

Blueprint is one product in one repository, `github.com/hacking-robot/blueprint`, with the API and the portal as separate parts of the code. The API does not depend on the portal. The portal depends on the API.

- **The portal is a single-page application** of static files. It calls the same REST API as every other client.
- **One code base, separated code.** The API is at the repository root, where it is being built. The portal is added as a package of its own, and the header schemas that both need move to a package of their own. Proposed layout:

  ```text
  /                 Blueprint API, at the repository root
  web/              the portal
  packages/schemas  header schemas and API types, shared by both
  ```

- **Two settings control the portal.**

  | Setting | Proposed name | Default | What it does |
  |---|---|---|---|
  | Portal switch | `PORTAL_ENABLED` | Off | When on, the backend serves the portal's files from its own origin |
  | Backend address | `PORTAL_API_BASE_URL` | Empty, meaning the backend that serves the portal | Where the portal sends its calls to the API |

- **The portal's files are always built,** so that an API-only deployment can switch the portal on later without building a new image.
- **The portal reads the backend address from a file,** `config.json`, next to its own files. The address is never baked into the build, so one build serves every deployment. Whichever serves the portal writes the file: the backend from its setting, or the deployment when it uploads the files.
- **The portal needs no process of its own.** It is static files. The sign-in page of 7.7 is what makes this possible: the portal sends the credentials itself, so nothing has to add them on the way.

Three ways to deploy it:

| Deployment | Portal served by | Backend address | Cross-origin |
|---|---|---|---|
| Same server | The backend, switch on | Empty | Not needed |
| Static hosting | A static server, an S3 bucket behind CloudFront, or any other CDN | Set in `config.json` | Needed |
| One address for both | CloudFront, or a reverse proxy, in front of both | Empty for the browser | Not needed |

- **Same server.** The API process serves the portal's files from its own origin. Portal page routes fall back to the portal's entry page, except `/v1`, `/mcp`, `/healthz` and `/readyz`, and the API documentation at `/docs`, which stay API routes.
- **Static hosting.** The backend runs elsewhere. It must accept requests from the portal's origin: that origin, the `Authorization` header, and the methods and response headers the portal uses. This is a setting of the backend, separate from the two above: `PORTAL_ORIGINS` in architecture.md, section 11.1. What S3 and CloudFront need is in 13.4.
- **One address for both.** A single CloudFront distribution, or a reverse proxy, sends the API paths to the backend and everything else to the portal's files. From the browser's point of view that is the same-server deployment, without cross-origin configuration.
- **When the switch is off,** the portal's routes do not exist on the backend. `/` answers `404`, and the API, MCP and health routes work exactly as before.

architecture.md D-17 and its sections 9, 11.1 and 11.4 describe these three deployments and the same settings. They were brought in line on 2026-11-29.

### 13.2 Recommended libraries

Bun, React and Mantine are decided (product owner, 2026-11-29). Everything else in this table is a proposal.

| Need | Choice or proposal | Why |
|---|---|---|
| Runtime and package manager | Bun (decided) | One toolchain for the API and the portal |
| Framework | React (decided) | The widest choice of components and tooling |
| Interface components | Mantine (decided) | A complete set of accessible components |
| Build and dev server | Vite on Bun, or Bun's own bundler | Decided when the portal's first slice is built |
| Server data | TanStack Query | Caching, background re-reads for the index state |
| Routing | TanStack Router | Typed routes |
| Editor | CodeMirror 6 | Markdown editing with a marked region for the header |
| Markdown rendering | `markdown-it`, sanitised with DOMPurify | Fast, strict CommonMark. The API does not render, so the choice is independent of the API's parser |
| Code highlighting | Shiki | |
| Diagrams | Mermaid | Architecture documents contain Mermaid diagrams |
| Differences | jsdiff | Revisions and conflicts |
| Forms | react-hook-form with Zod | The header form uses the shared schemas |
| Folder tree, tables | The `Tree` and `Table` components of Mantine | No second component library. `Tree` has been in Mantine since 7.10, by its changelog. Not tried |
| Uploads | No library. The API client sends the files as `multipart/form-data`, built with the browser's `FormData` | Uploads are multipart requests to the API (FR-A1 in prd.md). Presigned URLs come in R3 |

Nothing of the portal has been built or tested in this project yet. Nor was an alternative weighed for any proposal above: the editor, for one, was not compared with other editors, and a rich-text editor is excluded by scope alone (1.2). The bundler, the router and the API client are first tried in P3 of plan.md. The editor, the renderer, the code highlighter, the diagrams and the difference view are tried in a scratch project before P5, the first slice that uses them.

### 13.3 Rules

- **Schemas are shared.** The header schemas live in `packages/schemas`. The service validates with them, the portal validates with them, and the OpenAPI document is generated from them.
- **The portal is optional.** Nothing in the API may depend on the portal being switched on.
- **One API client.** It adds the revision to write calls, turns problem details into typed errors and keeps the request id.
- **Render safely.** Markdown output is sanitised. Raw HTML is allowed only through the sanitiser.
- **Tests.** Component tests for the screens, and end-to-end tests for the main flows that run against the Compose `app` profile.

### 13.4 Deployment

**Same server.** The portal's files are built in a stage on `oven/bun:1.4.5-slim` and copied into the Blueprint API image, next to the API's sources. There is one image for the API and the indexer, as in architecture D-16, and no separate container for the portal. This is also how the portal runs in a container on a server (product owner, 2026-11-29).

**Locally.** Everything runs in containers (product owner, 2026-11-29). `bun run dev` starts `api`, and when the portal is switched on also `web`, a container that runs the portal's dev server on the sources mounted from `web/`, with hot reload. That server forwards the API paths to `api`, so that the browser sees one origin, as on the same server (architecture D-16).

**S3 behind CloudFront.** The same files are uploaded to a bucket, together with a `config.json` that names the backend. What the distribution needs:

| Concern | Setting |
|---|---|
| Bucket access | Origin Access Control, so that the bucket stays private. AWS recommends it over the older origin access identity. It requires a plain bucket origin, not a website endpoint |
| Page routes | Custom error responses for `403` and `404` that return `/index.html` with status `200`. CloudFront lists `200` among the codes it can return with a custom error page |
| Caching of files | A short `Cache-Control` on `index.html` and `config.json`, so that a release is picked up at once. A long, immutable one on the hashed asset files |
| Caching of the fallback | A low error caching minimum TTL for those two codes. CloudFront caches errors for 10 seconds by default, and never less than 1 second for an S3 origin |
| Access to the files | Public by default. They hold no secrets: every request for a document needs an account, which the backend checks |

Release scripts invalidate `index.html` and `config.json`.

**One address for both.** In a CloudFront distribution that also sends the API paths to the backend, that behaviour must forward the `Authorization` header and every method the API uses. This has not been verified against CloudFront.

The CloudFront settings above were checked against AWS documentation on 2026-11-29, not tried: [custom error responses and their response codes](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/custom-error-pages-response-code.md), [how long errors are cached](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/custom-error-pages-expiration.html), and [Origin Access Control](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html).

## 14. What ships when

The portal is built against the API releases. A screen can only ship with the API parts it uses.

| API release | Portal |
|---|---|
| R1 | Frame, sign-in, Home, Collection, Document (Read, Edit, Header, Versions, Assets, Activity), New document, Admin (Collections, Clients, deleted documents) |
| R2 | Search with Hybrid and Semantic, Links and issues, index state, facets, revision diff, Admin (Jobs, Search index, Storage, Audit log) |
| R3 | Import with its report, subscriptions |

## 15. Open questions

| # | Question | Current proposal |
|---|---|---|
| Q1 | Which libraries around Bun, React and Mantine? | Bun, React and Mantine are decided (2026-11-29). The rest of section 13.2 is a proposal, not compared with alternatives and not tried yet |
| Q2 | Do all human accounts have administration rights in version 1? | Yes. They are a small, hardcoded, trusted list |
| Q3 | What domain names serve Blueprint? | One origin in the same-server deployment. In static hosting, the CloudFront domain or a custom domain for the portal, which the backend must allow |
| Q4 | How much must work on a phone? | Reading well, editing possible (section 10) |
| Q5 | Is a document's Activity visible to every signed-in person? | Yes. The full audit search stays with administrators |
| Q6 | In static hosting, does the backend allow the portal's origin directly, or does one CloudFront distribution sit in front of both? | Allow it directly. The combined distribution is the alternative if the backend should not accept browser requests from other origins |
| Q7 | Are `PORTAL_ENABLED` and `PORTAL_API_BASE_URL` the right names? | Working names, until the backend code settles them |
| Q8 | Must access to the portal's files on CloudFront be restricted, for example to the company network? | No in version 1. The files hold no secrets. Restriction can be added later with CloudFront |
| Q9 | How does the portal learn the upload limits it shows before an upload (7.5), when they are settings of the backend? | The API returns them in one read that every signed-in caller can make. Its route is added to prd.md and architecture.md once this is confirmed |
