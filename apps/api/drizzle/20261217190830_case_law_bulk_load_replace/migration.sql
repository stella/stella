-- requires: 20261212231600_case_law_bulk_load_field_overlong
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A bulk load may replace the content of decisions already stored. Its shard
-- names what it writes and counts the replaced and the unchanged decisions.
ALTER TABLE "case_law_bulk_load_shards" ADD COLUMN "writes" varchar(16) DEFAULT 'insert' NOT NULL;--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_shards" ADD COLUMN "replaced" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_shards" ADD COLUMN "unchanged" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that adds two counts, zero in every existing row. A failed migration rolls back both statements.
ALTER TABLE "case_law_bulk_load_shards" DROP CONSTRAINT "case_law_bulk_load_shards_counts";--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_shards" ADD CONSTRAINT "case_law_bulk_load_shards_counts" CHECK ("decisions" >= 0 AND "quarantined" >= 0
        AND "next_record" BETWEEN 0 AND "decisions"
        AND "inserted" >= 0 AND "replaced" >= 0
        AND "unchanged" >= 0 AND "excepted" >= 0
        AND "inserted" + "replaced" + "unchanged" + "excepted" = "next_record") NOT VALID;--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_shards" ADD CONSTRAINT "case_law_bulk_load_shards_writes" CHECK (("writes" = 'insert' AND "replaced" = 0 AND "unchanged" = 0)
        OR ("writes" = 'replace' AND "inserted" = 0)) NOT VALID;--> statement-breakpoint

-- The shard an upload was reserved for, so that its load takes the reservation
-- over when it resumes. Null for every existing reservation.
ALTER TABLE "case_law_corpus_upload_intents" ADD COLUMN "reserved_for" varchar(256);--> statement-breakpoint

-- What a replace load leaves as it is gets exception kinds of its own. No
-- existing exception has them, so the widened check holds for every row.
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing kind and adds six. A failed migration rolls back both statements.
ALTER TABLE "case_law_bulk_load_exceptions" DROP CONSTRAINT "case_law_bulk_load_exceptions_kind_values";--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_exceptions" ADD CONSTRAINT "case_law_bulk_load_exceptions_kind_values" CHECK ("kind" IN ('stored', 'redacted', 'identity-reserved', 'identity-retired', 'identity-legacy', 'slugs-exhausted', 'field-overlong', 'row-exists', 'identity-held', 'quarantined', 'not-stored', 'withdrawn', 'newer-stored', 'upload-pending', 'stored-unreadable', 'upload-refused')) NOT VALID;
