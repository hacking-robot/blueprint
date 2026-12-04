import createClient from 'openapi-fetch'
import type { components, paths } from './api'

/** The address of the service, from `BLUEPRINT_URL`: `http://localhost:3000` for a local stack. */
export function serviceUrl(): string {
  const url = process.env.BLUEPRINT_URL
  if (url === undefined || url === '') {
    throw new Error('Set BLUEPRINT_URL to the address of the service, as http://localhost:3000')
  }
  return url
}

/**
 * A client of the API. Its calls are typed from the OpenAPI document: a path,
 * its parameters and its body are checked before it runs.
 */
export function blueprint() {
  const token = process.env.BLUEPRINT_TOKEN
  if (token === undefined || token === '') {
    throw new Error('Set BLUEPRINT_TOKEN to the token of a service client')
  }
  return createClient<paths>({
    baseUrl: serviceUrl(),
    headers: { Authorization: `Bearer ${token}` },
  })
}

export type Client = ReturnType<typeof blueprint>

/** Every error of the API is a problem details document. This is its shape, as the document gives it. */
export type Problem = components['schemas']['Problem']

/** One line that says what went wrong, and the identifier to quote when reporting it. */
export function explain(problem: Problem): string {
  const said = problem.detail === undefined ? problem.title : `${problem.title}: ${problem.detail}`
  const fields = (problem.errors ?? [])
    .map((issue) => ` [${issue.path}: ${issue.message}]`)
    .join('')
  return `${problem.status} ${said}${fields} [request ${problem.request_id}]`
}
