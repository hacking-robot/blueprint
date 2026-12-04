/**
 * Runs the examples of a page of the guide and checks what the guide says
 * about them (FR-G5).
 *
 * The conventions of a page, which the test holds it to:
 *
 * - A block is fenced with three or more backticks or tildes, at the start of
 *   a line or at most three spaces in, as in a list item. A block that this
 *   check cannot read is named and never passed over: one inside a
 *   blockquote, one indented as code, or one marked with a word near the
 *   conventions, such as `bash`.
 * - A block with the info string `http` that starts with a request line
 *   (`GET /v1/whoami`) is a request. The next block is its answer: an `http`
 *   block that starts with its status (`200 OK`). The status must be the one
 *   shown, and each header shown must be in the answer. The body is compared
 *   as JSON when it is JSON, and line by line otherwise, without the newline
 *   that ends the last line of a text, which a block cannot show.
 * - A block with the info string `sh` is a command. When the next block has
 *   the info string `output`, the command is run and its standard output must
 *   be what that block shows, and its standard error must be silent: a command
 *   that ends with 0 and writes a warning there fails the check (the second
 *   review of R1.D3). A command shown alone is not run: it may be one
 *   that does not end, such as `bun run dev`.
 * - `<name>` stands for a value that changes from one run to the next, such as
 *   an identifier, a token or a time. In an answer or an output it matches
 *   anything, and the first value it matches is remembered under its name. In
 *   a request it is replaced by that value. A name that is met again must
 *   match the value remembered, so that an identifier shown in two places is
 *   the same in both. In a JSON answer it must be the whole value of its
 *   field, and a number it stands for is not remembered. Inside a longer
 *   string of a JSON answer, `<name>` is replaced by the value remembered
 *   under its name, as the identifier of a document inside the `detail` of a
 *   412; a name that no answer gave is text, as `<mark>` is in a snippet.
 * - `<!-- check: { "stdin": "…" } -->` right before a command is what is typed
 *   on its standard input. It is a comment, so GitHub does not show it. The
 *   same comment may say where the reader runs the command, as
 *   `{ "cwd": "examples/publish" }` for a project of its own in the
 *   repository, and how a command that fails must end, as `{ "exitCode": 1 }`.
 *   Without it a command must end with 0.
 * - A block whose information string names a file, as ```` ```ts path=src/x.ts ````,
 *   shows that file whole. The check does not run it; a test holds it equal to
 *   the file of the repository (`filesShown`).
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
  /** Where to run it, under the root of the repository: a project of its own there. */
  readonly cwd?: string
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
  /**
   * What a command that ended with 0 wrote on its standard error, which a
   * reader sees as well as what it prints. Given only when that is something:
   * the line with which `bun run` names the script it runs is left out of it.
   */
  readonly errors?: string
}

export interface GuideHandlers {
  /** Runs a command of the guide where the reader would run it. */
  command(command: GuideCommand): Promise<GuideOutput>
  /** Sends a request of the guide to the service. */
  request(request: GuideRequest): Promise<GuideAnswer>
}

interface Block {
  /** The first word of the information string, which is the language of the block. */
  readonly info: string
  /** The information string as written after the fence. */
  readonly rest: string
  readonly code: string
  /** The line of the file on which the block starts, counted from 1. */
  readonly line: number
  /** The text between this block and the one before it. */
  readonly before: string
}

/** A file a page shows whole: a block whose information string names a language and the path of the file. */
const SHOWN_FILE = /^\S+\s+path=(\S+)$/

export interface ShownFile {
  readonly path: string
  readonly code: string
  /** The line of the page on which the block starts, counted from 1. */
  readonly line: number
}

/**
 * The files a page shows whole, as ```` ```ts path=examples/publish/src/client.ts ````
 * does. A test holds each equal to the file it names, so that the page and
 * the file cannot differ.
 */
export function filesShown(text: string): ShownFile[] {
  const shown: ShownFile[] = []
  for (const block of blocksOf(text, () => {})) {
    const path = SHOWN_FILE.exec(block.rest)?.[1]
    if (path !== undefined) shown.push({ path, code: block.code, line: block.line })
  }
  return shown
}

/** A line that opens a code block: at most three spaces in, then three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** A code block inside a blockquote, which this check does not read. */
const QUOTED_FENCE = /^ {0,3}(>[ \t]*)+(`{3,}|~{3,})/
/** A block of the conventions indented as code is, where it is not read. */
const INDENTED_EXAMPLE = /^ {4,}(`{3,}|~{3,})[ \t]*(http|sh|output)[ \t]*$/
/** The marks this check reads, and words near them that a block may carry by mistake. */
const MARKS = ['sh', 'http', 'output']
const NEAR_MISS = ['bash', 'shell', 'zsh', 'console', 'curl', 'httpie']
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
  const faults: string[] = []
  const say = (line: number, message: string) => faults.push(`${page}:${line}: ${message}`)
  const blocks = blocksOf(text, say)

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
  const rawBody = replacePlaceholders(lines.body, values)
  if (rawBody === undefined)
    return say(request.line, 'a value is asked for that no answer gave yet')
  // Markdown code blocks use LF line endings, whereas RFC 7578 multipart/form-data requires CRLF framing.
  const isMultipart = /^multipart\/form-data\b/i.test(headers['content-type'] ?? '')
  const body = isMultipart ? rawBody.replace(/\r?\n/g, '\r\n') : rawBody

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
  // A block cannot show the newline that ends the last line of a text, so the answer is read without it: a file ends with one as often as not.
  const expectedLines = shown.body.split('\n')
  const actualLines = got.body.replace(/\n$/, '').split('\n')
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
  let stdin = ''
  let cwd: string | undefined
  let exitCode = 0
  for (const directive of command.before.matchAll(DIRECTIVE)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(directive[1] ?? '{}')
    } catch (error) {
      return say(
        command.line,
        `the check directive before the command is not JSON: ${(error as Error).message}`,
      )
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    if ('stdin' in parsed && typeof parsed.stdin === 'string') stdin += parsed.stdin
    if ('cwd' in parsed && typeof parsed.cwd === 'string') cwd = parsed.cwd
    if ('exitCode' in parsed && typeof parsed.exitCode === 'number') exitCode = parsed.exitCode
  }
  const substituted = replacePlaceholders(line, values)
  if (substituted === undefined)
    return say(command.line, 'a value is asked for that no output gave yet')
  const got = await handlers.command({
    command: substituted,
    ...(stdin === '' ? {} : { stdin }),
    ...(cwd === undefined ? {} : { cwd }),
  })
  if (got.exitCode !== exitCode) {
    const wanted = exitCode === 0 ? '' : `, not ${exitCode}`
    say(command.line, `the command ends with ${got.exitCode}${wanted}: ${got.output.slice(0, 200)}`)
    return
  }
  // What a command that ended well writes on its standard error is not shown on the page, and is not nothing.
  const said = got.errors?.trim()
  if (said) {
    say(output.line, `the command writes on its standard error: ${said.slice(0, 200)}`)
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

/**
 * The code blocks of a page, in the order in which it holds them. A block
 * that this check cannot read is named: passing over it in silence is how an
 * example stops being checked. A block that is never closed runs to the end
 * of the page, as it does for the reader.
 */
function blocksOf(text: string, say: (line: number, message: string) => void): Block[] {
  // A page written on Windows ends its lines with a carriage return.
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let before: string[] = []
  // Whether the last fence met inside a blockquote opened a block, so that only openings are named.
  let quotedOpen = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    const fence = FENCE.exec(line)
    if (fence === null) {
      if (QUOTED_FENCE.test(line)) {
        if (!quotedOpen) {
          say(
            index + 1,
            'a code block inside a blockquote is not read; take it out of the quotation',
          )
        }
        quotedOpen = !quotedOpen
      } else if (INDENTED_EXAMPLE.test(line)) {
        say(
          index + 1,
          'a block indented as code is not read; start its fence at most three spaces in',
        )
      }
      before.push(line)
      continue
    }
    const marker = fence[1] ?? ''
    const rest = fence[2] ?? ''
    // A fence of backticks whose information string holds a backtick is not a fence.
    if (marker.startsWith('`') && rest.includes('`')) {
      before.push(line)
      continue
    }
    // A block ends at a fence of the same kind that is at least as long.
    const closing = new RegExp(`^ {0,3}${marker[0] === '~' ? '~' : '`'}{${marker.length},}[ \\t]*$`)
    const content: string[] = []
    let end = index + 1
    for (; end < lines.length && !closing.test(lines[end] ?? ''); end++)
      content.push(lines[end] ?? '')
    const info = rest.trim().split(/\s+/)[0] ?? ''
    if (!MARKS.includes(info) && [...MARKS, ...NEAR_MISS].includes(info.toLowerCase())) {
      say(
        index + 1,
        `a block marked \`${info}\` is not read; the guide marks its blocks \`http\`, \`sh\` and \`output\``,
      )
    }
    // What is indented as the opening fence is, the reader does not see.
    const indent = line.length - line.trimStart().length
    blocks.push({
      info,
      rest: rest.trim(),
      code: `${content.map((each) => each.slice(indent)).join('\n')}\n`,
      line: index + 1,
      before: before.join('\n'),
    })
    before = []
    index = end
  }
  return blocks
}

function firstLine(code: string): string {
  return code.split('\n', 1)[0] ?? ''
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

/**
 * The text with each `<name>` that a value was remembered under replaced by
 * that value. A name that no answer gave stays as written: `<mark>` is the
 * text of a snippet of a search, and not a value.
 */
function fillPlaceholders(text: string, values: ReadonlyMap<string, string>): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => values.get(name) ?? whole)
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
    // A value remembered before may stand inside a longer string, as the ETag of a document inside the detail of a 412.
    return fillPlaceholders(expected, values) === actual
      ? []
      : [`${where}: "${actual}", not "${expected}"`]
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
