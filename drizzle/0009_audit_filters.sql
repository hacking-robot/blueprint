-- The query of the audit log filters by actor and by action (R1.13; architecture.md, section 9.8).
-- Each index leads with what a filter names and goes on with the time, so that a page is read from it in the order of the list.
-- Until then a query for a rare actor, or a rare action, read the whole table.
CREATE INDEX "audit_events_actor_idx" ON "audit_events" USING btree ("actor","ts");--> statement-breakpoint
CREATE INDEX "audit_events_action_idx" ON "audit_events" USING btree ("action","ts");