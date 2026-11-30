import { describe, expect, test } from 'bun:test'
import {
  chunkId,
  headingPath,
  MAX_HEADING_PATH_LENGTH,
  textSearchConfig,
} from '../../src/domain/derived'
import { pathTargetIn } from '../../src/domain/documents'

describe('what the domain fixes for the derived rows', () => {
  test('the id of a chunk names its document, its revision and its place', () => {
    expect(chunkId('01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a', 3, 7)).toBe(
      '01a228b1-6888-7e41-9a6b-8f2d4c1e9b7a:3:7',
    )
  })

  test('English is indexed and searched with the stems of English, every other language word for word', () => {
    expect(textSearchConfig('en')).toBe('english')
    expect(textSearchConfig('en-US')).toBe('english')
    expect(textSearchConfig('EN')).toBe('english')
    expect(textSearchConfig('de')).toBe('simple')
    expect(textSearchConfig('fr-CA')).toBe('simple')
    expect(textSearchConfig('zh-Hans')).toBe('simple')
  })

  test('a heading path joins the headings from the outside in', () => {
    expect(headingPath([])).toBe('')
    expect(headingPath(['Install'])).toBe('Install')
    expect(headingPath(['Install', 'Configuration', 'Ports'])).toBe(
      'Install › Configuration › Ports',
    )
  })

  test('a heading path longer than the limit keeps its innermost headings, and says so', () => {
    const path = headingPath(['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(300)])
    expect(path.length).toBe(MAX_HEADING_PATH_LENGTH)
    expect(path.startsWith('… › ')).toBe(true)
    expect(path.endsWith('c'.repeat(300))).toBe(true)
    // 249 + 3 + 249 characters, under the limit.
    expect(headingPath(['ab'.repeat(120), 'cd'.repeat(120)])).toBe(
      `${'ab'.repeat(120)} › ${'cd'.repeat(120)}`,
    )
    // 258 + 3 + 258 characters: over it.
    expect(headingPath(['ab'.repeat(129), 'cd'.repeat(129)]).length).toBe(MAX_HEADING_PATH_LENGTH)
  })

  test('never cuts inside a character outside the plane, which half of is no character the store can keep', () => {
    const path = headingPath(['😀'.repeat(200), 'b'.repeat(300)])
    expect(path).toBe(`… › ${'😀'.repeat(102)} › ${'b'.repeat(300)}`)
    // One unit under the limit, since the cut fell inside an emoji and it is left out whole.
    expect(path.length).toBe(MAX_HEADING_PATH_LENGTH - 1)
  })

  test('the path a link names is absolute, without a leading slash, a fragment or a query', () => {
    const document = 'applications/checkout/prd/architecture.md'
    expect(pathTargetIn('/applications/checkout/prd/checkout-v2.md', document)).toBe(
      'applications/checkout/prd/checkout-v2.md',
    )
    expect(pathTargetIn('checkout-v2.md#goals', document)).toBe(
      'applications/checkout/prd/checkout-v2.md',
    )
    expect(pathTargetIn('../adr/12.md?raw=1', document)).toBe('applications/checkout/adr/12.md')
    expect(pathTargetIn('././a//b/./c.md', document)).toBe('applications/checkout/prd/a/b/c.md')
    expect(pathTargetIn('../../../../../beyond/any/root.md', document)).toBe('beyond/any/root.md')
    expect(pathTargetIn('arch%20v2.md', document)).toBe('applications/checkout/prd/arch v2.md')
    // Not well formed: left as it is written.
    expect(pathTargetIn('arch%2v2.md', document)).toBe('applications/checkout/prd/arch%2v2.md')
    expect(pathTargetIn('a%b.md', document)).toBe('applications/checkout/prd/a%b.md')
    expect(pathTargetIn('', document)).toBe('applications/checkout/prd')
  })
})
