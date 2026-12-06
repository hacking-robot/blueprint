import { Badge } from '@mantine/core'
import {
  IconCompass,
  IconFileText,
  IconGitFork,
  IconMessageCircle,
  IconStack2,
  IconTool,
} from '@tabler/icons-react'
import type { Header } from '../api/client'

/** The colour of each status (ui.md, section 9). Every badge carries its text: colour is never the only signal. */
const COLOURS = {
  draft: 'gray',
  'in-review': 'yellow',
  approved: 'green',
  rejected: 'red',
  withdrawn: 'orange',
  superseded: 'violet',
  deprecated: 'gray',
} as const satisfies Record<Header['status'], string>

/** The icon of each type (ui.md, section 9): a document, stacked boxes, a branching path, a speech bubble, a wrench, a compass. */
const ICONS = {
  prd: IconFileText,
  architecture: IconStack2,
  adr: IconGitFork,
  rfc: IconMessageCircle,
  runbook: IconTool,
  guide: IconCompass,
} as const satisfies Record<Header['type'], unknown>

/** The status of a document as a badge in its colour. */
export function StatusBadge({ status }: { readonly status: Header['status'] }) {
  return (
    <Badge
      color={COLOURS[status]}
      variant="light"
      radius="sm"
      className="bp-status"
      data-status={status}
    >
      {status}
    </Badge>
  )
}

/** The stage of a document, when it has one: outlined, in the neutral colour, secondary to the status. */
export function StageBadge({ stage }: { readonly stage: NonNullable<Header['stage']> }) {
  return (
    <Badge variant="outline" color="gray" radius="sm" className="bp-stage">
      {stage}
    </Badge>
  )
}

/** The icon of the type of a document, with no meaning of its own: the type is written beside it wherever it matters. */
export function TypeIcon({
  type,
  size = 14,
}: {
  readonly type: Header['type']
  readonly size?: number
}) {
  const Icon = ICONS[type]
  return <Icon size={size} stroke={1.8} aria-hidden="true" className="bp-type-icon" />
}

/** The type of a document: its icon and its name. */
export function TypeLabel({ type }: { readonly type: Header['type'] }) {
  return (
    <span className="bp-type">
      <TypeIcon type={type} />
      {type}
    </span>
  )
}
