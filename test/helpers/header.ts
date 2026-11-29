import { readFileSync } from 'node:fs'
import type { HeaderContext, ReferenceIndex } from '../../src/markdown/header'

/** The moment of a write in tests. It has a fraction of a second, which the header does not keep. */
export const NOW = new Date('2026-11-29T14:30:00.500Z')
/** `NOW` as the header writes it. */
export const NOW_STAMPED = '2026-11-29T14:30:00Z'
export const NEW_ID = '0193f3a0-6c1e-7c52-9b2e-3f6a9d0b2222'

/** The collections the examples of prd.md, section 7.7 name. */
export const EXAMPLE_COLLECTIONS = [
  'applications/checkout',
  'applications/ledger',
  'initiatives/psd2',
  'infrastructure/kafka',
  'infrastructure/aws-eu-west-1',
]

export const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
/** The bytes as text, with a byte order mark kept: a decoder drops it by default. */
export const decode = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)

export interface HeaderContextFake {
  readonly context: HeaderContext
  /** What the validation asked about, in order. */
  readonly asked: { collections: string[]; documents: string[] }
  /** Add a value here to make the index say it does not exist. */
  readonly missing: { collections: Set<string>; documents: Set<string> }
  /** Add a collection address here to make the index say it is archived. */
  readonly archived: Set<string>
}

/**
 * The context of a write by david, in which every collection and document
 * exists, and is active, unless a test moves it to `missing` or to `archived`.
 * The index records what it is asked.
 */
export function fakeHeaderContext(extra: Partial<HeaderContext> = {}): HeaderContextFake {
  const asked = { collections: [] as string[], documents: [] as string[] }
  const missing = { collections: new Set<string>(), documents: new Set<string>() }
  const archived = new Set<string>()
  const references: ReferenceIndex = {
    collection: (address) => {
      asked.collections.push(address)
      if (missing.collections.has(address)) return 'missing'
      return archived.has(address) ? 'archived' : 'active'
    },
    document: (reference) => {
      asked.documents.push(reference)
      return !missing.documents.has(reference)
    },
  }
  const context: HeaderContext = {
    actor: 'david',
    path: 'applications/checkout/prd/checkout-v2.md',
    now: NOW,
    newId: () => NEW_ID,
    references,
    ...extra,
  }
  return { context, asked, missing, archived }
}

export interface PrdExample {
  readonly name: string
  readonly text: string
}

/**
 * The three example headers of prd.md, section 7.7, read from the document
 * itself, so that the examples stay what the product owner reads.
 */
export function prdExamples(): PrdExample[] {
  const prd = readFileSync(new URL('../../docs/prd.md', import.meta.url), 'utf8')
  const from = prd.indexOf('### 7.7 Examples')
  const to = prd.indexOf('## 8. Functional requirements')
  const section = prd.slice(from, to)
  return [...section.matchAll(/^([^\n]+):\s*\n\n```markdown\n([\s\S]*?)\n```/gm)].map((match) => ({
    name: match[1] ?? '',
    text: `${match[2] ?? ''}\n`,
  }))
}

/** A document with the shortest header that passes, in the `runbook` type, whose block may be empty. */
export const MINIMAL_DOCUMENT = [
  '---',
  'title: "Reconcile payments"',
  'type: runbook',
  'runbook: {}',
  'collection: applications/checkout',
  'owners: [payments-platform]',
  '---',
  '',
  '# Reconcile payments',
  '',
  'Run the reconciliation job and read its report.',
].join('\n')

/** The part of a file after the text of its header: the line ending of its last header line, the closing fence, and the body. */
export function afterHeader(text: string): string {
  const closing = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (closing === null || closing.index === undefined)
    throw new Error('The file has no closing fence')
  return text.slice(closing.index)
}

/** The text of the header of a file, from after its opening fence to before its closing fence, as the file holds it. */
export function writtenHeaderOf(text: string): string {
  const start = text.startsWith('\uFEFF') ? 1 : 0
  const block = /^---[ \t]*\r?\n([\s\S]*?\r?\n)---/.exec(text.slice(start))
  if (block === null) throw new Error('The file has no header')
  return block[1] ?? ''
}
