-- The queue gets its worker (R1.9; architecture.md, D-11 and section 9.3).
-- A job says when it was put on the queue and when it ended, and the jobs of
-- one document can be listed.
ALTER TABLE "jobs" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- The jobs that exist were never taken, since no worker existed before: the moment each may run is the moment it was queued.
UPDATE "jobs" SET "created_at" = "run_at";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "jobs_document_idx" ON "jobs" USING btree (("payload"->>'document_id'));
