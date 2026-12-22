SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "legal_reader_annotations" ADD COLUMN "pdf_offset_version" text;
