import { Text } from '@mantine/core'
import { IconChevronRight, IconFolder, IconFolderOpen } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { type CSSProperties, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import type { ApiClient, FolderList } from '../api/client'
import { ApiProblemError } from '../api/problems'
import { signOutOf } from '../sign-in'
import { ErrorPanel } from './ErrorPanel'

export interface FolderTreeProps {
  readonly api: Pick<ApiClient, 'listFolders'>
  /** The address of the collection whose folders are shown. */
  readonly collection: string
  /** The folders under the collection itself, as the route read them. */
  readonly root: readonly ListedFolder[]
  /** The folder that is selected, as the path of a document writes it; empty for the collection itself. */
  readonly selected: string
  /** A folder was selected: the page of the collection in it. */
  readonly onSelect: (path: string) => void
}

/** What is under a folder that was opened: being read, not read, or its folders. */
type Under =
  | 'reading'
  | { readonly failed: unknown }
  | { readonly folders: readonly ListedFolder[] }

/** A folder as the listing of the folders gives it: its path, and how many documents are under it. */
type ListedFolder = FolderList['folders'][number]

/** One line of the tree as it is drawn: a folder at its depth, and the line of the folder that holds it. */
interface Line {
  readonly path: string
  readonly name: string
  /** How many live documents are under the folder; nothing for the collection itself. */
  readonly count: number | undefined
  /** The depth in the tree: nothing under the collection, one under a folder of it. The level of ARIA is two more. */
  readonly depth: number
  /** The line of the folder that holds this one; nothing for the collection itself. */
  readonly parent: number | undefined
  readonly expanded: boolean
  /** No document lies under the folder, so no folder does: it cannot be opened. */
  readonly leaf: boolean
}

/** The line of the collection itself, which stands above every folder and is always open. */
const EVERY: Line = {
  path: '',
  name: 'Every folder',
  count: undefined,
  depth: -1,
  parent: undefined,
  expanded: true,
  leaf: false,
}

/** The folders that were read under a folder; none while they are being read, or were not. */
const foldersOf = (state: Under | undefined): readonly ListedFolder[] =>
  typeof state === 'object' && 'folders' in state ? state.folders : []

/** The name of a folder: the last part of its path. */
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** The lines under a folder, in the order they are drawn: a folder, then those under it while it is open. */
function linesUnder(
  folders: readonly ListedFolder[],
  under: Readonly<Record<string, Under>>,
  open: readonly string[],
  depth: number,
  parent: number,
  into: Line[],
): void {
  for (const folder of folders) {
    const expanded = open.includes(folder.path)
    into.push({
      path: folder.path,
      name: nameOf(folder.path),
      count: folder.count,
      depth,
      parent,
      expanded,
      leaf: folder.count === 0,
    })
    if (expanded) {
      linesUnder(foldersOf(under[folder.path]), under, open, depth + 1, into.length - 1, into)
    }
  }
}

/** What stands under an opened folder that has no folder to show: being read, why not, or that there is none. */
function Undernote({
  state,
  name,
  onRetry,
}: {
  readonly state: Under
  readonly name: string
  readonly onRetry: () => void
}) {
  if (state === 'reading') {
    return (
      <Text size="sm" c="dimmed" role="status" className="bp-tree-under">
        Loading…
      </Text>
    )
  }
  if ('failed' in state) {
    return (
      <div className="bp-tree-under">
        <ErrorPanel error={state.failed} onRetry={onRetry}>
          <Text size="sm">The folders under {name} could not be read.</Text>
        </ErrorPanel>
      </div>
    )
  }
  return (
    <Text size="sm" c="dimmed" className="bp-tree-under">
      No folder under {name}.
    </Text>
  )
}

/**
 * The folders of a collection (ui.md, section 6.3): a tree of the prefixes
 * of the paths, loaded one level at a time as a folder is opened, so that a
 * large collection is not read in full to draw the tree. Each folder shows
 * how many live documents are under it, those in the folders below included.
 * Selecting a folder shows the documents in it.
 *
 * The tree follows the pattern of ARIA (ui.md, section 10): its lines are
 * drawn flat, each named by its level; one of them stands in the order of the
 * tab, and the arrows walk among them. The right arrow opens a closed folder
 * and enters an open one; the left arrow closes an open one and climbs out of
 * a closed one. A pointer selects a line where it is clicked, and opens or
 * closes it where it is clicked on its mark.
 */
export function FolderTree({ api, collection, root, selected, onSelect }: FolderTreeProps) {
  const router = useRouter()
  const [open, setOpen] = useState<readonly string[]>([])
  const [under, setUnder] = useState<Readonly<Record<string, Under>>>({})
  // The line the tab comes to.
  const [at, setAt] = useState(0)
  // What was asked for is dropped when the tree is gone, or asked for again. Each ask has a number, kept by the folder
  // asked for: two folders opened before either is answered are two asks, and the answer to the first is not dropped
  // when the second is made. (Found in the first review of P4, 2026-12-06: one number served every read, so a folder
  // stood on "Loading…" until the page was loaded again.)
  const asking = useRef(new Map<string, number>())
  const tree = useId()
  useEffect(
    () => () => {
      asking.current.clear()
    },
    [],
  )

  const read = (path: string): void => {
    const ask = (asking.current.get(path) ?? 0) + 1
    asking.current.set(path, ask)
    setUnder((now) => ({ ...now, [path]: 'reading' }))
    api.listFolders({ collection, path }).then(
      (list) => {
        if (asking.current.get(path) !== ask) return
        setUnder((now) => ({ ...now, [path]: { folders: list.folders } }))
      },
      (failed: unknown) => {
        if (asking.current.get(path) !== ask) return
        // The API no longer knows the credentials: the person signs in again, as for any page.
        if (failed instanceof ApiProblemError && failed.status === 401) signOutOf(router)
        setUnder((now) => ({ ...now, [path]: { failed } }))
      },
    )
  }
  const expand = (path: string): void => {
    // The collection itself is always open, and what is under it was read with the page: nothing is asked
    // for it. Asked, the API refused an empty path (found by hand on 2026-12-06, choosing "Every folder").
    if (path === '') return
    if (open.includes(path)) return
    setOpen([...open, path])
    if (under[path] === undefined) read(path)
  }
  const collapse = (path: string): void => {
    if (open.includes(path)) setOpen(open.filter((opened) => opened !== path))
  }

  // The collection itself, then the folders as they are drawn.
  const lines: Line[] = [EVERY]
  linesUnder(root, under, open, 0, 0, lines)

  const focusOn = (index: number): void => {
    if (lines[index] === undefined) return
    setAt(index)
    document.getElementById(`${tree}-${index}`)?.focus()
  }
  const keys =
    (line: Line, index: number) =>
    (event: KeyboardEvent<HTMLDivElement>): void => {
      switch (event.key) {
        case 'ArrowDown':
          focusOn(index + 1)
          break
        case 'ArrowUp':
          focusOn(index - 1)
          break
        case 'Home':
          focusOn(0)
          break
        case 'End':
          focusOn(lines.length - 1)
          break
        case 'ArrowRight':
          // A closed folder is opened; an open one is left for the first folder under it.
          if (line.leaf) return
          if (!line.expanded) {
            expand(line.path)
          } else if (lines[index + 1]?.parent === index) {
            focusOn(index + 1)
          }
          break
        case 'ArrowLeft':
          // An open folder is closed; a closed one is left for the folder that holds it.
          if (line.expanded) {
            collapse(line.path)
          } else if (line.parent !== undefined) {
            focusOn(line.parent)
          }
          break
        case 'Enter':
        case ' ':
          onSelect(line.path)
          break
        default:
          return
      }
      // The page does not scroll for an arrow, and a space chooses nothing else.
      event.preventDefault()
    }
  const click = (line: Line): void => {
    onSelect(line.path)
    if (!line.leaf) expand(line.path)
  }

  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: a tree is a list in the pattern of ARIA, and its lines are drawn flat, each named by its level. */}
      <ul role="tree" aria-label="Folders" className="bp-tree">
        {lines.map((line, index) => {
          const state = line.path === '' ? undefined : under[line.path]
          const shown =
            state === undefined ||
            state === 'reading' ||
            'failed' in state ||
            state.folders.length === 0
          return (
            <li
              key={line.path === '' ? 'every' : line.path}
              role="none"
              className="bp-tree-line"
              // How deep the line is in the tree, for its place from the left and for what stands under it.
              style={{ '--bp-depth': line.depth + 1 } as CSSProperties}
            >
              <div
                id={`${tree}-${index}`}
                role="treeitem"
                aria-level={line.depth + 2}
                aria-expanded={line.leaf ? undefined : line.expanded}
                aria-selected={line.path === selected}
                tabIndex={index === at ? 0 : -1}
                onFocus={() => setAt(index)}
                onKeyDown={keys(line, index)}
                onClick={() => click(line)}
                className={line.path === selected ? 'bp-tree-item is-selected' : 'bp-tree-item'}
              >
                {/* biome-ignore lint/a11y/useKeyWithClickEvents: the line holds the keys (onKeyDown); the mark is for the pointer alone. */}
                {/* biome-ignore lint/a11y/noStaticElementInteractions: the mark is not a control of its own in the tree, as the keys say. */}
                <span
                  className={line.leaf ? 'bp-tree-twist is-leaf' : 'bp-tree-twist'}
                  onClick={(event) => {
                    event.stopPropagation()
                    // A folder that cannot be opened is neither opened nor closed.
                    if (line.leaf) return
                    if (line.expanded) collapse(line.path)
                    else expand(line.path)
                  }}
                >
                  <IconChevronRight
                    size={16}
                    stroke={1.8}
                    aria-hidden="true"
                    className={line.expanded ? 'bp-tree-chevron is-open' : 'bp-tree-chevron'}
                  />
                </span>
                {line.expanded ? (
                  <IconFolderOpen size={16} stroke={1.8} aria-hidden="true" />
                ) : (
                  <IconFolder size={16} stroke={1.8} aria-hidden="true" />
                )}
                <span className="bp-tree-name">{line.name}</span>
                {line.count !== undefined && (
                  <Text size="sm" c="dimmed" className="bp-tree-count">
                    {line.count}
                  </Text>
                )}
              </div>
              {/* What was asked for under an open folder that has none to show yet: the collection itself is always open. */}
              {line.expanded && !line.leaf && state !== undefined && shown && (
                <Undernote state={state} name={line.name} onRetry={() => read(line.path)} />
              )}
            </li>
          )
        })}
      </ul>
    </>
  )
}
