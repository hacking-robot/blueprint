import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { registerDom, unregisterDom } from './helpers/dom'

// The DOM, then what reads the window.
registerDom()
const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { MantineProvider } = await import('@mantine/core')
const { ErrorPanel } = await import('../src/components/ErrorPanel')
const { ApiProblemError, ApiProtocolError, ApiRedirectedError, ApiUnreachableError } = await import(
  '../src/api/problems'
)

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

  test('names an API that did not answer in words, as the sign-in page does, with no request id', () => {
    // Nothing answered, so there is no request to match to a log. Until the review the title was the name of the
    // class of the error.
    const unreachable = new ApiUnreachableError(ORIGIN)
    draw(unreachable, () => {})
    expect(screen.getByText('The API could not be reached')).toBeTruthy()
    expect(screen.getByText(unreachable.message)).toBeTruthy()
    expect(screen.queryByText('ApiUnreachableError')).toBeNull()
    expect(screen.queryByText(/Request id:/)).toBeNull()
  })

  test('names an answer that is not what the document says in words', () => {
    const odd = new ApiProtocolError(200, 'the answer is not a principal')
    draw(odd, () => {})
    expect(screen.getByText('Blueprint could not read what the API answered')).toBeTruthy()
    expect(screen.getByText(odd.message)).toBeTruthy()
    expect(screen.queryByText('ApiProtocolError')).toBeNull()
  })

  test('names an API that sent the call elsewhere in words, with no request id', () => {
    // The browser gives nothing of that answer to read: no status, no header and no body. Until the third review it
    // was shown as a refusal, "The API refused the request".
    const redirected = new ApiRedirectedError(ORIGIN)
    draw(redirected, () => {})
    expect(screen.getByText('The API sent the call elsewhere')).toBeTruthy()
    expect(screen.getByText(redirected.message)).toBeTruthy()
    expect(screen.queryByText('ApiRedirectedError')).toBeNull()
    expect(screen.queryByText('The API refused the request')).toBeNull()
    expect(screen.queryByText(/Request id:/)).toBeNull()
  })

  test('does not say a refusal twice: with no detail, the title is all the API said', () => {
    // The message of the error is its detail, or its title when there is none: shown under the same title, it read
    // as the same line twice.
    const bare = new ApiProblemError({
      type: 'about:blank',
      title: 'The API refused the request',
      status: 503,
    })
    draw(bare, () => {})
    expect(screen.getAllByText('The API refused the request')).toHaveLength(1)
  })

  test('names a fault of the page by the name of its error', () => {
    const fault = new TypeError('x is not a function')
    draw(fault, () => {})
    expect(screen.getByText('TypeError')).toBeTruthy()
    expect(screen.getByText('x is not a function')).toBeTruthy()
  })

  test('shows what was thrown and is no error, under a title that says so', () => {
    draw('a string thrown', () => {})
    expect(screen.getByText('Something went wrong')).toBeTruthy()
    expect(screen.getByText('a string thrown')).toBeTruthy()
  })
})
