/**
 * A diagram of Mermaid (ui.md, section 13.2), loaded when the first block of a
 * diagram is drawn. Architecture documents hold them.
 *
 * Three settings, each measured in Chrome 158 on 2026-12-05 under the policy
 * of the pages:
 *
 * - `securityLevel: 'strict'`: a click that asked to run a script comes out
 *   with no script, and what Mermaid gives back is drawn through the sanitiser
 *   as well, as everything that comes from a document
 *   (`../components/Article.tsx`). While it draws, though, Mermaid writes the
 *   markup of a label into the page as HTML, in an element of its own under
 *   the body, and no sanitiser sees that: measured in Chrome 158 on
 *   2026-12-06, a label `<img src=x onerror=…>` had the browser try its
 *   handler, with `htmlLabels: false` as with a directive switching it on.
 *   The policy of the pages is what stopped it (`src/portal/policy.ts`). So a
 *   diagram is safe to draw under that policy, and under it alone: were a page
 *   of the portal served without it, what a label of a diagram carries would
 *   run. To draw without depending on the policy, Mermaid would have to draw
 *   in a document apart, which is the product owner's to decide (tasks.md, the
 *   first review of P4).
 *   The links of a drawing are the article's once it is drawn (`directLinks`).
 * - `htmlLabels: false`: Mermaid writes the labels of eight kinds of diagram
 *   (a flowchart, a class, a state, an entity, a mind map, a journey, a
 *   requirement and a kanban) into an element `foreignObject`, which holds
 *   HTML; and the sanitiser takes that element, as it lets no HTML into a
 *   drawing. Sanitised, a flowchart drawn with the labels of HTML had no
 *   label left, and the boxes stood empty. With the labels written as text
 *   of SVG, twenty kinds of diagram came through the sanitiser whole, labels
 *   and all. A label is plain text then: markup in one is not interpreted.
 * - `layout: 'dagre'`: Mermaid's own layout since version 12 is ELK, a file
 *   of 1.5 MB that a page fetched for its first flowchart (eleven files and
 *   1,612,351 bytes for one). With dagre the same flowchart took ten files
 *   and 151,698 bytes, and was drawn in 41 ms where ELK took 104 ms.
 *
 * A diagram that does not parse makes Mermaid throw, and one whose type it
 * does not know makes it throw too (measured the same day). The block then
 * stays as its code, which the article says.
 */

/** What Mermaid is to the portal. Its own interface, narrower than the module's. */
export interface DiagramRenderer {
  initialize(config: Record<string, unknown>): void
  render(id: string, text: string): Promise<{ readonly svg: string }>
}

/** Where Mermaid is loaded from. The page gives its own; a test gives a stand-in. */
export type LoadRenderer = () => Promise<{ readonly default: DiagramRenderer }>

const loadMermaid: LoadRenderer = async () => import('mermaid')

/** The font of the page, which Mermaid measures the labels with. */
const FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif'

/** Takes off the page what a drawing that failed may have left under its id. */
function clear(id: string, root: ParentNode): void {
  for (const left of root.querySelectorAll(`[id="${id}"], [id="d${id}"]`)) left.remove()
}

/**
 * Draws a diagram, and gives its SVG, not yet sanitised; nothing when it could
 * not be drawn. `id` names the drawing in the page, and must be one of its
 * own: the drawing refers to parts of itself by it.
 */
export async function draw(
  id: string,
  text: string,
  dark: boolean,
  load: LoadRenderer = loadMermaid,
  root: ParentNode = document,
): Promise<string | undefined> {
  try {
    const mermaid = (await load()).default
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      layout: 'dagre',
      theme: dark ? 'dark' : 'default',
      fontFamily: FONT,
    })
    const { svg } = await mermaid.render(id, text)
    // Under a DOM with no layout (that of the tests) Mermaid draws nothing, and says nothing.
    return svg.trim() === '' ? undefined : svg
  } catch {
    return undefined
  } finally {
    clear(id, root)
  }
}
