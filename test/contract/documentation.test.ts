import { describe, expect, test } from 'bun:test'
import { brokenLinksIn, type MarkedFile } from '../helpers/links'

/** The Markdown files of the repository that a reader meets, read from the working tree: the README and the documents. */
async function pages(): Promise<MarkedFile[]> {
  const names = ['README.md', ...[...new Bun.Glob('docs/**/*.md').scanSync('.')].sort()]
  return Promise.all(names.map(async (name) => ({ name, text: await Bun.file(name).text() })))
}

/** The files as the check reads them. */
function reader(files: readonly MarkedFile[]): (path: string) => string | undefined {
  const byName = new Map(files.map((file) => [file.name, file.text]))
  return (path) => byName.get(path)
}

describe('the links of the documentation', () => {
  test('all resolve, to a file and to its heading', async () => {
    const files = await pages()
    expect(files.map((file) => file.name)).toContain('docs/guide/quick-start.md')
    expect(files.map((file) => file.name)).toContain('docs/manual/index.md')
    // Images are files too, and not Markdown.
    expect(
      brokenLinksIn(
        files,
        (path) => reader(files)(path) ?? (Bun.file(path).size > 0 ? '' : undefined),
      ),
    ).toEqual([])
  })
})

describe('the check of the links', () => {
  const read =
    (files: Record<string, string>) =>
    (path: string): string | undefined =>
      files[path]

  test('fails on a link to a file that does not exist, and says where it is', () => {
    const faults = brokenLinksIn(
      [{ name: 'README.md', text: 'See [the guide](docs/guide/nope.md).\n' }],
      read({ 'README.md': '' }),
    )
    expect(faults).toEqual(['README.md:1: docs/guide/nope.md: there is no such file'])
  })

  test('fails on a link to a heading that does not exist', () => {
    const files = {
      'README.md': 'See [the header](docs/prd.md#9-nothing).\n',
      'docs/prd.md': '# A\n\n## 7. The document header\n',
    }
    expect(
      brokenLinksIn([{ name: 'README.md', text: files['README.md'] ?? '' }], read(files)),
    ).toEqual(['README.md:1: docs/prd.md#9-nothing: there is no such heading in docs/prd.md'])
  })

  test('takes a link to a file, to a heading, and from a folder below', () => {
    const files: Record<string, string> = {
      'README.md':
        '[guide](docs/guide/index.md) [header](docs/prd.md#7-the-document-header) [site](https://example.org/x) [mail](mailto:a@b.c)',
      'docs/prd.md': '# Title\n\n## 7. The document header\n\nText with `code` in it.\n',
      'docs/guide/index.md': '[up](../prd.md) [self](#how) [image](img/a.png)\n\n## How\n',
      'docs/guide/img/a.png': 'not text',
    }
    const marked = ['README.md', 'docs/prd.md', 'docs/guide/index.md'].map((name) => ({
      name,
      text: files[name] ?? '',
    }))
    expect(brokenLinksIn(marked, read(files))).toEqual([])
  })

  test('numbers a heading that repeats, as GitHub does', () => {
    const files = {
      'a.md': '[second](b.md#notes-1)',
      'b.md': '# Notes\n\ntext\n\n## Notes\n\ntext\n\n## Notes\n',
    }
    expect(brokenLinksIn([{ name: 'a.md', text: files['a.md'] ?? '' }], read(files))).toEqual([])
    // The first heading keeps its name, the second is notes-1 and the third notes-2.
    expect(brokenLinksIn([{ name: 'a.md', text: '[fourth](b.md#notes-3)' }], read(files))).toEqual([
      'a.md:1: b.md#notes-3: there is no such heading in b.md',
    ])
  })

  test('does not look inside code, where a link is an example', () => {
    const page = 'Text.\n\n```markdown\n[not a link](nowhere.md)\n```\n'
    expect(brokenLinksIn([{ name: 'a.md', text: page }], read({ 'a.md': page }))).toEqual([])
  })

  test('finds a link wherever GitHub makes one: with any kind of title, by reference, with brackets in its text, in a table, in a heading', () => {
    const page = [
      "[one](nowhere.md 'title')",
      '[two](nowhere.md "title")',
      '[three](nowhere.md (title))',
      '[four][where]',
      '[five][]',
      '[six]',
      '![seven][where]',
      '[a [b] c](nowhere.md)',
      '[eight](<a file.md>)',
      '',
      '| col | col |',
      '|---|---|',
      '| [nine](nowhere.md) | x |',
      '',
      '## A heading with a [link](nowhere.md)',
      '',
      '[where]: nowhere.md',
      '[five]: elsewhere.md',
      '[six]: also.md',
    ].join('\n')
    const missing = 'there is no such file'
    expect(brokenLinksIn([{ name: 'a.md', text: page }], read({ 'a.md': page }))).toEqual([
      `a.md:1: nowhere.md: ${missing}`,
      `a.md:2: nowhere.md: ${missing}`,
      `a.md:3: nowhere.md: ${missing}`,
      `a.md:4: nowhere.md: ${missing} (defined on line 17)`,
      `a.md:5: elsewhere.md: ${missing} (defined on line 18)`,
      `a.md:6: also.md: ${missing} (defined on line 19)`,
      `a.md:7: nowhere.md: ${missing} (defined on line 17)`,
      `a.md:8: nowhere.md: ${missing}`,
      `a.md:9: a file.md: ${missing}`,
      `a.md:13: nowhere.md: ${missing}`,
      `a.md:15: nowhere.md: ${missing}`,
    ])
  })

  test('does not read as a link what GitHub shows as text, nor one written in raw HTML', () => {
    const page = [
      'Inline `[a](nowhere1.md)`,',
      '',
      '    [b](nowhere2.md)',
      '',
      '```markdown',
      '[c](nowhere3.md)',
      '```',
      '',
      '[d][missing]',
      '',
      '<a href="nowhere4.md">e</a>',
    ].join('\n')
    // The last is a limit of the check, which architecture.md, section 12.6, names.
    expect(brokenLinksIn([{ name: 'a.md', text: page }], read({ 'a.md': page }))).toEqual([])
  })

  test('finds a heading however it is written: underlined, indented, with code, a link or an image in it', () => {
    const files = {
      'b.md':
        'Title\n=====\n\n  ## Deep  thought\n\n## Use `code` and [a link](x.md) & <img src="y.png" alt="pic">!\n\n### R&D\n',
      // The anchor keeps each space as a hyphen and trims nothing, as GitHub does: two spaces make two, and the two around a dropped `&` make the two the anchor ends with.
      'a.md':
        '[t](b.md#title) [d](b.md#deep--thought) [c](b.md#use-code-and-a-link--) [r](b.md#rd)',
    }
    expect(brokenLinksIn([{ name: 'a.md', text: files['a.md'] ?? '' }], read(files))).toEqual([])
    const wrong = '[c](b.md#use-code-and-a-link)'
    expect(brokenLinksIn([{ name: 'a.md', text: wrong }], read(files))).toEqual([
      'a.md:1: b.md#use-code-and-a-link: there is no such heading in b.md',
    ])
  })

  test('follows a percent-encoded path, ignores a query string, and reads a page with Windows line endings', () => {
    const files = { 'my file.md': '# A\n', 'c.md': '# B\n' }
    const fine = '[a](my%20file.md#a) [b](c.md?raw=1)'
    expect(brokenLinksIn([{ name: 'a.md', text: fine }], read(files))).toEqual([])
    // An escape that is not well formed is looked for as it is written, and is no error of the check.
    const malformed = '[x](#%E0%A4%A)'
    expect(brokenLinksIn([{ name: 'a.md', text: malformed }], read(files))).toEqual([
      'a.md:1: #%E0%A4%A: there is no such heading in a.md',
    ])
    const page = 'First.\r\n\r\n[t](my%20file.md#a) [x](nowhere.md)\r\n'
    expect(brokenLinksIn([{ name: 'a.md', text: page }], read(files))).toEqual([
      'a.md:3: nowhere.md: there is no such file',
    ])
  })

  test('finds a link inside a blockquote and a list', () => {
    const page = '> [quoted](nowhere.md)\n\n- an [item](nowhere.md)\n  - a [nested](nowhere.md)\n'
    const missing = 'there is no such file'
    expect(brokenLinksIn([{ name: 'a.md', text: page }], read({ 'a.md': page }))).toEqual([
      `a.md:1: nowhere.md: ${missing}`,
      `a.md:3: nowhere.md: ${missing}`,
      `a.md:4: nowhere.md: ${missing}`,
    ])
  })
})
