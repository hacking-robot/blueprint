/**
 * The items of a menu of Mantine in the DOM of the tests.
 *
 * A menu there opens, and at once shows nothing to the testing library: its
 * dropdown keeps `display: none` as an inline style while the button says it
 * is open (measured on 2026-12-06, with Mantine 9.8.3 and happy-dom 21.0.4,
 * after a click as after a pointer down and a click). A query by role finds
 * its items in the first instant alone. The items are in the DOM and answer a
 * click: they are read from the dropdown of the button that opened them.
 */

import { expect } from 'bun:test'

/** The items of the menu a button controls, once at least `count` are drawn. */
export async function itemsOfMenu(trigger: HTMLElement, count: number): Promise<HTMLElement[]> {
  const { waitFor } = await import('@testing-library/react')
  return waitFor(() => {
    // Mantine names the dropdown of a button in `aria-controls`.
    const id = trigger.getAttribute('aria-controls')
    const dropdown = id === null ? null : document.getElementById(id)
    const items =
      dropdown === null ? [] : [...dropdown.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    if (items.length < count) {
      throw new Error(
        `the menu of "${trigger.getAttribute('aria-label') ?? trigger.textContent}" shows ${items.length} item(s), not ${count}`,
      )
    }
    return items
  })
}

/** Opens the menu of a button, once it is closed, and gives its items. */
export async function openMenu(trigger: HTMLElement, count: number): Promise<HTMLElement[]> {
  const { fireEvent, waitFor } = await import('@testing-library/react')
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).not.toBe('true'))
  fireEvent.click(trigger)
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('true'))
  return itemsOfMenu(trigger, count)
}

/**
 * Presses the pointer down away from the menu, as a person does who goes on
 * to something else: Mantine closes a menu on a pointer down outside it, and
 * the click of the testing library is none (measured on 2026-12-06).
 */
export async function leaveMenu(): Promise<void> {
  const { fireEvent, waitFor } = await import('@testing-library/react')
  fireEvent.mouseDown(document.body)
  await waitFor(() =>
    expect(document.querySelector('button[aria-expanded="true"][aria-controls]')).toBeNull(),
  )
}

/** The item of a menu whose text is `name`, with its spaces as one. */
export function itemNamed(items: readonly HTMLElement[], name: string): HTMLElement {
  const item = items.find((one) => one.textContent?.replaceAll(/\s+/g, ' ').trim() === name)
  if (item === undefined) {
    throw new Error(`no item is named ${name}: ${items.map((one) => one.textContent).join(' | ')}`)
  }
  return item
}
