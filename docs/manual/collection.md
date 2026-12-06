# Finding documents: a kind, a collection

Documents live in collections, and a collection is of one of three kinds: an initiative, an application or a piece of infrastructure. You reach a collection from the side navigation, from the home page, or by its address.

## The collections of a kind

1. In the side navigation, under **Browse**, choose a group: **Initiatives**, **Applications** or **Infrastructure**. The number beside the name is the number of its collections.
2. The group opens. Choose a collection.

The page of a kind is reached from the page of a collection as well: the first step of its path, **Applications** in `Applications › Checkout`, leads there.

You can also open the page of a kind by its address, `/c/applications` for the applications. It shows the collections as cards, with the name of each, its description and its owners. An archived collection is greyed out and says **archived**.

A group with no collection yet says so. Collections are created by an administrator; the screen for it comes with the next ones.

## The page of a collection

The page shows the name of the collection, its description, its owners and how many documents it holds. Under the name, a line of tabs:

### Documents

The documents of the collection, twenty-five at a time, the ones changed most lately first. Each line has:

- the **title**, which opens the document, with its path under it;
- its **type**, its **state** and its **stage**;
- its **owners**;
- when it was **updated**;
- a menu at the right of the line, with **Open**. The other actions of this menu come with the screens that write.

When there are more documents, choose **Load more** at the end of the table.

#### Filter and sort

- **Active documents.** By default the table shows the documents that are alive: in draft, in review or approved. The chip **Active documents** says so. Choose the chip to see every document, the deprecated and the withdrawn too. The button then reads **All documents**; choose it to see the active documents alone again.
- **Type**, **Status**, **Stage**. Choose one to open its list, and choose values until the list is closed. What is chosen is written on the button, as in `Status: in-review`. The cross at its right clears the filter.
- **Sort.** Choose the head of a column: a second choice reverses the order. **Sort**, at the right of the filter bar, sorts by a column and says which.

The filters and the order are kept in the address of the page, so that a link takes who opens it to the same list. When no document matches, the page says **No document matches these filters.**, and **Reset** clears the filters. It keeps the folder and the order.

When the collection holds documents and none of them is active, the page says **No active document.** Choose **All documents** to see them.

### Folders

The folders of the collection, as a tree that opens one level at a time. Choose a folder: the page goes back to **Documents** and shows the documents in it and in the folders under it. The chip above the table, **Folder:**, names the folder and clears it when chosen; the path of the folder is written beside it.

With the keyboard, the arrows move in the tree: up and down from line to line, right to open a folder, left to close it or to go up, **Home** and **End** to its ends, and **Enter** to choose the line.

### About

The fields of the collection, as an administrator sets them: kind, slug, name, description, owners, default classification, labels, state, and when it was created, changed and archived.

## Pin the collection on the home page

Choose **Pin on Home**, at the right of the name. The button then says **Pinned on Home**, and choosing it again removes the pin. See [the home page](home.md).

## An archived collection

An archived collection says so in an orange band, with the date. Its documents are read there and not changed.

## When it does not work

What the page says, and what to do:

- **A skeleton of the page.** The collection has not come yet. The page comes by itself.
- **A panel with what failed.** Blueprint refused the call. The panel says why, and a **request id** for the person who administers Blueprint. Choose **Retry**.
- **This page tries again in N seconds.** Blueprint was asked too often. The page tries again by itself.
- **Blueprint is not ready.** Blueprint is starting, or it is being maintained. Wait, then load the page again.
- **The API could not be reached.** The portal could not reach Blueprint. The panel says at which address it looked. Choose **Retry**.
- **The sign-in page opens by itself.** Blueprint no longer knows your credentials. Sign in again.
- **There is no page at this address.** There is no collection at this address: it was removed, or the address was mistyped. An archived collection still has its page. Follow **Back to the home page**.

## Where to go from here

- [The home page](home.md)
- [Reading a document](document.md)
