import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { parseScriptArgs } from '../src/scripts/arguments'

// `bun scripts/contributor-agreement.ts --author <login>` says whether the author of a pull request
// agreed to CLA.md, which is to have their GitHub account in contributors.json. CI runs it on every
// pull request: one whose author has not agreed does not pass, and the message says how to.

const USAGE =
  'Usage: bun scripts/contributor-agreement.ts --author <GitHub login> [--maintainer <GitHub login>] [--file <contributors.json>]'

const list = path.join(import.meta.dir, '..', 'contributors.json')

const { values } = parseScriptArgs(
  () =>
    parseArgs({
      options: {
        author: { type: 'string', short: 'a' },
        maintainer: { type: 'string', short: 'm', multiple: true },
        file: { type: 'string', short: 'f', default: list },
      },
    }),
  USAGE,
)

// A function declaration, not a constant: the checker narrows what was tested only after a call to one.
function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/** A GitHub login: letters and digits, with a hyphen between two of them, 39 characters at most. */
const login = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i
const day = /^\d{4}-\d{2}-\d{2}$/

/** Who agreed to CLA.md, by GitHub login in lower case, and when. */
function agreedBy(text: string, file: string): Map<string, string> {
  const fault = `${path.basename(file)} does not hold who agreed to CLA.md`
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    fail(`${fault}: it is not JSON (${error instanceof Error ? error.message : String(error)}).`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail(`${fault}: it is not an object.`)
  }
  const { agreement, contributors } = parsed as Record<string, unknown>
  if (agreement !== 'CLA.md')
    fail(`${fault}: "agreement" names "${String(agreement)}", not CLA.md.`)
  if (typeof contributors !== 'object' || contributors === null || Array.isArray(contributors)) {
    fail(`${fault}: "contributors" is not an object.`)
  }

  const agreed = new Map<string, string>()
  for (const [name, date] of Object.entries(contributors as Record<string, unknown>)) {
    if (!login.test(name)) fail(`${fault}: "${name}" is not a GitHub login.`)
    if (typeof date !== 'string' || !day.test(date)) {
      fail(`${fault}: the date of ${name} is not written YYYY-MM-DD.`)
    }
    agreed.set(name.toLowerCase(), date)
  }
  return agreed
}

const author = values.author
if (author === undefined || !login.test(author)) {
  fail(`${USAGE}\n--author is the GitHub login of the author of the pull request.`)
}
const account = author.toLowerCase()

if ((values.maintainer ?? []).some((name) => name.toLowerCase() === account)) {
  console.log(`${author} maintains Blueprint and holds its copyright: no agreement is needed.`)
} else {
  const file = values.file ?? list
  const text = await readFile(file, 'utf8').catch((error: unknown): never =>
    fail(`${file} was not read: ${error instanceof Error ? error.message : String(error)}`),
  )
  const agreedOn = agreedBy(text, file).get(account)
  if (agreedOn === undefined) {
    fail(
      [
        `${author} has not agreed to CLA.md.`,
        '',
        'To agree, add a line to contributors.json, in a pull request:',
        '',
        `    "${account}": "${new Date().toISOString().slice(0, 10)}"`,
        '',
        'with the date of today. It can be the pull request that holds your change.',
        'The agreement is in CLA.md, and CONTRIBUTING.md says more.',
      ].join('\n'),
    )
  }
  console.log(`${author} agreed to CLA.md on ${agreedOn}.`)
}
