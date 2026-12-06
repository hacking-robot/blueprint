import { ScrollArea, Text, UnstyledButton } from '@mantine/core'
import { IconChevronRight, IconHome2 } from '@tabler/icons-react'
import { Link } from '@tanstack/react-router'
import type { Collection } from '../api/client'
import { KINDS, type Kind } from '../documents'

/** Which groups of Browse are open. Kept in the browser with the state of the navigation (`Frame.tsx`). */
export type OpenGroups = Readonly<Record<Kind['kind'], boolean>>

/** The groups all closed: what the navigation starts with when the browser kept nothing. */
export const NO_GROUPS_OPEN: OpenGroups = {
  initiative: false,
  application: false,
  infrastructure: false,
}

export interface NavigationProps {
  /** Every collection of the instance, as the frame read them; nothing until they are read. */
  readonly collections: readonly Collection[] | undefined
  readonly open: OpenGroups
  readonly onToggle: (kind: Kind['kind']) => void
  /** A link of the navigation was followed. The navigation closes on a narrow screen. */
  readonly onFollow: () => void
}

/**
 * The side navigation (ui.md, section 5): Home, and Browse, which is the three
 * kinds of collection, each opening to its collections. An archived collection
 * is greyed out. The search field, Views and Recent have no screen in R1 and
 * come with theirs.
 */
export function Navigation({ collections, open, onToggle, onFollow }: NavigationProps) {
  // The collections of a group, by name.
  const of = (kind: Kind['kind']): Collection[] =>
    (collections ?? [])
      .filter((collection) => collection.kind === kind)
      .sort((a, b) => a.name.localeCompare(b.name))
  return (
    <ScrollArea h="100%" type="hover" scrollbarSize={6}>
      <nav aria-label="Browse" className="bp-navigation">
        <Link to="/" className="bp-nav-link" preload={false} onClick={onFollow}>
          <IconHome2 size={16} stroke={1.8} aria-hidden="true" />
          Home
        </Link>
        <Text size="xs" fw={600} c="dimmed" tt="uppercase" className="bp-nav-heading">
          Browse
        </Text>
        {KINDS.map((kind) => {
          const shown = open[kind.kind]
          const owned = of(kind.kind)
          return (
            <div key={kind.kind}>
              <UnstyledButton
                className="bp-nav-link"
                w="100%"
                aria-expanded={shown}
                onClick={() => onToggle(kind.kind)}
              >
                <IconChevronRight
                  size={16}
                  stroke={1.8}
                  aria-hidden="true"
                  style={{ transform: shown ? 'rotate(90deg)' : 'none' }}
                />
                {kind.label}
                {collections !== undefined && <span className="bp-nav-count">{owned.length}</span>}
              </UnstyledButton>
              {shown && (
                <div className="bp-nav-group">
                  {owned.length === 0 &&
                    (collections === undefined ? (
                      <Text size="sm" c="dimmed" className="bp-nav-empty">
                        Loading…
                      </Text>
                    ) : (
                      <Text size="sm" c="dimmed" className="bp-nav-empty">
                        No collection yet
                      </Text>
                    ))}
                  {owned.map((collection) => (
                    <Link
                      key={collection.id}
                      to="/c/$kind/$slug"
                      params={{ kind: kind.segment, slug: collection.slug }}
                      className="bp-nav-link bp-nav-collection"
                      // A pass of the pointer over the navigation is not to load a page.
                      preload={false}
                      data-archived={collection.status === 'archived' ? '' : undefined}
                      onClick={onFollow}
                    >
                      {collection.name}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </nav>
    </ScrollArea>
  )
}
