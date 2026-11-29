/**
 * Runs the examples of a page of the guide and checks what the guide says
 * about them (FR-G5).
 *
 * The conventions of a page, which the test holds it to:
 *
 * - A block with the info string `http` that starts with a request line
 *   (`GET /v1/whoami`) is a request. The next block is its answer: an `http`
 *   block that starts with its status (`200 OK`).
 * - A block with the info string `sh` is a command. When the next block has
 *   the info string `output`, the command is run and its standard output must
 *   be what that block shows. A command shown alone is not run: it may be one
 *   that does not end, such as `bun run dev`.
 * - `<name>` stands for a value that changes from one run to the next, such as
 *   an identifier, a token or a time. In an answer or an output it matches
 *   anything, and the first value it matches is remembered under its name. In
 *   a request it is replaced by that value. A name that is met again must
 *   match the value remembered, so that an identifier shown in two places is
 *   the same in both.
 * - `<!-- check: { "stdin": "…" } -->` right before a command is what is typed
 *   on its standard input. It is a comment, so GitHub does not show it.
 *
 * The answers come from the service itself: whoever runs the check supplies
 * the two things a page needs, a way to run a command and a way to send a
 * request. What a page says is returned as a list of faults, empty when every
 * example got the answer it shows.
 */

export interface GuideCommand {
  readonly command: string
  /** What is typed on the standard input. */
  readonly stdin?: string
}

export interface GuideRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string
}

export interface GuideAnswer {
  readonly status: number
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export interface GuideOutput {
  readonly output: string
  readonly exitCode: number
}

export interface GuideHandlers {
  /** Runs a command of the guide where the reader would run it. */
  command(command: GuideCommand): Promise<GuideOutput>
  /** Sends a request of the guide to the service. */
  request(request: GuideRequest): Promise<GuideAnswer>
}

interface Block {
  readonly info: string
  readonly code: string
  /** The line of the file on which the block starts, counted from 1. */
  readonly line: number
  /** The text between this block and the one before it. */
  readonly before: string
}

const BLOCK = /^```(\S*)[ \t]*\n([\s\S]*?)^```[ \t]*$/gm
const REQUEST_LINE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+)$/
const STATUS_LINE = /^(\d{3})(?: [^\n]*)?$/
/** A value that changes from one run to the next, as a page writes it. Global, for `matchAll`; a global pattern must not be used with `exec`. */
const PLACEHOLDER = /<([a-z][a-z0-9_.-]*)>/g
const PLACEHOLDER_ONCE = /<([a-z][a-z0-9_.-]*)>/
const DIRECTIVE = /<!--\s*check:\s*(\{.*?\})\s*-->/g

/** Reads a page, runs its examples and returns what is wrong with them. */
export async function checkGuidePage(
  page: string,
  text: string,
  handlers: GuideHandlers,
  values: Map<string, string> = new Map(),
): Promise<string[]> {
  const blocks = [...text.matchAll(BLOCK)].map((match, index, all) => ({
    info: match[1] ?? '',
    code: match[2] ?? '',
    line: text.slice(0, match.index).split('\n').length,
    before: text.slice(
      all[index - 1]?.index === undefined ? 0 : endIndex(all[index - 1] as RegExpMatchArray),
      match.index,
    ),
  }))
  const faults: string[] = []
  const say = (line: number, message: string) => faults.push(`${page}:${line}: ${message}`)

  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index] as Block
    const next = blocks[index + 1]
    if (block.info === 'http') {
      if (REQUEST_LINE.test(firstLine(block.code))) {
        if (next === undefined || next.info !== 'http' || !STATUS_LINE.test(firstLine(next.code))) {
          say(block.line, 'a request without its answer after it')
          continue
        }
        await checkRequest(block, next, handlers, values, say)
        index += 1
      } else {
        say(block.line, 'an answer without a request before it')
      }
    } else if (block.info === 'output') {
      say(block.line, 'an output without a command before it')
    } else if (block.info === 'sh') {
      if (next?.info === 'output') {
        await checkCommand(block, next, handlers, values, say)
        index += 1
      }
    }
  }
  return faults
}

/** One request with the answer the page shows. */
async function checkRequest(
  request: Block,
  answer: Block,
  handlers: GuideHandlers,
  values: Map<string, string>,
  say: (line: number, message: string) => void,
): Promise<void> {
  const shown = splitMessage(answer.code)
  const lines = splitMessage(request.code)
  const requestLine = REQUEST_LINE.exec(firstLine(request.code)) ?? []
  const method = requestLine[1] ?? 'GET'
  const path = replacePlaceholders(requestLine[2] ?? '', values)
  if (path === undefined) return say(request.line, `a value is asked for that no answer gave yet`)
  const headers: Record<string, string> = {}
  for (const line of lines.headers) {
    const colon = line.indexOf(':')
    if (colon === -1) return say(request.line, `a header without a colon: "${line}"`)
    const value = replacePlaceholders(line.slice(colon + 1).trim(), values)
    if (value === undefined)
      return say(request.line, `a value is asked for that no answer gave yet`)
    headers[line.slice(0, colon).trim().toLowerCase()] = value
  }
  const body = replacePlaceholders(lines.body, values)
  if (body === undefined) return say(request.line, 'a value is asked for that no answer gave yet')

  const got = await handlers.request({ method, path, headers, ...(body === '' ? {} : { body }) })
  const shownStatus = Number(STATUS_LINE.exec(firstLine(answer.code))?.[1])
  if (got.status !== shownStatus) {
    say(
      answer.line,
      `the service answers ${got.status}, not ${shownStatus}: ${got.body.slice(0, 200)}`,
    )
    return
  }
  for (const line of shown.headers) {
    const colon = line.indexOf(':')
    if (colon === -1) return say(answer.line, `a header without a colon: "${line}"`)
    const name = line.slice(0, colon).trim().toLowerCase()
    const expected = line.slice(colon + 1).trim()
    const actual = got.headers[name]
    if (actual === undefined) say(answer.line, `no ${name} header in the answer`)
    else if (!matchesText(expected, actual, values)) {
      say(answer.line, `the ${name} header is "${actual}", not "${expected}"`)
    }
  }
  if (shown.body === '') {
    if (got.body !== '') say(answer.line, `the answer has a body: ${got.body.slice(0, 200)}`)
    return
  }
  const expectedJson = parse(shown.body)
  const actualJson = parse(got.body)
  if (expectedJson !== undefined && actualJson !== undefined) {
    for (const fault of matchesJson(expectedJson, actualJson, values)) {
      say(answer.line, `the answer differs: ${fault}`)
    }
    return
  }
  const expectedLines = shown.body.split('\n')
  const actualLines = got.body.split('\n')
  if (expectedLines.length !== actualLines.length) {
    say(answer.line, 'the answer has another number of lines')
    return
  }
  expectedLines.forEach((expected, index) => {
    const actual = actualLines[index] ?? ''
    if (!matchesText(expected.trimEnd(), actual.trimEnd(), values)) {
      say(answer.line, `the answer differs on line ${index + 1}: "${actual}", not "${expected}"`)
    }
  })
}

/** One command with the output the page shows. */
async function checkCommand(
  command: Block,
  output: Block,
  handlers: GuideHandlers,
  values: Map<string, string>,
  say: (line: number, message: string) => void,
): Promise<void> {
  const line = command.code.trim()
  if (line.includes('\n')) return say(command.line, 'several commands with one output')
  const directives = [...command.before.matchAll(DIRECTIVE)].map((match) => match[1] ?? '{}')
  const stdin = directives
    .map((directive) => (JSON.parse(directive) as { stdin?: string }).stdin)
    .filter((typed): typed is string => typed !== undefined)
    .join('')
  const substituted = replacePlaceholders(line, values)
  if (substituted === undefined)
    return say(command.line, 'a value is asked for that no output gave yet')
  const got = await handlers.command({ command: substituted, ...(stdin === '' ? {} : { stdin }) })
  if (got.exitCode !== 0) {
    say(command.line, `the command ends with ${got.exitCode}: ${got.output.slice(0, 200)}`)
    return
  }
  const expectedLines = output.code.replace(/\n$/, '').split('\n')
  const actualLines = got.output.replace(/\n$/, '').split('\n')
  if (expectedLines.length !== actualLines.length) {
    say(
      output.line,
      `the command prints ${actualLines.length} lines, and ${expectedLines.length} are shown`,
    )
    return
  }
  expectedLines.forEach((expected, index) => {
    const actual = (actualLines[index] ?? '').trimEnd()
    if (!matchesText(expected.trimEnd(), actual, values)) {
      say(output.line, `the output differs on line ${index + 1}: "${actual}", not "${expected}"`)
    }
  })
}

/**
 * An HTTP message: its first line, its headers, and its body, which follows
 * the first blank line. A body may hold blank lines of its own, as a Markdown
 * document does.
 */
function splitMessage(code: string): { start: string; headers: string[]; body: string } {
  const [head = '', ...rest] = code.replace(/\n$/, '').split('\n\n')
  const [start = '', ...headers] = head.split('\n')
  return { start, headers, body: rest.join('\n\n') }
}

function firstLine(code: string): string {
  return code.split('\n', 1)[0] ?? ''
}

function endIndex(match: RegExpMatchArray): number {
  return (match.index ?? 0) + match[0].length
}

/** A text with each `<name>` replaced by its value; `undefined` when one has no value yet. */
function replacePlaceholders(
  text: string,
  values: ReadonlyMap<string, string>,
): string | undefined {
  let result = text
  for (const match of text.matchAll(PLACEHOLDER)) {
    const value = values.get(match[1] ?? '')
    if (value === undefined) return undefined
    result = result.replace(match[0], () => value)
  }
  return result
}

/** Whether a line of the guide is the line that was got, `<name>` matching anything. */
function matchesText(expected: string, actual: string, values: Map<string, string>): boolean {
  const pattern: string[] = []
  const names: string[] = []
  let end = 0
  for (const match of expected.matchAll(PLACEHOLDER)) {
    pattern.push(escapeRegExp(expected.slice(end, match.index)))
    pattern.push('(.+?)')
    names.push(match[1] ?? '')
    end = match.index + match[0].length
  }
  pattern.push(escapeRegExp(expected.slice(end)))
  const found = new RegExp(`^${pattern.join('')}$`).exec(actual)
  if (found === null) return false
  return names.every((name, index) => remember(name, found[index + 1] ?? '', values))
}

/** The faults of an answer against the one shown, at the paths where they differ. */
function matchesJson(
  expected: unknown,
  actual: unknown,
  values: Map<string, string>,
  where = '$',
): string[] {
  if (typeof expected === 'string') {
    const name = PLACEHOLDER_ONCE.exec(expected)?.[1]
    if (name !== null && name !== undefined && expected === `<${name}>`) {
      // A number stands for itself; a string is remembered under the name.
      if (typeof actual === 'number') return []
      return typeof actual === 'string' && remember(name, actual, values)
        ? []
        : [`${where}: "${actual}", which is not the value of <${name}>`]
    }
    return expected === actual ? [] : [`${where}: "${actual}", not "${expected}"`]
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${where}: not a list`]
    if (expected.length !== actual.length) {
      return [`${where}: ${actual.length} items, not ${expected.length}`]
    }
    return expected.flatMap((item, index) =>
      matchesJson(item, actual[index], values, `${where}[${index}]`),
    )
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      return [`${where}: not a block`]
    }
    return Object.entries(expected).flatMap(([key, value]) =>
      key in actual
        ? matchesJson(value, (actual as Record<string, unknown>)[key], values, `${where}.${key}`)
        : [`${where}.${key}: not in the answer`],
    )
  }
  return expected === actual
    ? []
    : [`${where}: ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`]
}

/** Remembers a value under its name, or checks it against the one remembered. */
function remember(name: string, value: string, values: Map<string, string>): boolean {
  const known = values.get(name)
  if (known === undefined) {
    values.set(name, value)
    return true
  }
  return known === value
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
