# Blueprint: the developer guide

This guide is for the people, and for the coding agents working for them, who build on Blueprint: an application, a pipeline, a search consumer or an agent, on the REST API or on the MCP server. It takes you from a token to a working integration.

The pages are written with the code they describe, in the repository, and they change with it. A page appears here with the slice of the plan that adds what it describes.

| Page | What it covers |
|---|---|
| [Quick start](quick-start.md) | From an empty checkout to the first calls: the first token, an account for a person, a client made over the API, who you are, and revoking a client |
| [Collections](collections.md) | The context a document lives in: creating, listing, reading, changing and archiving one, and what a header may name |
| [Documents](documents.md) | A file with a header at a path: creating a Markdown document and one of another type, reading its metadata and its content, resolving a reference to it, and what is refused |
| [Versions](versions.md) | Changing a document that exists: replacing its file with `If-Match`, a write that changes nothing, a change of the header without the file, listing the versions and reading one, writing an older version again, and that only a person may approve |
| [Listing](listing.md) | Asking for the documents that meet filters: a filter sent more than once, a label, a folder, the order and its stable ties, the pages and their cursor, the count, the folders of a collection one level at a time, the documents that are deleted for a client that may delete, and what is refused |
| [Search](search.md) | Keyword search over title, summary, headings and body: web search syntax (phrases, `or`, `-excluded`), highlights, `lifecycle` and listing filters, cursor pagination, freshness, deleted documents, and scopes |
| [Links and link rewriting](links.md) | Reading outgoing links of a document and rewriting resolved internal links in place on read (`links=resolved`), live target checks when a target is deleted, and freshness |
| [Assets](assets.md) | Uploading one or more files attached to a document, byte-first type detection and refusal of executables/HTML, safe download headers and sandboxing for SVG, replacing and downloading versions, soft-deleting and restoring, and asset link rewriting |
| [Jobs and the index](jobs.md) | What the worker does with the job every write makes: a document from `pending` to `indexed`, a job that is dead with its last error, putting it back on the queue, the pages of the list, and the queue in `/readyz` |
| [Templates](templates.md) | Starting a document from the template of its type: reading the six skeletons, what each leaves out and why, a document made from one, and the day an ADR and an RFC are dated with |
| [The audit log](audit.md) | Who did what, when: the events of a document, of a client, of an actor, of an action and of a time range, what an event says, and the pages of the list |
| [Move, rename, delete and restore](lifecycle.md) | A document keeps its id: renaming it and moving it to another folder or collection, with every former path still resolving to it; what a deletion keeps, for how long a document can be restored, and what happens when its path was taken meanwhile |

Still to come in release R1: credentials and scopes in depth; the header field by field; errors and what to do about them; how to generate a typed client from the OpenAPI document.

The other documents of Blueprint are the [product requirements](../prd.md), the [architecture](../architecture.md), and the [user manual](../manual/index.md) for the people who use the portal.

## The reference of the API

Every operation is described at `/docs` of a running service, with an example of a request and of its answer. It is generated from the code, so it cannot fall behind it, and it needs no credentials. The document it is shown from is kept in the repository as [openapi.json](../../test/contract/snapshots/openapi.json), which is what to read when no service is running.

## How this guide is checked

The tests of the repository run the guide with the code, so an example that stops getting the answer it shows fails the build:

- A block is fenced with backticks or tildes, at the start of a line or at most three spaces in, as in a list item. A test names a block it cannot read, such as one inside a blockquote, instead of passing over it.
- A request is shown as the message the service receives, in a block marked `http`, and the block after it is the answer. A test sends every request to the real service, with a real database and a real object store, and compares the status, the headers shown and the body. A body that is text, such as the content of a document, is compared line by line, without the newline that ends its last line, which a block cannot show.
- A command is shown in a block marked `sh`. When a block marked `output` follows it, a test runs the command and compares what it prints. A command runs in the repository, where the reader runs it, and reaches the database and the object store of the page with the settings of the service. A command shown alone is not run by a test: `bun run dev` does not end.
- A value in angle brackets, such as `<token>`, changes from one run to the next. It stands for any value in an answer or an output, and for that value in a request. In a JSON answer it is the whole value of its field. A number it stands for is not remembered, so a value that has to be the same in two places is best shown as a string.

So when an example and the service disagree, the example is wrong: the test runs the service of the same checkout.
