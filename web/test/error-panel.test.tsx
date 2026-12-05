import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { registerDom, unregisterDom } from './helpers/dom'

// The DOM, then what reads the window.
registerDom()
const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { MantineProvider } = await import('@mantine/core')
const { ErrorPanel } = await import('../src/components/ErrorPanel')
const { ApiProblemError, ApiUnreachableError } = await import('../src/api/problems')

afterEach(cleanup)
afterAll(unregisterDom)

const ORIGIN = 'https://api.example'

/** Draws the panel as the portal draws a component: in its provider of Mantine. */
const draw = (error: unknown, onRetry: () => void) =>
  render(
    <MantineProvider>
      <ErrorPanel error={error} onRetry={onRetry} />
    </MantineProvider>,
  )

describe('the panel of an error', () => {
  test('names a refusal of the API, shows the request id to report, and tries again', () => {
    const tries = { count: 0 }
    const refusal = new ApiProblemError(
      {
        type: 'about:blank',
        title: 'Not allowed',
        status: 403,
        detail: 'This document is not yours to read.',
      },
      { requestId: 'req-403' },
    )
    draw(refusal, () => {
      tries.count += 1
    })
    expect(screen.getByText('Not allowed')).toBeTruthy()
    expect(screen.getByText('This document is not yours to read.')).toBeTruthy()
    expect(screen.getByText('req-403')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(tries.count).toBe(1)
  })

  test('names an API that did not answer by the name of its error, with no request id', () => {
    // Nothing answered, so there is no request to match to a log.
    const unreachable = new ApiUnreachableError(ORIGIN)
    draw(unreachable, () => {})
    expect(screen.getByText('ApiUnreachableError')).toBeTruthy()
    expect(screen.getByText(unreachable.message)).toBeTruthy()
    expect(screen.queryByText(/Request id:/)).toBeNull()
  })

  test('shows what was thrown and is no error, under a title that says so', () => {
    draw('a string thrown', () => {})
    expect(screen.getByText('Something went wrong')).toBeTruthy()
    expect(screen.getByText('a string thrown')).toBeTruthy()
  })
})
