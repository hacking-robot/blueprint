import { Group, Title } from '@mantine/core'
import type { ReactNode } from 'react'
import type { Header } from '../api/client'
import { StageBadge, StatusBadge, TypeIcon, TypeLabel } from './Badges'

export interface HeaderBandProps {
  readonly type: Header['type']
  readonly status: Header['status']
  readonly stage: Header['stage']
  readonly title: string
  /** What follows the title of a document that is superseded: the document that supersedes it (ui.md, section 9). */
  readonly supersededBy?: ReactNode
  /** The line under the title: the owners, the last author, when it was changed, the revision and the index state (ui.md, section 6.4). */
  readonly children: ReactNode
  /** What a person can do with the document, at the right of the band. */
  readonly actions?: ReactNode
}

/**
 * The band above a document (ui.md, sections 6.4 and 11): the badges of its
 * type, its status and its stage; its title, struck through when it is
 * deprecated, followed by what supersedes it when it is; the line of its
 * owners, its last author, its last change, its revision and its index state;
 * and what can be done with it.
 */
export function HeaderBand({
  type,
  status,
  stage,
  title,
  supersededBy,
  children,
  actions,
}: HeaderBandProps) {
  return (
    <header className="bp-band">
      <Group gap="md" wrap="nowrap" justify="space-between" align="flex-start">
        <div className="bp-band-text">
          <Group gap={6} wrap="wrap">
            <TypeIcon type={type} />
            <TypeLabel type={type} />
            <StatusBadge status={status} />
            {stage !== undefined && <StageBadge stage={stage} />}
          </Group>
          <Title order={1} size="h2" className="bp-title">
            {/* Deprecated: the title is struck through (ui.md, section 9). The badge names the state, so the line is not all it says. */}
            {status === 'deprecated' ? <s>{title}</s> : title}
            {supersededBy !== undefined && <span className="bp-superseded"> {supersededBy}</span>}
          </Title>
          {children}
        </div>
        {actions !== undefined && <div className="bp-band-actions">{actions}</div>}
      </Group>
    </header>
  )
}
