import { type DocumentType, slug } from '../markdown/header/schema'

/**
 * The templates of the six document types (prd.md, FR-H11; architecture.md,
 * section 9.7): a skeleton file for each type, which the header module accepts
 * as it is, so that a document can be started from one. Like the schemas of a
 * header, this depends on nothing but Zod, because the portal may show the
 * same text.
 *
 * What a skeleton leaves out is on purpose. The collection is read from the
 * path of the document, so the file is valid wherever it is placed. The
 * authors are the account that writes, which the service adds when a header
 * names none. The fields the service stamps are never sent. The optional
 * fields stand in the header as comments: each is a valid line once its `#`
 * is taken off, and a field with lines under it once its whole group is.
 */

export interface TemplateContext {
  /**
   * The name of the account or of the client that asks. It is the owner of
   * the document and, for an ADR, its decision maker. A name is always a slug:
   * the configuration has for the name of an account the rule a header has
   * for an owner, and the name of a client keeps within it.
   */
  readonly actor: string
  /** The day an ADR and an RFC are dated, as the day of creation of a document is written: `YYYY-MM-DD`, in UTC. */
  readonly today: Date
}

/** The day as a header writes a date: `YYYY-MM-DD`, in UTC. */
const dayOf = (date: Date): string => date.toISOString().slice(0, 10)

/**
 * Valid slugs that YAML 1.2's core schema reads as null, a boolean or a number
 * instead of text (for example `true`, `false`, `null`, `007`, `1.5`, `0x10`,
 * `1e5`). Every character a slug may hold is in `[a-z0-9._-]`, so double quotes
 * around one always read back as the exact slug.
 */
const YAML_NON_STRING_SLUG =
  /^(?:null|true|false|0o[0-7]+|0x[0-9a-f]+|[0-9]+(?:\.[0-9]*)?(?:e-?[0-9]+)?)$/

/** A slug written into YAML so the header reader always keeps it as text. */
const yamlSlug = (actor: string): string =>
  YAML_NON_STRING_SLUG.test(actor) ? `"${actor}"` : actor

/**
 * The file: its header between the two fences, a blank line, and its body.
 * Each section of the body ends with a blank line, which separates it from the
 * next; after the last one that line is dropped, so that the file ends with
 * a single newline and no blank line.
 */
const fileOf = (header: readonly string[], body: readonly string[]): string =>
  `${['---', ...header, '---'].join('\n')}\n\n${body.join('\n').replace(/\n$/, '')}\n`

/** The lines of a section of the body: its heading, a blank line, then what stands under it, each followed by a blank line. */
const section = (heading: string, ...under: readonly string[]): string[] => [
  heading,
  '',
  ...under.flatMap((line) => [line, '']),
]

/**
 * The optional fields a document of any type may have, each a comment that is
 * a valid line once its `#` is taken off. The addresses they name are
 * examples: a collection must exist for a header to name it.
 */
const COMMON_HINTS: readonly string[] = [
  '# collection: applications/checkout  # read from the path of the document when it is left out',
  '# reviewers: [bob]',
  '# tags: [checkout, payments]',
  '# labels:',
  '#   team: payments',
  '# classification: internal',
  '# language: en',
  '# milestone: "v2"',
  '# summary: >-',
  '#   One paragraph that says what the document is about.',
  '# links:',
  '#   - { url: "https://github.com/acme/checkout", title: Repository, type: repo }',
  '# related:',
  '#   - /applications/checkout/architecture.md',
  '# supersedes:',
  '#   - /applications/checkout/prd/checkout-v1.md',
  '# superseded_by: /applications/checkout/prd/checkout-v3.md  # required once the status is superseded',
  '# The service stamps id, created, updated and revision, and approved_by and approved_at once a person approves.',
  '# It keeps the aliases of a document that was renamed. Leave all of them out.',
]

interface Skeleton {
  readonly title: string
  /** Whether a document of the type starts with the stage `not-started`, as a proposal does that nothing is built for yet. */
  readonly stage: boolean
  /** The block of the type, as the skeleton writes it. `{actor}` and `{today}` are replaced for each caller. */
  readonly block: readonly string[]
  /** The sections of the body. */
  readonly sections: readonly (readonly string[])[]
}

/**
 * The six skeletons. The bodies follow the sources prd.md surveyed for the
 * types (its section 7.1): the twelve sections of arc42 for an architecture,
 * MADR 4.0.0 for an ADR, and the shape of an RFC of the Rust process. A
 * sentence in italics says what belongs under its heading, and is to be
 * replaced.
 */
const SKELETONS: Record<DocumentType, Skeleton> = {
  prd: {
    title: 'Untitled PRD',
    stage: true,
    block: [
      'prd:',
      '  priority: P2',
      '  # initiative: initiatives/psd2',
      '  # applications: [applications/checkout]',
      '  # infrastructure: [infrastructure/kafka]',
      '  # stakeholders: [finance]',
    ],
    sections: [
      section('## Problem', '*What is wrong today, and for whom.*'),
      section(
        '## Goals and non-goals',
        '*What this document asks for, and what it leaves out on purpose.*',
      ),
      section('## Requirements', '*What must be true of whatever is built.*'),
      section('## Success metrics', '*How it will be known that the problem is solved.*'),
      section('## Open questions', '*What is not decided yet, and who decides it.*'),
    ],
  },
  architecture: {
    title: 'Untitled architecture',
    stage: false,
    block: [
      'architecture:',
      '  level: container',
      '  # views: [container, runtime, deployment, data, security]',
      '  # applications: [applications/checkout]',
      '  # infrastructure: [infrastructure/kafka]',
      '  # initiatives: [initiatives/psd2]',
      '  # decisions:',
      '  #   - /applications/checkout/adr/0001-use-outbox-for-events.md',
      '  # quality_attributes: [availability, auditability]',
    ],
    sections: [
      section(
        '## 1. Introduction and goals',
        '*What the system is for, and the quality goals that shape it.*',
      ),
      section(
        '## 2. Constraints',
        '*What is fixed: standards, and what the organisation and the platform impose.*',
      ),
      section(
        '## 3. Context and scope',
        '*The bounds of the system: who and what it talks to, and in what form.*',
      ),
      section(
        '## 4. Solution strategy',
        '*The decisions and the patterns that everything else rests on.*',
      ),
      section(
        '## 5. Building block view',
        '*The building blocks and their interfaces, at the level the header names.*',
      ),
      section(
        '## 6. Runtime view',
        '*The scenarios that matter, as the building blocks work together.*',
      ),
      section('## 7. Deployment view', '*The infrastructure the system is deployed on.*'),
      section(
        '## 8. Crosscutting concepts',
        '*What is done the same way everywhere: security, logging, errors.*',
      ),
      section(
        '## 9. Architecture decisions',
        '*The decisions this architecture rests on, each as an ADR.*',
      ),
      section(
        '## 10. Quality requirements',
        '*The quality goals, with the scenarios that show them.*',
      ),
      section('## 11. Risks and technical debt', '*What is known to be weak or missing.*'),
      section('## 12. Glossary', '*The terms the reader needs, as this document uses them.*'),
    ],
  },
  adr: {
    title: 'Untitled decision',
    stage: false,
    block: [
      'adr:',
      '  date: {today}  # the day this template was read',
      '  decision_makers: [{actor}]',
      '  # consulted: [bob]',
      '  # informed: [payments-platform]',
    ],
    sections: [
      section(
        '## Context and problem statement',
        '*What this decision settles, and what made it a choice.*',
      ),
      section('## Decision drivers', '*What matters for the choice.*'),
      section('## Considered options', '*The options that were weighed, one on a line.*'),
      section('## Decision outcome', 'Chosen option: "…", because …'),
      section('### Consequences', '- Good, because …', '- Bad, because …'),
      section('## Pros and cons of the options', '### …'),
      section('## More information', '*Where to read more.*'),
    ],
  },
  rfc: {
    title: 'Untitled RFC',
    stage: true,
    block: [
      'rfc:',
      '  start_date: {today}  # the day this template was read',
      '  discussion: https://example.com/discussions/replace-with-the-address-of-the-discussion',
    ],
    sections: [
      section('## Summary', '*One paragraph that says what is proposed.*'),
      section('## Motivation', '*Why this is needed.*'),
      section(
        '### Guide-level explanation',
        '*How it is used, as the person using it would see it.*',
      ),
      section('### Reference-level explanation', '*How it works, in detail.*'),
      section('## Drawbacks', '*Why this should not be done.*'),
      section('## Rationale and alternatives', '*Why this design, and what else was considered.*'),
      section('## Prior art', '*What others have done about this.*'),
      section('## Unresolved questions', '*What is still open.*'),
      section('## Future possibilities', '*What this would make possible later.*'),
    ],
  },
  runbook: {
    title: 'Untitled runbook',
    stage: false,
    block: [
      // No field of a runbook is needed to read it. The block stays empty until the author names a collection, as the commented lines show.
      '# The block names the collections the runbook is about:',
      '#   applications: [applications/checkout]',
      '#   infrastructure: [infrastructure/kafka]',
      'runbook: {}',
    ],
    sections: [
      section('## When to use this runbook', '*The situations this runbook is for.*'),
      section(
        '## Prerequisites',
        '*The access, the tools and the state needed before the first step.*',
      ),
      section(
        '## Steps',
        '*What to do, one step at a time, each with how to tell that it worked.*',
      ),
      section('## Verification', '*How to tell that the result is the one wanted.*'),
      section('## Rollback', '*How to undo the steps, where they can be undone.*'),
      section('## Escalation', '*Whom to call, and when.*'),
    ],
  },
  guide: {
    title: 'Untitled guide',
    stage: false,
    block: [
      // As for a runbook: `applies_to` says where a guide applies, and stays empty until the author names a collection.
      '# The block names the collections the guide applies to:',
      '#   applies_to: [applications/checkout]',
      'guide: {}',
    ],
    sections: [
      section('## Prerequisites', '*What the reader needs before the first step.*'),
      section('## Steps', '*What to do, one step at a time.*'),
      section('## Next steps', '*Where to go from here.*'),
    ],
  },
}

/**
 * The skeleton of a document type: a Markdown file whose header the module
 * accepts as it is. `actor` owns the document and, for an ADR, decides, and an
 * ADR and an RFC are dated with `today`. The file is UTF-8, its line endings
 * are LF, and it ends with a newline.
 */
export function templateOf(type: DocumentType, context: TemplateContext): string {
  const actor = context.actor
  // A name that is not a slug would make a file the module refuses. No configured name is one, so meeting one here is a fault.
  if (!slug.safeParse(actor).success) {
    throw new Error(`The name "${actor}" of the caller is not a slug, so it cannot own a document`)
  }
  const owner = yamlSlug(actor)
  const skeleton = SKELETONS[type]
  const header = [
    'schema_version: 1',
    `title: "${skeleton.title}"`,
    `type: ${type}`,
    'status: draft',
    // Stage says whether the thing the document describes is delivered. A new PRD or RFC has started nothing; the other types name a stage when they have one.
    ...(skeleton.stage
      ? ['stage: not-started']
      : ['# stage: implemented  # whether what the document describes is delivered']),
    `owners: [${owner}]`,
    // The authors come first among the hints, since who writes is one of them.
    `# authors: [${owner}]  # the service adds the account that writes when the header names none`,
    ...COMMON_HINTS,
    ...skeleton.block.map((line) =>
      line.replaceAll('{actor}', owner).replaceAll('{today}', dayOf(context.today)),
    ),
  ]
  const body = [`# ${skeleton.title}`, '', ...skeleton.sections.flat()]
  return fileOf(header, body)
}
