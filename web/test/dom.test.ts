import { describe, expect, test } from 'bun:test'
import { registerDom, unregisterDom } from './helpers/dom'

// The globals by name, as the helper puts the window over them and takes it off: what it writes is not
// what the types of a browser say.
const here = globalThis as unknown as Record<string, unknown>

// Read before this file puts the DOM over the globals, as the files that test the service find them.
const ofBun = {
  fetch: here.fetch,
  Request: here.Request,
  Response: here.Response,
  Headers: here.Headers,
  hasWindow: 'window' in here,
  hasHistory: 'history' in here,
  hasActFlag: 'IS_REACT_ACT_ENVIRONMENT' in here,
}

describe('the DOM of the tests', () => {
  test('gives the page a window, a document and a history, and `window` is the global object', () => {
    registerDom()
    try {
      expect(here.document).toBeInstanceOf(Object)
      expect(here.window).toBe(globalThis)
      expect(here.self).toBe(globalThis)
      expect((here.document as { defaultView: unknown }).defaultView).toBe(globalThis)
      expect(here.history).toBeInstanceOf(Object)
      expect(typeof (here.history as History).pushState).toBe('function')
      expect(here.IS_REACT_ACT_ENVIRONMENT).toBe(true)
    } finally {
      unregisterDom()
    }
  })

  test('puts back what it found, so that the files that test the service find the fetch, Request and Response of Bun', () => {
    registerDom()
    // Not the ones of Bun while the page is drawn.
    expect(here.fetch).not.toBe(ofBun.fetch)
    expect(here.Response).not.toBe(ofBun.Response)
    unregisterDom()
    expect(here.fetch).toBe(ofBun.fetch)
    expect(here.Request).toBe(ofBun.Request)
    expect(here.Response).toBe(ofBun.Response)
    expect(here.Headers).toBe(ofBun.Headers)
    expect('window' in here).toBe(ofBun.hasWindow)
    expect('history' in here).toBe(ofBun.hasHistory)
    expect('IS_REACT_ACT_ENVIRONMENT' in here).toBe(ofBun.hasActFlag)
  })

  test('keeps one window from one file to the next, so that what the first file read finds the same document', () => {
    registerDom()
    const first = here.document
    unregisterDom()
    registerDom()
    expect(here.document).toBe(first)
    expect((here.document as { defaultView: unknown }).defaultView).toBe(globalThis)
    unregisterDom()
  })

  test('starts the next file from a blank page', () => {
    registerDom()
    ;(here.document as Document).body.innerHTML = '<main>what a test drew</main>'
    unregisterDom()
    registerDom()
    expect((here.document as Document).body.innerHTML).toBe('')
    unregisterDom()
  })
})
