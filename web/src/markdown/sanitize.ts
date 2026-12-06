/**
 * The sanitiser of the article (ui.md, section 13.3: "Markdown output is
 * sanitised. Raw HTML is allowed only through the sanitiser"). DOMPurify, in
 * its own configuration: what it keeps by default is what the article draws,
 * and everything the article adds of its own it adds after the sanitiser has
 * run, on the page (`enhance.ts`): the id of a heading, the target of a link,
 * the source of an image.
 *
 * Over its defaults, three refusals, for what would reach outside the article:
 *
 * - `style`, the element: a rule written in a document would style the whole
 *   page, the frame and the other screens with it.
 * - `style`, the attribute: an element of a document placed over the page
 *   (`position: fixed` and the size of the window) would hide it.
 * - `id` and `name`: the portal gives the anchors of a document itself, to its
 *   headings (`nameHeadings`), and the id of an element of a document could
 *   take the place of one, or of an element of the page.
 *
 * And the elements of a form, and of media, which no document needs: a form
 * and what it holds (`form`, `input`, `button`, `select`, `textarea`, and
 * their kin) could stand in the page for the sign-in or for a dialog of the
 * portal, and DOMPurify keeps them by default (measured on 2026-12-05: a form
 * with its action came through whole); a picture or a sound asked for by an
 * element of a document would be asked for without the credentials. A task is
 * drawn with an element of its own and not an `input` (`render.ts`). For the
 * same reason two attributes, which DOMPurify keeps as well, and which have
 * the browser ask for a picture: `background` (found in Chrome 158 in the
 * first review of P4, 2026-12-06: a table written with it kept it) and
 * `poster`. `ping`, `longdesc` and the rest of that kind it refuses already.
 *
 * A drawing of Mermaid is not an article: it is drawn through the sanitiser
 * as well, with its defaults and none of these refusals, for its colours are
 * styles and its parts are named by id. Its rules name the drawing, so they
 * reach it alone (measured in Chrome 158 on 2026-12-05: every rule of the
 * sheet of six kinds of diagram starts with the id of the drawing, but two
 * `@keyframes`).
 *
 * The sanitiser is made over a DOM, since it parses what it is given to walk
 * it. In the portal that is the window of the browser. It cannot be the DOM of
 * happy-dom that the component tests run in, for two reasons measured on
 * 2026-12-05: DOMPurify reads the name of a node through the getter of
 * `Node.prototype`, which in happy-dom answers an empty string for an element,
 * so that every element was taken for one not allowed; and happy-dom loads
 * what a parsed string names, an iframe or a stylesheet, where a browser
 * parses into a document that loads nothing. So the tests make the sanitiser
 * over the window of jsdom, the DOM DOMPurify is tested against, and run this
 * same code.
 */

/** What the sanitiser refuses over its own defaults: elements, with what they hold, and attributes on every element. */
export interface Refusals {
  readonly FORBID_TAGS?: readonly string[]
  readonly FORBID_ATTR?: readonly string[]
}

/** What DOMPurify is to the portal: a function from HTML to HTML that is safe to draw. */
export interface Purifier {
  sanitize(html: string, refusals?: Refusals): string
}

export type Sanitize = (html: string) => string

/** The refusals of an article, above. A test reads them, to hold what they refuse. */
export const ARTICLE_REFUSALS: Refusals = {
  FORBID_TAGS: [
    'style',
    'form',
    'input',
    'button',
    'select',
    'option',
    'optgroup',
    'textarea',
    'label',
    'fieldset',
    'legend',
    'datalist',
    'output',
    'dialog',
    'iframe',
    'embed',
    'object',
    'canvas',
    'audio',
    'video',
    'track',
    'link',
    'meta',
    'base',
  ],
  FORBID_ATTR: ['style', 'id', 'name', 'background', 'poster'],
}

/** Makes the sanitiser over a purifier. Held to return text: an answer that is not text is refused. */
export function createSanitizer(purifier: Purifier, refusals: Refusals = {}): Sanitize {
  return (html) => {
    const clean = purifier.sanitize(html, refusals)
    if (typeof clean !== 'string') throw new TypeError('the sanitiser did not return HTML as text')
    return clean
  }
}
