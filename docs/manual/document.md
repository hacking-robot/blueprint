# Reading a document

A document has one address, made from its id: `/d/`, then the id. Keep that address to come back or to send the document: it stays the same when the document is renamed or moved.

You can also open a document by its path, or by a path it had before: `/d/`, then the path. Blueprint finds which document the path names, and the portal opens it under the address of its id.

A document that is written in Markdown is shown as a page to read. Any other file is shown as a card with **Download**, and **Open** for a PDF.

## What the page shows

- **The band, above the document.** Its type, its state and its stage; its **title**; its **path**, where each folder is a link to the collection with that folder chosen. A line says who owns it, who changed it last and when, which **revision** it is and, when the document is approved, who approved it and when.
- **The index mark**, at the end of that line: *queued*, *indexing*, *indexed* or *failed*. The pointer on it says what it means. A document is found by the search only once it is indexed; it can be read before.
- **The menu of actions**, at the right of the band. See below.
- **The document**, under the tab **Read**. The other tabs, Header, Versions, Links, Assets and Activity, come with the screens that write.
- **The rail, on the right** on a wide screen:
  - **On this page**: the titles of the document, each a link to its part.
  - **Facts**: the fields of the header that belong to the type of the document, as links to the collections and the documents they name.
  - **Links** and **Assets**: how many there are. They are counted once the document is indexed; until then a dash stands there.

On a narrow screen the rail is a button, **On this page**, under the document. It opens the rail as a panel; **Close** shuts it, and so does a link to a part of the page.

## Follow a link in the document

- A link to **another document** opens it in Blueprint.
- A link to **a file of a document** downloads the file.
- A link to **a part of the document** scrolls to it, and the address of the page comes to name that part: keep it to send the person there. Write the part as its heading is written, `[[#Goals and non-goals]]`, or as the address names it, `#goals-and-non-goals`: both are found.
- A link to **another site** opens a new tab.

The first document with code or a diagram may take a moment to come: what colours the code and draws the diagrams is loaded then, and the browser keeps it for the next ones.

## The menu of actions

- **Download** takes the file of the document as it is stored.
- **Copy link** puts the address of the page on the clipboard.
- **Copy API path** puts the address of the document for the API on the clipboard, for a script or a client.

If the browser does not let the page copy, the text is shown selected, and one key copies it.

## Revisions

The page shows the latest revision. To read another one, add `/v/` and its number to the address of the document. The page then says **Revision N of M**:

- when it is the latest, **This is the latest revision.**;
- when it is not, **This is not the latest revision.**, with the note of its change when there is one, and **Open the latest**.

While the document waits to be indexed, the page reads it again every few seconds. If somebody changes it then, the page says **This document has changed**. Choose **Reload** to read the latest revision.

A document that is indexed already is not read again while you read it. To see a change, open the page again.

## When it does not work

What the page says, and what to do:

- **A skeleton of the page.** The document has not come yet. The page comes by itself.
- **Indexing failed**, with what went wrong. The document can be read all the same; it is not found by the search until it is indexed again. Tell the person who administers Blueprint: the button to try the indexing again comes with the screens that write.
- **A panel with what failed.** Blueprint refused the call. The panel says why, and a **request id** for the person who administers Blueprint. Choose **Retry**.
- **The file … of this document could not be read.** A file of the document did not come. Choose **Retry**.
- **This diagram could not be drawn. Its source is shown.** The diagram is written in a way that cannot be drawn. Its source stays in the page.
- **This page tries again in N seconds.** Blueprint was asked too often. The page tries again by itself.
- **Blueprint is not ready.** Blueprint is starting, or it is being maintained. Wait, then load the page again.
- **The API could not be reached.** The portal could not reach Blueprint. The panel says at which address it looked. Choose **Retry**.
- **The sign-in page opens by itself.** Blueprint no longer knows your credentials. Sign in again.
- **There is no page at this address.** No document is at this address, or no revision has that number. Follow **Back to the home page**.

## Where to go from here

- [The home page](home.md)
- [Finding documents: a kind, a collection](collection.md)
