-- The listing (R1.7; architecture.md, section 5.1). A document takes its
-- milestone from its header as a column, like the other fields a list filters
-- on, and the indexes serve the listing and the folders.
ALTER TABLE "documents" ADD COLUMN "milestone" text;--> statement-breakpoint
-- The documents that exist take it from the header they hold, as every write copies it from now on.
UPDATE "documents" SET "milestone" = "header"->>'milestone';--> statement-breakpoint
CREATE INDEX "documents_path_idx" ON "documents" USING btree ("path" collate "C","id");--> statement-breakpoint
CREATE INDEX "documents_updated_idx" ON "documents" USING btree ("updated_at","id");--> statement-breakpoint
CREATE INDEX "documents_collection_updated_idx" ON "documents" USING btree ("collection_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "documents_tags_idx" ON "documents" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "documents_owners_idx" ON "documents" USING gin ("owners");--> statement-breakpoint
CREATE INDEX "documents_labels_idx" ON "documents" USING gin ("labels" jsonb_path_ops);
