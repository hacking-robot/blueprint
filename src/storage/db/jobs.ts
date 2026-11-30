import { newId } from '../../domain/ids'
import type { Executor } from './index'
import { jobs } from './schema'

/** The jobs the service puts on the queue. A document's indexing job carries the revision to index. */
export type JobType = 'index'
export type JobPayload = { document_id: string; revision: number }

/**
 * Puts a job on the queue, to be taken as soon as a worker is free (D-11).
 * Called inside the transaction of the write that needs the work, so that
 * the two are committed together or not at all. Answers the id of the job.
 */
export async function enqueue(
  db: Executor,
  job: { type: JobType; payload: JobPayload },
): Promise<string> {
  const id = newId()
  await db.insert(jobs).values({ id, type: job.type, payload: job.payload })
  return id
}
