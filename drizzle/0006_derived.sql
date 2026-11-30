CREATE TABLE "document_chunks" (
	"id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ord" integer NOT NULL,
	"section_ord" integer,
	"heading_path" text NOT NULL,
	"text" text NOT NULL,
	"token_count" integer NOT NULL,
	"source" text NOT NULL,
	"search_vector" "tsvector" NOT NULL,
	CONSTRAINT "document_chunks_document_id_ord_pk" PRIMARY KEY("document_id","ord")
);
--> statement-breakpoint
CREATE TABLE "document_links" (
	"document_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ord" integer NOT NULL,
	"kind" text NOT NULL,
	"raw_target" text NOT NULL,
	"target" text NOT NULL,
	"target_kind" text NOT NULL,
	"fragment" text,
	"resolved_document_id" uuid,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"line" integer NOT NULL,
	"column" integer NOT NULL,
	CONSTRAINT "document_links_document_id_ord_pk" PRIMARY KEY("document_id","ord")
);
--> statement-breakpoint
CREATE TABLE "document_sections" (
	"document_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ord" integer NOT NULL,
	"depth" integer NOT NULL,
	"heading_text" text NOT NULL,
	"slug" text NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	CONSTRAINT "document_sections_document_id_ord_pk" PRIMARY KEY("document_id","ord")
);
--> statement-breakpoint
ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_links" ADD CONSTRAINT "document_links_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_links" ADD CONSTRAINT "document_links_resolved_document_id_documents_id_fk" FOREIGN KEY ("resolved_document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_sections" ADD CONSTRAINT "document_sections_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_chunks_id_key" ON "document_chunks" USING btree ("id");--> statement-breakpoint
CREATE INDEX "document_chunks_search_idx" ON "document_chunks" USING gin ("search_vector");