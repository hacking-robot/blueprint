import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { registerDom } from './helpers/dom'
import { itemNamed, itemsOfMenu, leaveMenu, openMenu } from './helpers/menus'
import { takeThePageDown } from './helpers/services'

// The helpers of the menus of Mantine (helpers/menus.ts), held to what they say
// when what they wait for does not come, and to what they give when it does.
registerDom()
const { cleanup, render } = await import('@testing-library/react')

afterAll(takeThePageDown)
afterEach(cleanup)

/** A menu as Mantine leaves it in the DOM of the tests: a button that says it is open, and the items it controls. */
function menuOf(items: string[]) {
  const view = render(
    <>
      <button type="button" aria-expanded="true" aria-controls="the-menu">
        Pick
      </button>
      <div id="the-menu">
        {items.map((item) => (
          <div key={item} role="menuitem" tabIndex={-1}>
            {item}
          </div>
        ))}
      </div>
    </>,
  )
  return view.getByText('Pick')
}

/** An item as Mantine writes one: a line with the text of the item. */
function itemOf(text: string) {
  const element = document.createElement('div')
  element.setAttribute('role', 'menuitem')
  element.textContent = text
  return element
}

describe('the helpers of the menus of Mantine', () => {
  test('give the items of the menu a button controls, once at least as many as waited for are there', async () => {
    const trigger = menuOf(['a', 'b', 'c'])
    expect((await itemsOfMenu(trigger, 2)).map((item) => item.textContent)).toEqual(['a', 'b', 'c'])
  })
  test('say how many items a menu shows, when fewer were waited for', async () => {
    const trigger = menuOf(['a', 'b'])
    await expect(itemsOfMenu(trigger, 3)).rejects.toThrow(
      'the menu of "Pick" shows 2 item(s), not 3',
    )
  })
  test('open a menu that is closed, and say nothing of one that is open', async () => {
    const view = render(
      <button
        type="button"
        aria-expanded="false"
        onClick={(event) => event.currentTarget.setAttribute('aria-expanded', 'true')}
      >
        Pick
      </button>,
    )
    const trigger = view.getByText('Pick')
    await openMenu(trigger, 0)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // Opened already: the helper waits for it to be closed, and says nothing until it is.
    await expect(openMenu(trigger, 0)).rejects.toThrow()
  })
  test('do not end while a menu stays open', async () => {
    menuOf(['a'])
    await expect(leaveMenu()).rejects.toThrow()
  })
  test('name an item that is not there, and say which are', () => {
    expect(() => itemNamed([itemOf('Open'), itemOf('Pin')], 'Reset')).toThrow(
      'no item is named Reset: Open | Pin',
    )
  })
  test('give the item whose text is the name, with its spaces as one', () => {
    const open = itemOf('Open')
    const pin = itemOf('  Pin   on Home ')
    expect(itemNamed([open, pin], 'Pin on Home')).toBe(pin)
  })
})
