import { notFound } from '@tanstack/react-router'
import { ApiProblemError } from './api/problems'

/**
 * A read the API refused with 404: there is no page for what was asked
 * (ui.md, section 8), which the router shows as its own page, with a way
 * back. Every other refusal is thrown on, to the error boundary of the root.
 */
export async function orNotFound<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof ApiProblemError && error.status === 404) throw notFound()
    throw error
  }
}
