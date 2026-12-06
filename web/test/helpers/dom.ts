import { GlobalWindow, PropertySymbol } from 'happy-dom'

/** What a window has that the global object is not given. */
const NOT_GLOBALS = new Set(['constructor', 'undefined', 'NaN', 'global', 'globalThis'])

/** The one window of the process. */
let pane: GlobalWindow | undefined
/** What each global was before the window was put over it, by name. Nothing where there was nothing. */
const before = new Map<string | symbol, PropertyDescriptor | null>()

/** Sets a global as a plain property, and keeps what was there for when the window is taken off. */
function put(key: string | symbol, value: unknown): void {
  if (!before.has(key)) before.set(key, Object.getOwnPropertyDescriptor(globalThis, key) ?? null)
  Object.defineProperty(globalThis, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: true,
  })
}

/**
 * Puts the DOM of happy-dom over the globals for the file that calls it,
 * before React and the testing library are read: both look for a document as
 * they are read.
 *
 * Bun runs every file of the suite in one process, where the globals and what
 * the files imported are shared. So the window is made once and kept, and a
 * file that draws the portal gets it. What the globals were is put back by
 * `unregisterDom` when the file is done, so that the files that test the
 * service find the `fetch`, `Request` and `Response` of Bun, whatever the
 * order of the files.
 */
export function registerDom(): void {
  const first = pane === undefined
  if (pane === undefined) {
    pane = new GlobalWindow({ console: globalThis.console })
    // The page of the tests goes nowhere. A click on a link that the page does not keep the browser from following,
    // a link to the outside for one, had the DOM of the tests open its address: a call to the network from a test
    // (measured on 2026-12-05: a lookup of the name of another host, in happy-dom 21.0.4, with the three settings
    // off; none with them on).
    pane.happyDOM.settings.navigation.disableMainFrameNavigation = true
    pane.happyDOM.settings.navigation.disableChildFrameNavigation = true
    pane.happyDOM.settings.navigation.disableChildPageNavigation = true
  }
  for (const key of [...Object.getOwnPropertyNames(pane), ...Object.getOwnPropertySymbols(pane)]) {
    if (typeof key === 'string' && NOT_GLOBALS.has(key)) continue
    const ofTheWindow = Object.getOwnPropertyDescriptor(pane, key)
    if (ofTheWindow === undefined) continue
    const ofTheGlobal = Object.getOwnPropertyDescriptor(globalThis, key)
    // The same value already: nothing to put back afterwards. What the window has as an accessor
    // (`history`, `location`, `self`) has no value, and is put over even where the global had none.
    if (
      ofTheGlobal !== undefined &&
      ofTheGlobal.value !== undefined &&
      ofTheGlobal.value === ofTheWindow.value
    ) {
      continue
    }
    if (!before.has(key)) before.set(key, ofTheGlobal ?? null)
    // The window is the global object to itself, as in a browser: `window`, `self` and `top` are `globalThis`.
    if (ofTheWindow.value === pane) {
      ;(pane as unknown as Record<string | symbol, unknown>)[key] = globalThis
      ofTheWindow.value = globalThis
    }
    Object.defineProperty(globalThis, key, { ...ofTheWindow, configurable: true })
  }
  // The page the window shows is this global object, so `ownerDocument.defaultView` of a node is `window`.
  if (first)
    (pane.document as unknown as Record<symbol, unknown>)[PropertySymbol.defaultView] = globalThis
  // Tells React that state may change outside `act`, without the warning.
  put('IS_REACT_ACT_ENVIRONMENT', true)
}

/**
 * Puts the window of the tests at an address, as a browser that had opened the
 * portal there: the router of a portal started by `start` reads it. The window
 * is at no address otherwise, which matches no page of the portal (measured on
 * 2026-12-05: the page that says there is none, inside the frame).
 */
export function atAddress(url: string): void {
  pane?.happyDOM.setURL(url)
}

/** Takes the window off the globals, and empties the page: the next file starts from a blank one. */
export function unregisterDom(): void {
  pane?.document.body.replaceChildren()
  for (const [key, descriptor] of before) {
    if (descriptor === null) Reflect.deleteProperty(globalThis, key)
    else Object.defineProperty(globalThis, key, descriptor)
  }
}
