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
})
