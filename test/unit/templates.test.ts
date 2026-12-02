import { describe, expect, test } from 'bun:test'
import { templateOf } from '../../src/domain/templates'
import { processMarkdownHeader } from '../../src/markdown/header'
import {
  type DocumentType,
  documentTypes,
  effectiveHeaderSchemas,
  serviceFields,
} from '../../src/markdown/header/schema'
import { afterHeader, decode, encode, fakeHeaderContext } from '../helpers/header'

/**
 * The templates of the six types (R1.13; prd.md, FR-H11; architecture.md,
 * section 9.7). The check that ends the task is the first: each template goes
 * through the header module as it is, and is refused nowhere.
 */

const TODAY = new Date('2026-12-01T23:30:00.500Z')

/** The template of a type, as the account alice asks for it. */
const template = (type: DocumentType): string => templateOf(type, { actor: 'alice', today: TODAY })

/** The module's verdict on a file of a type written by the given account, placed where a document of the type lives and where everything a header may name exists. */
async function written(type: DocumentType, text: string, actor = 'alice') {
  const { context } = fakeHeaderContext({
    actor,
    path: `applications/checkout/${type}/untitled.md`,
  })
  return processMarkdownHeader(encode(text), context)
}

describe('the templates', () => {
  test('each of the six validates against its own schema, through the module, as it is', async () => {
    for (const type of documentTypes) {
      const text = template(type)
      const result = await written(type, text)
      expect(result.ok, `${type}: ${JSON.stringify(result.ok ? [] : result.issues)}`).toBe(true)
      if (!result.ok) continue
      // Nothing it names is missing, and the header is the one of its type.
      expect(result.warnings, type).toEqual([])
      expect(result.header.type, type).toBe(type)
      expect(result.header.status, type).toBe('draft')
      // The caller owns the document, and the service makes it the author, since the header names none.
      expect(result.header.owners, type).toEqual(['alice'])
      expect(result.header.authors, type).toEqual(['alice'])
      // The collection is not written in the file: it is read from the path.
      expect(result.header.collection, type).toBe('applications/checkout')
      expect(text, type).not.toContain('\ncollection:')
      // The fields the service owns were left out, and the module stamped the four of every write.
      for (const field of ['id', 'created', 'updated', 'revision']) {
        expect(text, `${type}: ${field}`).not.toContain(`\n${field}:`)
        expect(decode(result.content), `${type}: ${field}`).toContain(`\n${field}: `)
      }
      expect(text, type).not.toContain('\napproved_by:')
      expect(text, type).not.toContain('\naliases:')
      // The body after the header comes back byte for byte.
      expect(decode(result.content).endsWith(afterHeader(text)), type).toBe(true)
    }
  })

  test('give each type the block it cannot be read without, and no other', async () => {
    const blocks: Record<DocumentType, unknown> = {
      prd: {
        priority: 'P2',
        applications: [],
        infrastructure: [],
        stakeholders: [],
      },
      architecture: {
        level: 'container',
        views: [],
        applications: [],
        infrastructure: [],
        initiatives: [],
        decisions: [],
        quality_attributes: [],
      },
      adr: { date: '2026-12-01', decision_makers: ['alice'], consulted: [], informed: [] },
      rfc: {
        start_date: '2026-12-01',
        discussion: 'https://example.com/discussions/replace-with-the-address-of-the-discussion',
      },
      runbook: { applications: [], infrastructure: [] },
      guide: { applies_to: [] },
    }
    for (const type of documentTypes) {
      const result = await written(type, template(type))
      expect(result.ok, type).toBe(true)
      if (!result.ok) continue
      const header = result.header as unknown as Record<string, unknown>
      // The block of its type, and no block of another.
      expect(header[type], type).toEqual(blocks[type])
      for (const other of documentTypes) {
        if (other !== type) expect(other in header, `${type}: block ${other}`).toBe(false)
      }
      // A PRD and an RFC start with nothing built for them yet; the other types name no stage.
      expect(result.header.stage, type).toBe(
        type === 'prd' || type === 'rfc' ? 'not-started' : undefined,
      )
    }
  })

  test('name the caller as the owner, and as the decision maker of an ADR', async () => {
    // The name of a service client is a slug too.
    const adr = templateOf('adr', { actor: 'my-pipeline', today: TODAY })
    expect(adr).toContain('owners: [my-pipeline]')
    expect(adr).toContain('decision_makers: [my-pipeline]')
    const result = await written('adr', adr, 'my-pipeline')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.header.owners).toEqual(['my-pipeline'])
      expect(result.header).toMatchObject({
        type: 'adr',
        adr: { decision_makers: ['my-pipeline'] },
      })
    }
    expect(template('prd')).not.toContain('decision_makers')
  })

  test('date an ADR and an RFC with the day of the read, in UTC, and no other type', () => {
    // The same moment written from three places: one day in UTC.
    for (const today of [
      new Date('2026-12-01T23:30:00Z'),
      new Date('2026-12-01T18:30:00-05:00'),
      new Date('2026-12-02T01:30:00+02:00'),
    ]) {
      expect(templateOf('adr', { actor: 'alice', today })).toContain('  date: 2026-12-01  #')
      expect(templateOf('rfc', { actor: 'alice', today })).toContain('  start_date: 2026-12-01  #')
    }
    // A second before midnight is the day before.
    const late = templateOf('adr', { actor: 'alice', today: new Date('2026-12-01T23:59:59Z') })
    const midnight = templateOf('adr', { actor: 'alice', today: new Date('2026-12-02T00:00:00Z') })
    expect(late).toContain('date: 2026-12-01')
    expect(midnight).toContain('date: 2026-12-02')
    for (const type of ['prd', 'architecture', 'runbook', 'guide'] as const) {
      expect(template(type), type).not.toContain('2026-12-01')
    }
  })

  test('are files of UTF-8 with line endings of LF, no byte order mark, a newline at the end, and the title of the header as the first line of the body', () => {
    for (const type of documentTypes) {
      const text = decode(encode(template(type)))
      expect(text, type).toBe(template(type))
      expect(text, type).not.toContain('\r')
      expect(text.startsWith('\uFEFF'), type).toBe(false)
      // With a single newline, and no blank line after the last section.
      expect(text.endsWith('\n'), type).toBe(true)
      expect(text.endsWith('\n\n'), type).toBe(false)
      expect(text, type).toMatch(
        /^---\nschema_version: 1\ntitle: "Untitled [^"]+"\ntype: (\w+)\nstatus: draft\n/,
      )
      const title = /^title: "([^"]+)"/m.exec(text)?.[1]
      expect(text, type).toContain(`\n---\n\n# ${title}\n\n## `)
      // One header: the fence closes once.
      expect(text.match(/^---$/gm), type).toHaveLength(2)
    }
  })

  test('quotes a caller slug that YAML 1.2 would read as null, a boolean or a number', async () => {
    const ambiguous = [
      'true',
      'false',
      'null',
      '0',
      '007',
      '123',
      '1.',
      '1.0',
      '1.5',
      '0x10',
      '0o7',
      '1e5',
      '1.0e-5',
    ]
    for (const actor of ambiguous) {
      for (const type of ['prd', 'adr'] as const) {
        const text = templateOf(type, { actor, today: TODAY })
        expect(text, `${type}:${actor}`).toContain(`owners: ["${actor}"]`)
        expect(text, `${type}:${actor}`).toContain(`# authors: ["${actor}"]`)
        if (type === 'adr') {
          expect(text, `${type}:${actor}`).toContain(`decision_makers: ["${actor}"]`)
        }
        const result = await written(type, text, actor)
        expect(result.ok, `${type}:${actor}`).toBe(true)
        if (!result.ok) continue
        expect(result.warnings, `${type}:${actor}`).toEqual([])
        expect(result.header.owners, `${type}:${actor}`).toEqual([actor])
        expect(result.header.authors, `${type}:${actor}`).toEqual([actor])
        if (type === 'adr') {
          expect(result.header, `${type}:${actor}`).toMatchObject({
            type: 'adr',
            adr: { decision_makers: [actor] },
          })
        }
        // Uncommenting `# authors:` must also stay valid text.
        const withAuthors = text.replace(`# authors: ["${actor}"]`, `authors: ["${actor}"]`)
        const authored = await written(type, withAuthors, actor)
        expect(authored.ok, `${type}:${actor} authors`).toBe(true)
        if (authored.ok) expect(authored.header.authors, `${type}:${actor}`).toEqual([actor])
      }
    }
    // Slugs that YAML 1.2 already keeps as text stay unquoted.
    for (const plain of ['alice', 'my-pipeline', 'v1.0', '2026-12-01', '1_000', 'yes', 'no']) {
      const text = templateOf('prd', { actor: plain, today: TODAY })
      expect(text, plain).toContain(`owners: [${plain}]`)
      const result = await written('prd', text, plain)
      expect(result.ok, plain).toBe(true)
    }
  })

  test('refuse a caller whose name is not a slug, since the file could not own the document', () => {
    for (const actor of ['Alice Smith', '', 'team/payments', 'a'.repeat(65)]) {
      expect(() => templateOf('prd', { actor, today: TODAY }), JSON.stringify(actor)).toThrow(
        'is not a slug',
      )
    }
  })

  test('name every field of the header and of the block of its type', () => {
    for (const type of documentTypes) {
      const text = template(type)
      const schema = effectiveHeaderSchemas[type] as unknown as {
        shape: Record<string, { shape?: Record<string, unknown> }>
      }
      const authored = Object.keys(schema.shape).filter(
        (field) =>
          !(serviceFields as readonly string[]).includes(field) &&
          !(documentTypes as readonly string[]).includes(field),
      )
      // Every field an author may write is written or offered as a comment, at the top or in the block: `field:`.
      for (const field of authored) {
        expect(text, `${type}: ${field}`).toMatch(new RegExp(`^\\s*(#\\s*)?${field}:`, 'm'))
      }
      // And the fields the service owns are offered nowhere, but named in the sentence about them.
      for (const field of serviceFields) {
        expect(text, `${type}: ${field}`).toContain(field)
        expect(text, `${type}: ${field}`).not.toMatch(new RegExp(`^\\s*(#\\s*)?${field}:`, 'm'))
      }
      const block = schema.shape[type]?.shape
      expect(block, type).toBeDefined()
      for (const field of Object.keys(block ?? {})) {
        expect(text, `${type}: block ${field}`).toMatch(new RegExp(`^\\s*(#\\s*)?${field}:`, 'm'))
      }
    }
  })
})

describe('the hints of a template', () => {
  /** A field offered as a comment, at any depth: `# field: …`. */
  const HINT = /^(\s*)# ([a-z_]+):/
  /** A line under a hint, offered as a comment too, and indented under it. */
  const UNDER = /^\s*# {2,}\S/

  /**
   * Every hint of a template with the lines under it, in the order of the
   * file. A sentence in prose, which starts with a capital, is no hint; the
   * lines under it are read by another test.
   */
  function hintsOf(text: string): string[][] {
    const lines = text.split('\n')
    const groups: string[][] = []
    for (let at = 0; at < lines.length; at++) {
      const line = lines[at] ?? ''
      if (!HINT.test(line)) continue
      const group = [line]
      while (UNDER.test(lines[at + 1] ?? '')) {
        at += 1
        group.push(lines[at] ?? '')
      }
      groups.push(group)
    }
    return groups
  }

  /** The file with one hint switched on: the `#` of each of its lines taken off, and nothing else changed. */
  const withHintOn = (text: string, group: readonly string[]): string =>
    text
      .split('\n')
      .map((line) => (group.includes(line) ? line.replace('# ', '') : line))
      .join('\n')

  test('are each accepted once switched on: nothing a template suggests is refused', async () => {
    let switched = 0
    for (const type of documentTypes) {
      const text = template(type)
      for (const group of hintsOf(text)) {
        const result = await written(type, withHintOn(text, group))
        expect(result.ok, `${type}: ${group[0]}`).toBe(true)
        if (result.ok) {
          // Everything a hint names exists in the context of the test, so it is warned of none.
          expect(result.warnings, `${type}: ${group[0]}`).toEqual([])
        }
        switched += 1
      }
    }
    // Thirteen hints common to every type, and a fourteenth where the stage is not written; then the fields of each block: four of a PRD, six of an architecture and two of an ADR.
    expect(switched).toBe(13 * 6 + 4 + 4 + 6 + 2)
    // What a hint says of the block is what the module reads: the decision of an architecture is a path.
    const decisions = await written(
      'architecture',
      withHintOn(template('architecture'), hintsOf(template('architecture')).at(-2) ?? []),
    )
    if (decisions.ok) {
      expect(decisions.header).toMatchObject({
        type: 'architecture',
        architecture: { decisions: ['/applications/checkout/adr/0001-use-outbox-for-events.md'] },
      })
    }
  })

  test("of a runbook's and of a guide's block name the fields of the block, as the module accepts them", async () => {
    for (const type of ['runbook', 'guide'] as const) {
      const text = template(type)
      const lines = text.split('\n')
      const at = lines.findIndex((line) => line.startsWith('# The block names'))
      expect(at, type).toBeGreaterThan(-1)
      const hints: string[] = []
      for (const line of lines.slice(at + 1)) {
        if (!line.startsWith('#   ')) break
        hints.push(`  ${line.slice(4)}`)
      }
      expect(hints.length, type).toBeGreaterThan(0)
      const withBlock = text.replace(`${type}: {}`, [`${type}:`, ...hints].join('\n'))
      const result = await written(type, withBlock)
      expect(result.ok, type).toBe(true)
      if (!result.ok) continue
      const block = (result.header as unknown as Record<string, Record<string, string[]>>)[type]
      expect(block?.[type === 'runbook' ? 'applications' : 'applies_to'], type).toEqual([
        'applications/checkout',
      ])
    }
  })
})
