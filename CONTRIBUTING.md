# Contributing to Blueprint

Blueprint takes contributions: a defect and its fix, a gap in the documentation, a feature the plan calls for. This page says what a change holds, how it is sent, and the agreement every contribution is made under.

## What a change holds

- **Its tests.** A change is sent once `bun run lint`, `bun run typecheck`, `bun test` and `bun run test:browser` pass. The integration and contract tests need Docker; `bun run test:unit` runs the others alone. The browser tests need the Chrome of the machine and nothing else: they build the portal and serve it from the application.
- **Its page of the documentation**, when a reader meets the change. The guide is checked against the code: a test sends every request of the guide to the service, runs every command whose output is shown, and holds every file the guide shows whole equal to the file in the repository.

"Run it locally" and "Check it" in the [README](README.md) say how a checkout is set up and what each command does.

### The portal in a browser

`bun run test:browser` opens the portal in Chrome, hidden, as the tests in `test/browser/` say. The application is the real one, with the services that need a store standing in, and a test chooses what the API answers.

A test begins with what `test/browser/helpers.ts` gives: `signIn(page)` then `atHome(page)`, or `signedIn(page)` for both; `apiFor(page)` stands in for `GET /v1/whoami` and keeps its calls, and a test changes the answer with `answerWith`. When a page surprises, read `test/browser/.output/` for the test that failed before changing either.

To look at the portal by hand, start the same server and open its address:

```sh
bun test/browser/serve.ts                        # builds the portal, then serves it on http://127.0.0.1:4318
bunx playwright cli open http://127.0.0.1:4318   # in Chrome, hidden; `snapshot` gives the page as a tree
bunx playwright cli close-all                     # when done
```

`playwright cli` is Playwright's command-line tool for an agent. It reads a page as a tree, clicks and types by what the tree names, lists the requests and the console, and answers the API for a page (`route`). It prints what it did as Playwright code, which is where a test begins. Its guide is in `.agents/skills/playwright-cli/`, which an agent loads by itself; `bunx playwright cli install --skills agents` writes it again once Playwright is changed. The account of the tests is `alice`, with the password `alice-password`. What the tool writes stays in `.playwright-cli/`, which Git ignores, since a snapshot may hold what was typed into a page.

## Send a pull request

A pull request goes to `main`. Its description says what the change does and why; a template lists what it holds.

## The contributor agreement

Every contribution is made under the [contributor agreement](CLA.md), which is based on the one of the Apache Software Foundation. In short:

- Your contribution stays yours: you keep the copyright, and the right to use it anywhere else.
- You give the maintainer a perpetual, irrevocable, worldwide, royalty-free license to use it, to change it, to distribute it and to sublicense it, and a license to the patents it needs.
- You state that the work is your creation and that you may license it; where your employer has rights to what you create, that you have their permission.

### Why there is an agreement

Blueprint is free software under the GNU Affero General Public License. A contribution made under that license alone could not be used by the maintainer in a product whose source is not published. With the agreement, the maintainer may build a hosted service on Blueprint and keep its source private, while the open project stays under the AGPL, and so does every copy of it.

### How to agree

Add your GitHub account to [`contributors.json`](contributors.json) in a pull request, with the date of the day:

```json
"your-login": "2026-12-05"
```

It can be the pull request that holds your change: the commit that adds the line is your agreement, and the maintainer merges the line with the change. You add the line yourself, for your own account alone: the maintainer does not merge a pull request that adds a line for another account.

You need no checkout to do it. In the pull request, under "Files changed", edit `contributors.json`; GitHub commits the line to your fork.

### The check

Every pull request runs a check named "The contributor agreement". A check is a result, pass or fail, that an automated job attaches to a commit; the rules of the repository let a pull request merge only when it passes.

This one passes when the account of the author of the pull request is on the list, in the pull request as it would be merged. Until it is, the check fails, and its log says the line to add: under "Checks", open "The contributor agreement". It reads no comment and no description; the item of the template is a reminder. The maintainer holds the copyright, and is the one account it does not ask.

### For a company

A company that would contribute on behalf of its employees does not use the list: it writes to the maintainer at <dpsz@protonmail.com>, and signs a corporate agreement.

## The hosted service

The maintainer may offer a hosted product built from Blueprint. The source of that product is not published, beyond what this repository holds. The contributor agreement is what allows it, and it is written here so that no one contributes under another idea.
