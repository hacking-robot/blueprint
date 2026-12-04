import { Hono } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import { z } from 'zod'
import type { AppEnv } from '../domain/http'
import { jobListSchema, jobSchema, listJobsQueryShowing } from '../domain/jobs'
import { problems } from '../domain/problems'
import type { JobService } from '../services/job/service'
import { requireScope } from './auth'
import {
  anyCredentials,
  authenticationProblemsFor,
  badUuidProblem,
  EXAMPLES,
  jsonContent,
  notFoundProblem,
  problemExamples,
  problemResponseDocument,
  requestExample,
  serverProblems,
} from './openapi'
import { onInvalid, sentOnce } from './validation'

const listQuery = listJobsQueryShowing(EXAMPLES.jobList.request)

// The examples of the parameters travel with their schemas, which become the parameters' `schema` in the reference.
const jobIdParameter = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.job.id),
})

const deadJobIdParameter = z.object({
  id: requestExample(z.string().uuid('must be a UUID'), EXAMPLES.deadJob.id),
})

/**
 * The jobs of the queue for administrators (architecture.md, section 9.3):
 * the dead-letter state of FR-I1, and the way out of it. Reading them and
 * putting one back on the queue is administration: a human account may, a
 * service client needs the admin scope.
 */
export function jobRoutes(deps: { jobs: JobService }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()
  const administration = requireScope('admin')

  routes.get(
    '/v1/jobs',
    describeRoute({
      summary: 'List jobs',
      description:
        'The jobs of the queue, the most recently created first: those that wait, those a worker holds, those that are done and those that are dead. Send status=dead to find the jobs nobody could finish, each with the error of its last attempt, and document_id to see what became of the indexing of one document. A service client needs the admin scope to call this.',
      tags: ['Operations'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'A page of jobs.',
          content: jsonContent(jobListSchema, EXAMPLES.jobList.answer),
        },
        400: problemResponseDocument(
          400,
          'The query does not match the schema, a parameter was sent more than once, or the cursor is not one this service gave.',
        ),
        ...authenticationProblemsFor('admin'),
        ...serverProblems,
      },
    }),
    administration,
    // Read from the URL before the query is validated: a parameter sent twice is refused in so many words.
    sentOnce([]),
    validator('query', listQuery, onInvalid('query')),
    async (c) => {
      // The query names the document as the API spells it; the service as its code does.
      const { status, document_id, limit, cursor } = c.req.valid('query')
      const page = await deps.jobs.list({ status, documentId: document_id, limit, cursor })
      return c.json(page)
    },
  )

  routes.get(
    '/v1/jobs/:id',
    describeRoute({
      summary: 'Read a job',
      description:
        'One job: its state, how many attempts were made, when a worker may take it, which worker holds it, and why its last attempt failed. A service client needs the admin scope to call this.',
      tags: ['Operations'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The job.',
          content: jsonContent(jobSchema, EXAMPLES.job),
        },
        400: badUuidProblem(),
        404: notFoundProblem('job', 'No job has this identifier.'),
        ...authenticationProblemsFor('admin'),
        ...serverProblems,
      },
    }),
    administration,
    validator('param', jobIdParameter, onInvalid('param')),
    async (c) => {
      const job = await deps.jobs.get(c.req.valid('param').id)
      if (job === undefined) throw problems.notFound('job')
      return c.json(job)
    },
  )

  routes.post(
    '/v1/jobs/:id/retry',
    describeRoute({
      summary: 'Put a dead job back on the queue',
      description:
        'Makes a dead job pending again: a worker takes it as soon as one is free, its attempts are counted from the start, and its document waits for the indexer again. Read last_error first, and fix what made the attempts fail, since the job is dead again after five more. Only a dead job is put back: one that waits, runs or is done answers 409. The retry is recorded in the audit log as job.retried. The request has no body. A service client needs the admin scope to call this.',
      tags: ['Operations'],
      security: anyCredentials,
      responses: {
        200: {
          description: 'The job, waiting for a worker again.',
          content: jsonContent(jobSchema, EXAMPLES.jobRetried),
        },
        400: badUuidProblem(),
        404: notFoundProblem('job', 'No job has this identifier.'),
        409: problemResponseDocument(409, 'The job is not dead.', {
          example: { ...problemExamples.jobNotDead },
        }),
        ...authenticationProblemsFor('admin'),
        ...serverProblems,
      },
    }),
    administration,
    validator('param', deadJobIdParameter, onInvalid('param')),
    async (c) => {
      const retried = await deps.jobs.retry(
        c.req.valid('param').id,
        c.get('principal'),
        c.get('requestId'),
      )
      if (retried === undefined) throw problems.notFound('job')
      if (retried === 'not-dead') {
        throw problems.conflict(
          'The job is not dead. Only a dead job is put back on the queue: one that waits is taken by a worker, one that runs is being worked on, and one that is done has nothing left to do',
        )
      }
      return c.json(retried)
    },
  )

  return routes
}
