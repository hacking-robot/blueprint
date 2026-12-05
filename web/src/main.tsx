import '@mantine/core/styles.css'
import './styles/global.css'
import { preparePortal, start } from './start'

/** Draws the portal, or says why it could not: a page is never left blank (ui.md, section 8). */
async function main(): Promise<void> {
  const root = document.getElementById('root')
  if (root === null) throw new Error('There is no element #root to draw the portal in.')
  try {
    start(root, await preparePortal())
  } catch (error) {
    console.error(error)
    const message = error instanceof Error ? error.message : String(error)
    root.textContent = `Blueprint could not start: ${message}`
  }
}

void main()
