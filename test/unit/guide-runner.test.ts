import { describe, expect, test } from 'bun:test'
import {
  checkGuidePage,
  filesShown,
  type GuideAnswer,
  type GuideCommand,
  type GuideHandlers,
  type GuideRequest,
} from '../helpers/guide'

/** A block of a page, as it is written in Markdown. */
const block = (info: string, code: string): string => `\`\`\`${info}\n${code}\n\`\`\`\n`

const TOKEN = 'abc123'
const WHOAMI = 'GET /v1/whoami\nAuthorization: Bearer <token>'
const OK = '200 OK\nContent-Type: application/json\n\n{\n  "name": "ci",\n  "id": "<id>"\n}'

/** What the shell and the service answer in these tests, and what they were asked. */
function fake(
  answer: Partial<GuideAnswer> = {},
  output = `token: ${TOKEN}\n`,
  exitCode = 0,
  errors?: string,
) {
  const commands: GuideCommand[] = []
  const requests: GuideRequest[] = []
  const handlers: GuideHandlers = {
    command: async (command) => {
      commands.push(command)
      return { output, exitCode, ...(errors === undefined ? {} : { errors }) }
    },
    request: async (request) => {
      requests.push(request)
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"name":"ci","id":"0193x"}',
        ...answer,
      }
    },
  }
  return { handlers, commands, requests }
}

const PAGE = [
  '# A page',
  '',
  block('sh', 'bun run make-token'),
  block('output', 'token: <token>'),
  block('http', WHOAMI),
  block('http', OK),
].join('\n')

describe('the examples of the guide', () => {
  test('pass when the commands and the service give the answers the page shows', async () => {
    const { handlers, commands, requests } = fake()
    const values = new Map<string, string>()
    expect(await checkGuidePage('docs/guide/page.md', PAGE, handlers, values)).toEqual([])
    // The request carried the token that the output gave, and the values are remembered.
    expect(requests).toEqual([
      { method: 'GET', path: '/v1/whoami', headers: { authorization: `Bearer ${TOKEN}` } },
    ])
    expect(commands).toEqual([{ command: 'bun run make-token' }])
    expect(Object.fromEntries(values)).toEqual({ token: TOKEN, id: '0193x' })
  })

  test('fail when an answer changed: its status, a header, a value, a missing field or its form', async () => {
    const faultsOf = (answer: Partial<GuideAnswer>) =>
      checkGuidePage('docs/guide/page.md', PAGE, fake(answer).handlers)
    expect(await faultsOf({ status: 401 })).toEqual([
      expect.stringContaining('the service answers 401, not 200'),
    ])
    expect(await faultsOf({ headers: { 'content-type': 'text/plain' } })).toEqual([
      expect.stringContaining('the content-type header is "text/plain", not "application/json"'),
    ])
    expect(await faultsOf({ headers: {} })).toEqual([
      expect.stringContaining('no content-type header in the answer'),
    ])
    expect(await faultsOf({ body: '{"name":"ci2","id":"0193x"}' })).toEqual([
      expect.stringContaining('the answer differs: $.name: "ci2", not "ci"'),
    ])
    expect(await faultsOf({ body: '{"name":"ci"}' })).toEqual([
      expect.stringContaining('the answer differs: $.id: not in the answer'),
    ])
    expect(await faultsOf({ body: 'not json at all' })).toEqual([
      expect.stringContaining('the answer has another number of lines'),
    ])
  })

  test('fail on a list where the page shows a block, and the other way round', async () => {
    const listed = fake({ body: '{"items":{"a":1}}' })
    const page = `${block('http', 'GET /v1/things')}${block('http', '200 OK\n\n{ "items": [1] }')}`
    expect(await checkGuidePage('p.md', page, listed.handlers)).toEqual([
      expect.stringContaining('the answer differs: $.items: not a list'),
    ])
    const blocked = fake({ body: '{"items":[1]}' })
    const other = `${block('http', 'GET /v1/things')}${block('http', '200 OK\n\n{ "items": {"a": 1} }')}`
    expect(await checkGuidePage('p.md', other, blocked.handlers)).toEqual([
      expect.stringContaining('the answer differs: $.items: not a block'),
    ])
  })

  test('pass when the answer holds more than the page shows', async () => {
    const { handlers } = fake({ body: '{"name":"ci","id":"0193x","more":1}' })
    expect(await checkGuidePage('docs/guide/page.md', PAGE, handlers)).toEqual([])
  })

  test('fail on an answer with a body where the page shows none', async () => {
    const page = `${block('http', 'DELETE /v1/clients/<id>')}${block('http', '204 No Content')}`
    const { handlers } = fake({ status: 204, body: 'left over' })
    const values = new Map([['id', '0193x']])
    expect(await checkGuidePage('p.md', page, handlers, values)).toEqual([
      'p.md:4: the answer has a body: left over',
    ])
  })

  test('let a value in angle brackets stand for a number, without remembering it', async () => {
    const page = [
      block('http', 'GET /healthz'),
      block('http', '200 OK\n\n{ "uptime": "<uptime>" }'),
    ].join('\n')
    const { handlers } = fake({ body: '{"uptime":941}' })
    const values = new Map<string, string>()
    expect(await checkGuidePage('docs/guide/page.md', page, handlers, values)).toEqual([])
    expect(values.has('uptime')).toBe(false)
  })

  test('need the same value everywhere a name appears', async () => {
    const page = [
      block('http', 'POST /v1/clients'),
      block('http', '201 Created\nLocation: /v1/clients/<id>\n\n{ "id": "<id>" }'),
    ].join('\n')
    const same = fake({
      status: 201,
      headers: { location: '/v1/clients/0193x' },
      body: '{"id":"0193x"}',
    })
    expect(await checkGuidePage('docs/guide/page.md', page, same.handlers)).toEqual([])
    const other = fake({
      status: 201,
      headers: { location: '/v1/clients/0193y' },
      body: '{"id":"0193x"}',
    })
    // The header comes first and gives the id its value; the body then disagrees with it.
    expect(await checkGuidePage('docs/guide/page.md', page, other.handlers)).toEqual([
      expect.stringContaining('the answer differs: $.id: "0193x", which is not the value of <id>'),
    ])
  })

  test('fail on a request without its answer, and on an answer without its request', async () => {
    const { handlers } = fake()
    expect(await checkGuidePage('p.md', block('http', WHOAMI), handlers)).toEqual([
      'p.md:1: a request without its answer after it',
    ])
    const proseBetween = `${block('http', WHOAMI)}Text.\n\n\`\`\`json\n{}\n\`\`\`\n`
    expect(await checkGuidePage('p.md', proseBetween, handlers)).toEqual([
      'p.md:1: a request without its answer after it',
    ])
    expect(await checkGuidePage('p.md', block('http', OK), handlers)).toEqual([
      'p.md:1: an answer without a request before it',
    ])
  })

  test('name a header shown without a colon, in a request and in an answer', async () => {
    const { handlers } = fake()
    const values = new Map<string, string>([['token', TOKEN]])
    const inRequest = `${block('http', 'GET /v1/whoami\nAuthorization Bearer <token>')}${block('http', OK)}`
    expect(await checkGuidePage('p.md', inRequest, handlers, values)).toEqual([
      'p.md:1: a header without a colon: "Authorization Bearer <token>"',
    ])
    const inAnswer = `${block('http', WHOAMI)}${block('http', '200 OK\nContent-Type application/json\n\n{}')}`
    expect(await checkGuidePage('p.md', inAnswer, handlers, values)).toEqual([
      'p.md:5: a header without a colon: "Content-Type application/json"',
    ])
  })

  test('fail on an output without its command, and on several commands with one output', async () => {
    const { handlers, commands } = fake()
    expect(await checkGuidePage('p.md', block('output', 'x'), handlers)).toEqual([
      'p.md:1: an output without a command before it',
    ])
    const several = `${block('sh', 'bun install\nbun run dev')}${block('output', 'x')}`
    expect(await checkGuidePage('p.md', several, handlers)).toEqual([
      'p.md:1: several commands with one output',
    ])
    expect(commands).toEqual([])
  })

  test('do not run a command that is shown alone, such as one that does not end', async () => {
    const { handlers, commands } = fake()
    const page = `# A page\n\n${block('sh', 'bun install\nbun run dev')}\nIt starts.\n`
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([])
    expect(commands).toEqual([])
  })

  test('fail on a command that ends badly, and on an output that differs', async () => {
    const failed = fake({}, 'something is wrong', 1)
    // The request after it asks for the token that the output would have given.
    expect(await checkGuidePage('p.md', PAGE, failed.handlers)).toEqual([
      'p.md:3: the command ends with 1: something is wrong',
      'p.md:11: a value is asked for that no answer gave yet',
    ])
    // A value in angle brackets matches anything; it is the rest of the line that has to be the same.
    // When an output is not matched, its values are not remembered, and the request that needs them fails too.
    const other = fake({}, 'token is: something else\n')
    expect(await checkGuidePage('p.md', PAGE, other.handlers)).toEqual([
      'p.md:7: the output differs on line 1: "token is: something else", not "token: <token>"',
      'p.md:11: a value is asked for that no answer gave yet',
    ])
    const longer = fake({}, `token: ${TOKEN}\nand more\n`)
    expect(await checkGuidePage('p.md', PAGE, longer.handlers)).toEqual([
      'p.md:7: the command prints 2 lines, and 1 are shown',
      'p.md:11: a value is asked for that no answer gave yet',
    ])
  })

  test('fail on a command that ends with 0 and writes on its standard error', async () => {
    // The worker said on its standard error that its pool did not close after every run from
    // R1.9 to R1.D3, and the check read the standard error of a command that fails alone.
    const warned = fake({}, `token: ${TOKEN}\n`, 0, 'The connection pool did not close\n')
    expect(await checkGuidePage('docs/guide/page.md', PAGE, warned.handlers)).toEqual([
      'docs/guide/page.md:7: the command writes on its standard error: The connection pool did not close',
    ])
    // A longer text is cut, and one of several lines is shown whole up to there.
    const long = fake({}, `token: ${TOKEN}\n`, 0, `${'x'.repeat(300)}\nand a second line\n`)
    expect(await checkGuidePage('p.md', PAGE, long.handlers)).toEqual([
      `p.md:7: the command writes on its standard error: ${'x'.repeat(200)}`,
    ])
    // The output is compared all the same.
    const both = fake({}, 'another\n', 0, 'a warning\n')
    expect(await checkGuidePage('p.md', PAGE, both.handlers)).toEqual([
      'p.md:7: the command writes on its standard error: a warning',
      'p.md:7: the output differs on line 1: "another", not "token: <token>"',
      'p.md:11: a value is asked for that no answer gave yet',
    ])
    // Nothing on the standard error is what a page expects.
    expect(
      await checkGuidePage(
        'docs/guide/page.md',
        PAGE,
        fake({}, `token: ${TOKEN}\n`, 0, '').handlers,
      ),
    ).toEqual([])
  })

  test('fail on a request that asks for a value no answer gave', async () => {
    const { handlers, requests } = fake()
    const page = `${block('http', WHOAMI)}${block('http', OK)}`
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([
      'p.md:1: a value is asked for that no answer gave yet',
    ])
    // In the body of a request, as in its path and in its headers.
    const inBody = `${block('http', 'POST /v1/clients\nContent-Type: application/json\n\n{\n  "name": "<nobody>"\n}')}${block('http', '201 Created\nContent-Type: application/json\n\n{}')}`
    expect(await checkGuidePage('p.md', inBody, handlers)).toEqual([
      'p.md:1: a value is asked for that no answer gave yet',
    ])
    expect(requests).toEqual([])
  })

  test('type on the standard input of a command what the page says before it', async () => {
    const { handlers, commands } = fake({}, 'alice:scrypt$65536$8$1$c2FsdA$aGFzaA\n')
    const page = [
      '<!-- check: { "stdin": "a password\\n" } -->',
      '',
      block('sh', 'bun run hash-password --name alice'),
      block('output', 'alice:scrypt$65536$8$1$<salt>$<hash>'),
    ].join('\n')
    const values = new Map<string, string>()
    expect(await checkGuidePage('p.md', page, handlers, values)).toEqual([])
    expect(commands).toEqual([
      { command: 'bun run hash-password --name alice', stdin: 'a password\n' },
    ])
    expect(Object.fromEntries(values)).toEqual({ salt: 'c2FsdA', hash: 'aGFzaA' })
  })

  test('name the line of the page where an example is', async () => {
    const { handlers } = fake({ status: 500 })
    const page = `# A page\n\nText.\n\n${block('http', WHOAMI)}\nText.\n\n${block('http', OK)}`
    const values = new Map([['token', TOKEN]])
    expect(await checkGuidePage('p.md', page, handlers, values)).toEqual([
      'p.md:12: the service answers 500, not 200: {"name":"ci","id":"0193x"}',
    ])
  })

  test('compare an answer that is not JSON line by line, with values in angle brackets', async () => {
    const page = [
      block('http', 'GET /v1/clients/<id>/content'),
      block('http', '200 OK\nContent-Type: text/markdown\n\n# A title\n\nWritten on <day>.'),
    ].join('\n')
    const same = fake({
      headers: { 'content-type': 'text/markdown' },
      body: '# A title\n\nWritten on Monday.',
    })
    const values = new Map([['id', '0193x']])
    expect(await checkGuidePage('p.md', page, same.handlers, values)).toEqual([])
    // The full stop after the angle brackets is part of the line, not of the value.
    expect(values.get('day')).toBe('Monday')
    const other = fake({
      headers: { 'content-type': 'text/markdown' },
      body: '# Another title\n\nWritten on Monday.',
    })
    expect(await checkGuidePage('p.md', page, other.handlers, new Map([['id', '0193x']]))).toEqual([
      'p.md:5: the answer differs on line 1: "# Another title", not "# A title"',
    ])
  })

  test('read an answer that is text without the newline that ends its last line, which a block cannot show', async () => {
    // The content of a document comes back as the file that is stored, and a file ends with a newline as often as not.
    const page = [
      block('http', 'GET /v1/documents/<id>/content'),
      block('http', '200 OK\n\n---\nid: <doc>\n---\n\n# A title\n\nWritten on Monday.'),
    ].join('\n')
    const shown = '---\nid: 0193y\n---\n\n# A title\n\nWritten on Monday.'
    const ended = fake({ headers: {}, body: `${shown}\n` })
    expect(await checkGuidePage('p.md', page, ended.handlers, new Map([['id', '0193x']]))).toEqual(
      [],
    )
    const unterminated = fake({ headers: {}, body: shown })
    expect(
      await checkGuidePage('p.md', page, unterminated.handlers, new Map([['id', '0193x']])),
    ).toEqual([])
    // Only the one: a last line that is empty is shown as an empty line before the fence, and is missed when it is not there.
    const blank = [
      block('http', 'GET /v1/documents/<id>/content'),
      block('http', '200 OK\n\n# A title\n'),
    ].join('\n')
    const single = fake({ headers: {}, body: '# A title\n' })
    expect(
      await checkGuidePage('p.md', blank, single.handlers, new Map([['id', '0193x']])),
    ).toEqual(['p.md:5: the answer has another number of lines'])
    const double = fake({ headers: {}, body: '# A title\n\n' })
    expect(
      await checkGuidePage('p.md', blank, double.handlers, new Map([['id', '0193x']])),
    ).toEqual([])
    // A line that differs is still found, wherever it stands.
    const changed = fake({
      headers: {},
      body: '---\nid: 0193y\n---\n\n# Another title\n\nWritten on Monday.\n',
    })
    expect(
      await checkGuidePage('p.md', page, changed.handlers, new Map([['id', '0193x']])),
    ).toEqual(['p.md:5: the answer differs on line 5: "# Another title", not "# A title"'])
  })

  test('fail on a command that asks for a value no output gave', async () => {
    const { handlers, commands } = fake()
    const page = `${block('sh', 'bun run show-client --id <id>')}${block('output', 'my-pipeline')}`
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([
      'p.md:1: a value is asked for that no output gave yet',
    ])
    expect(commands).toEqual([])
  })

  test('fail on a list of another length, and on a number that differs', async () => {
    const page = [
      block('http', 'GET /v1/clients'),
      block('http', '200 OK\n\n{ "clients": [1, 2], "status": 200 }'),
    ].join('\n')
    const shorter = fake({ body: '{"clients":[1],"status":200}' })
    expect(await checkGuidePage('p.md', page, shorter.handlers)).toEqual([
      'p.md:5: the answer differs: $.clients: 1 items, not 2',
    ])
    const number = fake({ body: '{"clients":[1,2],"status":201}' })
    expect(await checkGuidePage('p.md', page, number.handlers)).toEqual([
      'p.md:5: the answer differs: $.status: 201, not 200',
    ])
  })

  // Every line of a page, with something in front of it: a list item's indentation or a blockquote's mark.
  const eachLine = (page: string, before: string) =>
    `${page
      .trimEnd()
      .split('\n')
      .map((line) => `${before}${line}`)
      .join('\n')}\n`

  test('read a block inside a list item, a block fenced with tildes, and a page with Windows line endings', async () => {
    for (const page of [
      eachLine(PAGE, '  '),
      PAGE.replaceAll('```', '~~~'),
      PAGE.replaceAll('\n', '\r\n'),
    ]) {
      const { handlers, commands, requests } = fake()
      expect(await checkGuidePage('p.md', page, handlers)).toEqual([])
      expect(requests).toHaveLength(1)
      expect(commands).toHaveLength(1)
    }
    // Multipart blocks written with LF in Markdown are sent with CRLF framing as RFC 7578 requires.
    const multipartPage = [
      block(
        'http',
        'POST /v1/documents/1/assets\nContent-Type: multipart/form-data; boundary=b\n\n--b\nContent-Disposition: form-data; name="file"; filename="a.txt"\n\nhi\n--b--',
      ),
      block(
        'http',
        '200 OK\nContent-Type: application/json\n\n{\n  "name": "ci",\n  "id": "<id>"\n}',
      ),
    ].join('\n')
    const mp = fake()
    expect(await checkGuidePage('p.md', multipartPage, mp.handlers)).toEqual([])
    expect(mp.requests[0]?.body).toContain('\r\n--b--')
  })

  test('do not take a line for a fence of backticks when its information string holds a backtick', async () => {
    // As for the reader, such a line is a paragraph, and the block after it is the first block of the page.
    const page = [
      '```a`b',
      block('sh', 'bun run make-token'),
      block('output', 'token: <token>'),
    ].join('\n')
    const { handlers, commands, requests } = fake()
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([])
    expect(commands).toHaveLength(1)
    expect(requests).toHaveLength(0)
  })

  test('read a block to the fence that closes it, not to a shorter one inside it', async () => {
    // The body of the answer is Markdown with a fence of its own.
    const page = [
      '````http',
      'GET /v1/documents/<id>/content',
      '````',
      '````http',
      '200 OK',
      '',
      '```',
      'a fence in the body',
      '```',
      '````',
    ].join('\n')
    const { handlers, requests } = fake({ body: '```\na fence in the body\n```' })
    const values = new Map([['id', '0193x']])
    expect(await checkGuidePage('p.md', page, handlers, values)).toEqual([])
    expect(requests).toHaveLength(1)
  })

  test('read a block that is never closed to the end of the page, so that a request without its answer is named', async () => {
    const page = `${block('sh', 'bun run make-token')}${block('output', 'token: <token>')}\`\`\`http\nGET /v1/whoami\nAuthorization: Bearer <token>\n`
    const { handlers, requests } = fake()
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([
      'p.md:7: a request without its answer after it',
    ])
    expect(requests).toHaveLength(0)
  })

  test('name a block inside a blockquote instead of passing over it', async () => {
    const { handlers, commands, requests } = fake()
    expect(await checkGuidePage('p.md', eachLine(PAGE, '> '), handlers)).toEqual(
      [3, 7, 11, 16].map(
        (line) =>
          `p.md:${line}: a code block inside a blockquote is not read; take it out of the quotation`,
      ),
    )
    expect(requests).toHaveLength(0)
    expect(commands).toHaveLength(0)
  })

  test('name a block indented as code is, where no reader takes it for a block', async () => {
    const { handlers } = fake()
    expect(await checkGuidePage('p.md', eachLine(PAGE, '    '), handlers)).toEqual(
      [3, 7, 11, 16].map(
        (line) =>
          `p.md:${line}: a block indented as code is not read; start its fence at most three spaces in`,
      ),
    )
  })

  test('name a block marked with a word near the conventions, such as bash', async () => {
    const { handlers, commands } = fake()
    const page = `${block('bash', 'bun run make-token')}${block('output', 'token: <token>')}`
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([
      'p.md:1: a block marked `bash` is not read; the guide marks its blocks `http`, `sh` and `output`',
      'p.md:4: an output without a command before it',
    ])
    expect(commands).toHaveLength(0)
    expect(await checkGuidePage('p.md', block('HTTP', 'GET /v1/whoami'), handlers)).toEqual([
      'p.md:1: a block marked `HTTP` is not read; the guide marks its blocks `http`, `sh` and `output`',
    ])
  })

  test('name a check directive that is not JSON, at the command it stands before, and run nothing', async () => {
    const { handlers, commands } = fake()
    const page = `<!-- check: { stdin: "a password" } -->\n\n${block('sh', 'bun run hash-password')}${block('output', 'a hash')}`
    const faults = await checkGuidePage('p.md', page, handlers)
    expect(faults).toHaveLength(1)
    expect(faults[0]).toEqual(
      expect.stringMatching(/^p\.md:3: the check directive before the command is not JSON: /),
    )
    expect(commands).toHaveLength(0)
    // One that is JSON but says nothing about the standard input is fine, and so is a number.
    const quiet = `<!-- check: { "note": "nothing typed" } -->\n<!-- check: 7 -->\n\n${block('sh', 'bun run make-token')}${block('output', 'token: <token>')}`
    expect(await checkGuidePage('p.md', quiet, handlers)).toEqual([])
    expect(commands).toEqual([{ command: 'bun run make-token' }])
  })

  test('run a command where the page says, in a project of its own inside the repository', async () => {
    const { handlers, commands } = fake()
    const directive = '<!-- check: { "cwd": "examples/publish" } -->'
    const page = [
      directive,
      '',
      block('sh', 'bunx openapi-typescript openapi.json -o src/api.d.ts'),
      block('output', 'token: <token>'),
    ].join('\n')
    expect(await checkGuidePage('p.md', page, handlers)).toEqual([])
    expect(commands).toEqual([
      { command: 'bunx openapi-typescript openapi.json -o src/api.d.ts', cwd: 'examples/publish' },
    ])
  })

  test('let a page say that a command fails, and hold it to the code it ends with', async () => {
    const failed = fake({}, 'no such document', 1)
    const page = `<!-- check: { "exitCode": 1 } -->\n\n${block('sh', 'bun show nope.md')}${block('output', 'no such document')}`
    expect(await checkGuidePage('p.md', page, failed.handlers)).toEqual([])
    // A command that ends with another code than the page says is a fault, both ways round.
    const passed = fake({}, 'no such document', 0)
    expect(await checkGuidePage('p.md', page, passed.handlers)).toEqual([
      'p.md:3: the command ends with 0, not 1: no such document',
    ])
  })

  test('let a value an answer gave stand inside a longer string of a JSON answer', async () => {
    // The detail of a 412 names the ETag of the document, whose identifier an earlier answer gave.
    const page = [
      block('http', 'GET /v1/documents/<doc>'),
      block('http', '200 OK\n\n{ "id": "<doc>", "revision": 1 }'),
      block('http', 'PUT /v1/documents/<doc>/content\nIf-Match: "<doc>-r9"'),
      block(
        'http',
        '412 Precondition Failed\n\n{ "detail": "The document is at revision 2, whose ETag is \\"<doc>-r2\\". Read it again" }',
      ),
    ].join('\n')
    // The document was created before the page: its identifier is known to the requests, and the answer says it again.
    const values = new Map([['doc', '0193x']])
    const same = fake({ body: '{"id":"0193x","revision":1}' })
    const late = fake({
      status: 412,
      body: JSON.stringify({
        detail: 'The document is at revision 2, whose ETag is "0193x-r2". Read it again',
      }),
    })
    let step = 0
    const handlers: GuideHandlers = {
      command: async () => ({ output: '', exitCode: 0 }),
      request: async (request) =>
        step++ === 0 ? same.handlers.request(request) : late.handlers.request(request),
    }
    expect(await checkGuidePage('p.md', page, handlers, new Map(values))).toEqual([])
    // Another revision in the detail is a fault that shows the text of the page.
    const other = fake({
      status: 412,
      body: JSON.stringify({
        detail: 'The document is at revision 3, whose ETag is "0193x-r3". Read it again',
      }),
    })
    step = 0
    const next: GuideHandlers = {
      command: async () => ({ output: '', exitCode: 0 }),
      request: async (request) =>
        step++ === 0 ? same.handlers.request(request) : other.handlers.request(request),
    }
    expect(await checkGuidePage('p.md', page, next, new Map(values))).toEqual([
      expect.stringContaining('the answer differs: $.detail: "The document is at revision 3'),
    ])
    // Another identifier in the detail than the one the page remembers.
    const stranger = fake({
      status: 412,
      body: JSON.stringify({
        detail: 'The document is at revision 2, whose ETag is "0193y-r2". Read it again',
      }),
    })
    step = 0
    const third: GuideHandlers = {
      command: async () => ({ output: '', exitCode: 0 }),
      request: async (request) =>
        step++ === 0 ? same.handlers.request(request) : stranger.handlers.request(request),
    }
    expect(await checkGuidePage('p.md', page, third, new Map(values))).toEqual([
      expect.stringContaining(
        'the answer differs: $.detail: "The document is at revision 2, whose ETag is "0193y-r2"',
      ),
    ])
  })

  test('keep a name that no answer gave as text inside a JSON string, as <mark> is in a snippet', async () => {
    const page = [
      block('http', 'GET /v1/search?q=pipeline'),
      block('http', '200 OK\n\n{ "text": "Run the <mark>pipeline</mark>, then read the report." }'),
    ].join('\n')
    const mark = fake({ body: '{"text":"Run the <mark>pipeline</mark>, then read the report."}' })
    expect(await checkGuidePage('p.md', page, mark.handlers)).toEqual([])
    // It is not a wildcard: another tag or another word is a fault.
    const bold = fake({ body: '{"text":"Run the <b>pipeline</b>, then read the report."}' })
    expect(await checkGuidePage('p.md', page, bold.handlers)).toEqual([
      'p.md:5: the answer differs: $.text: "Run the <b>pipeline</b>, then read the report.", not "Run the <mark>pipeline</mark>, then read the report."',
    ])
  })

  test('name the files a page shows whole, with the line they start on', () => {
    const page = [
      '# A page',
      '',
      '```ts path=src/client.ts',
      "export const client = 'x'",
      '```',
      '',
      '```ts',
      'not a file: no path is named',
      '```',
      '',
      'A request is not a file:',
      '',
      block('http', WHOAMI),
      block('http', OK),
      '',
      '```markdown path=notes/one.md',
      '---',
      'title: One',
      '---',
      '```',
    ].join('\n')
    const notes = page.split('\n').findIndex((line) => line.startsWith('```markdown')) + 1
    expect(filesShown(page)).toEqual([
      { path: 'src/client.ts', code: "export const client = 'x'\n", line: 3 },
      { path: 'notes/one.md', code: '---\ntitle: One\n---\n', line: notes },
    ])
    // A block that is never closed runs to the end of the page, as for the reader: here its last line is the empty one the page ends with.
    expect(filesShown('```ts path=a.ts\nx\n')).toEqual([{ path: 'a.ts', code: 'x\n\n', line: 1 }])
    // A block inside a blockquote is not a file the page shows: the check of a page names it, and this reads past it.
    expect(filesShown('> ```ts path=quoted.ts\nx\n```')).toEqual([])
  })
})
