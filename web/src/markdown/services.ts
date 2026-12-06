/**
 * What the Read screen needs beside the API to draw a document (ui.md, section
 * 6.4): the sanitiser, the colour of code and the diagrams. The router carries
 * them as it carries the client, and every route reads them there.
 *
 * The colour and the diagrams are loaded when the first document asks for
 * them: a page that has neither fetches nothing of Shiki or of Mermaid.
 */
import DOMPurify from 'dompurify'
import { ARTICLE_REFUSALS, createSanitizer, type Purifier, type Sanitize } from './sanitize'

export interface ArticleServices {
  /** Makes the HTML of a document safe to draw. */
  readonly sanitize: Sanitize
  /** Makes a drawing of Mermaid safe to draw, which keeps its styles and its names (`sanitize.ts`). */
  readonly sanitizeDrawing: Sanitize
  /** The HTML of a block of code, to go inside its `<code>`; nothing for a language not coloured. */
  readonly highlight: (code: string, language: string) => Promise<string | undefined>
  /** The SVG of a diagram, not yet sanitised; nothing when it could not be drawn. */
  readonly draw: (id: string, text: string, dark: boolean) => Promise<string | undefined>
}

/** The ways of a document that take time: the colour and the drawings. A test gives its own. */
export type Ways = Pick<ArticleServices, 'highlight' | 'draw'>

/** A purifier over the window of a page, which says whether it can run there. */
export interface BrowserPurifier {
  sanitize(html: string): string
  readonly isSupported: boolean
}

/**
 * The services over a purifier of a browser. One that cannot run in its
 * browser is refused, and the portal does not start: DOMPurify then gives back
 * what it is given, unsanitised (read in its source, 3.5.0: `if
 * (!DOMPurify.isSupported) return dirty`), which is the one thing the article
 * must never draw.
 */
export function servicesOver(purifier: BrowserPurifier, ways: Ways): ArticleServices {
  if (!purifier.isSupported) {
    throw new RangeError('this browser cannot run the sanitiser of documents')
  }
  const whole: Purifier = purifier
  return {
    sanitize: createSanitizer(whole, ARTICLE_REFUSALS),
    sanitizeDrawing: createSanitizer(whole),
    ...ways,
  }
}

/** The ways of the portal: Shiki and Mermaid as they are, each loaded when a document first asks for it. */
export function portalWays(): Ways {
  return {
    highlight: async (code, language) => (await import('./shiki')).highlight(code, language),
    draw: async (id, text, dark) => (await import('./mermaid')).draw(id, text, dark),
  }
}

/**
 * The services of the portal: the sanitiser on the window of the browser,
 * Shiki and Mermaid as they are.
 *
 * DOMPurify comes in two builds that export different things, measured on
 * 2026-12-05: the ESM build, which the bundler gives the browser, exports an
 * instance made over the window as the module loads; the CommonJS build,
 * which Bun gives the tests, exports the factory. A factory is called with the
 * window, and an instance is taken as it is.
 */
export function articleServices(): ArticleServices {
  const given = DOMPurify as BrowserPurifier | ((window: unknown) => BrowserPurifier)
  return servicesOver(typeof given === 'function' ? given(window) : given, portalWays())
}
