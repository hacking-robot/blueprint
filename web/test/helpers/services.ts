/**
 * The services of the article for a test, over the sanitiser as the portal
 * makes it: DOMPurify. It is made over the window of jsdom, and not over the
 * DOM of happy-dom that the tests draw in, for the two reasons measured on
 * 2026-12-05 that `src/markdown/sanitize.ts` writes down. The same code runs.
 */
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import type { Sanitize } from '../../src/markdown/sanitize'
import {
  type ArticleServices,
  type BrowserPurifier,
  servicesOver,
  type Ways,
} from '../../src/markdown/services'
import { unregisterDom } from './dom'

let purifier: BrowserPurifier | undefined
let window: JSDOM['window'] | undefined

/** DOMPurify over the window of jsdom, made once for the process. Under Bun its default import is the factory. */
function overJsdom(): BrowserPurifier {
  if (purifier === undefined) {
    // An empty page. By its defaults jsdom loads no subresource of a document and runs no script of it.
    window = new JSDOM('').window
    // Under Bun `import createDOMPurify from 'dompurify'` is the factory, where the bundler gives the browser an instance.
    const factory = createDOMPurify as unknown as (pane: unknown) => BrowserPurifier
    purifier = factory(window)
  }
  return purifier
}

/** The services of the article over given ways to colour and to draw. */
export function theServices(ways: Ways): ArticleServices {
  return servicesOver(overJsdom(), ways)
}

/** The sanitiser of an article alone. */
export function theSanitizer(): Sanitize {
  return servicesOver(overJsdom(), noWays()).sanitize
}

/** Ways that colour nothing and draw nothing, for a test that shows neither. */
export function noWays(): Ways {
  return { highlight: async () => undefined, draw: async () => undefined }
}

/** Ends the window of jsdom, when a file that made it is done. */
export function closeJsdom(): void {
  window?.close()
  window = undefined
  purifier = undefined
}

/**
 * What a file that drew the portal does at its end. The page is taken down;
 * what a timer of the router still asks React to do is done inside `act`,
 * while the window is there; then the window goes. A second and a half: the
 * time the router may wait before it offers a page (measured on 2026-12-06:
 * without it, "window is not defined" was reported between two files of the
 * suite).
 */
export async function takeThePageDown(): Promise<void> {
  const { act, cleanup } = await import('@testing-library/react')
  cleanup()
  await act(async () => {
    await Bun.sleep(1_500)
  })
  unregisterDom()
  closeJsdom()
}
