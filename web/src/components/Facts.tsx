import { Text } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import type { Header } from '../api/client'

/** How a field of the type's block is shown (ui.md, section 6.4): as text; as links to the collections it names; as links to the documents it names, by their path; or as a link to the outside. */
type Shown = 'text' | 'collections' | 'documents' | 'outside'

interface Field {
  /** The name of the field in the block of the type. */
  readonly name: string
  readonly label: string
  readonly shown: Shown
}

/** The fields of each type as the Facts card shows them, in the order of the header (`packages/schemas`). */
export const FIELDS: Readonly<Record<Header['type'], readonly Field[]>> = {
  prd: [
    { name: 'priority', label: 'Priority', shown: 'text' },
    { name: 'initiative', label: 'Initiative', shown: 'collections' },
    { name: 'applications', label: 'Applications', shown: 'collections' },
    { name: 'infrastructure', label: 'Infrastructure', shown: 'collections' },
    { name: 'stakeholders', label: 'Stakeholders', shown: 'text' },
  ],
  architecture: [
    { name: 'level', label: 'Level', shown: 'text' },
    { name: 'views', label: 'Views', shown: 'text' },
    { name: 'applications', label: 'Applications', shown: 'collections' },
    { name: 'infrastructure', label: 'Infrastructure', shown: 'collections' },
    { name: 'initiatives', label: 'Initiatives', shown: 'collections' },
    { name: 'decisions', label: 'Decisions', shown: 'documents' },
    { name: 'quality_attributes', label: 'Quality attributes', shown: 'text' },
  ],
  adr: [
    { name: 'date', label: 'Date', shown: 'text' },
    { name: 'decision_makers', label: 'Decision makers', shown: 'text' },
    { name: 'consulted', label: 'Consulted', shown: 'text' },
    { name: 'informed', label: 'Informed', shown: 'text' },
  ],
  rfc: [
    { name: 'start_date', label: 'Start date', shown: 'text' },
    { name: 'discussion', label: 'Discussion', shown: 'outside' },
  ],
  runbook: [
    { name: 'applications', label: 'Applications', shown: 'collections' },
    { name: 'infrastructure', label: 'Infrastructure', shown: 'collections' },
  ],
  guide: [{ name: 'applies_to', label: 'Applies to', shown: 'collections' }],
}

/** What a field of the type's block names: one string, or each of a list. Anything else, and an empty string, name nothing. */
export function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value]
  if (!Array.isArray(value)) return []
  return value.filter((one): one is string => typeof one === 'string' && one !== '')
}

/** The block of the type of a header, read by the names of its fields. What the header does not hold is read as nothing. */
function blockOf(header: Header): Readonly<Record<string, unknown>> {
  const block: unknown = header[header.type]
  return typeof block === 'object' && block !== null
    ? (block as Readonly<Record<string, unknown>>)
    : {}
}

/** A value as its field shows it. */
function ShownAs({ shown, value }: { readonly shown: Shown; readonly value: string }) {
  switch (shown) {
    case 'text':
      return <>{value}</>
    case 'collections': {
      // An address of a collection is its kind and its slug (`applications/checkout`).
      const [kind, slug] = value.split('/')
      return (
        // A pass of the pointer over a link is not to load its page.
        <Link to="/c/$kind/$slug" params={{ kind: kind ?? '', slug: slug ?? '' }} preload={false}>
          {value}
        </Link>
      )
    }
    case 'documents':
      return (
        // A path, a former path or an alias: the page of the document asks the API which it names.
        <Link to="/d/$" params={{ _splat: value }} preload={false}>
          {value}
        </Link>
      )
    case 'outside':
      return (
        <a href={value} target="_blank" rel="noopener noreferrer">
          {value}
        </a>
      )
  }
}

/**
 * The Facts card of the right rail (ui.md, sections 4 and 6.4): the fields of
 * the document's type, so that a reader sees at once which initiative a PRD
 * belongs to. Each collection and document a field names is a link to it. A
 * field that is not set is not shown.
 */
export function Facts({ header }: { readonly header: Header }) {
  const block = blockOf(header)
  const rows = FIELDS[header.type]
    .map((field) => ({ field, values: stringsOf(block[field.name]) }))
    .filter((row) => row.values.length > 0)
  return (
    <section className="bp-facts" aria-label="Facts">
      <Text fw={600} size="sm" className="bp-rail-heading">
        Facts
      </Text>
      {rows.length === 0 ? (
        <Text size="sm" c="dimmed">
          No field of its type is set.
        </Text>
      ) : (
        <dl className="bp-facts-list">
          {rows.map(({ field, values }) => (
            <div key={field.name} className="bp-fact">
              <dt>{field.label}</dt>
              <dd>
                {values.map((value, index) => (
                  // Values of one field may be named the same: the position tells them apart.
                  // biome-ignore lint/suspicious/noArrayIndexKey: two values of a field may be spelled the same, and their order is what the header gives.
                  <span key={index} className="bp-fact-value">
                    {index > 0 && ', '}
                    <ShownAs shown={field.shown} value={value} />
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  )
}
