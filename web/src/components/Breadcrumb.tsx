import { Link } from '@tanstack/react-router'

/** Where a step of a path leads: to the collections of a kind, to the page of a collection, or to that page in one of its folders. */
export type Where =
  | { readonly route: 'kinds'; readonly kind: string }
  | { readonly route: 'collection'; readonly kind: string; readonly slug: string }
  | {
      readonly route: 'folder'
      readonly kind: string
      readonly slug: string
      readonly path: string
    }

/** A step of a path: the collection, a folder, the file (ui.md, section 5). */
export interface Crumb {
  readonly name: string
  /** Where the step leads. Nothing for the last one, which is the page shown. */
  readonly where?: Where
}

/** A step that leads somewhere: the link of where it leads. */
function StepLink({ where, name }: { readonly where: Where; readonly name: string }) {
  switch (where.route) {
    case 'kinds':
      return (
        <Link to="/c/$kind" params={{ kind: where.kind }} className="bp-link" preload={false}>
          {name}
        </Link>
      )
    case 'collection':
      return (
        <Link
          to="/c/$kind/$slug"
          params={{ kind: where.kind, slug: where.slug }}
          className="bp-link"
          preload={false}
        >
          {name}
        </Link>
      )
    default:
      // A folder step opens the page of the collection with that folder selected.
      return (
        <Link
          to="/c/$kind/$slug"
          params={{ kind: where.kind, slug: where.slug }}
          search={{ path: where.path }}
          className="bp-link"
          preload={false}
        >
          {name}
        </Link>
      )
  }
}

/**
 * The breadcrumb of a page (ui.md, section 5): each step is a link but the
 * last, which is the page shown. A folder step opens the page of the
 * collection with that folder selected.
 */
export function Breadcrumb({ crumbs }: { readonly crumbs: readonly Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb">
      <ol className="bp-crumbs">
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1
          return (
            // Each step leads to a folder of its own, and the last leads nowhere: that names them apart, where a folder may be named as its parent is.
            <li key={crumb.where === undefined ? 'page' : JSON.stringify(crumb.where)}>
              {crumb.where === undefined || last ? (
                <span aria-current={last ? 'page' : undefined}>{crumb.name}</span>
              ) : (
                <StepLink where={crumb.where} name={crumb.name} />
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

/** The crumbs of a document, from its path: its collection, then each folder after it, then the file. */
export function crumbsOf(
  path: string,
  kind: string,
  slug: string,
  steps: readonly { readonly name: string; readonly path: string }[],
): Crumb[] {
  return [
    { name: slug, where: { route: 'collection', kind, slug } },
    ...steps.map((step) => ({
      name: step.name,
      where: { route: 'folder' as const, kind, slug, path: step.path },
    })),
    { name: path.slice(path.lastIndexOf('/') + 1) },
  ]
}
