SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A bulk load's progress through each shard of the offline transform's
-- output: opened with the digest of the shard manifest it read, and moved
-- only in each chunk's own transaction, so a resumed load starts where the
-- last committed chunk ended. Written by ingestion only.
CREATE TABLE "case_law_bulk_load_shards" (
  "source_id" uuid NOT NULL,
  "run_id" varchar(64) NOT NULL,
  "shard_id" varchar(64) NOT NULL,
  "extract" varchar(128) NOT NULL,
  "part" varchar(64) NOT NULL,
  "manifest_sha256" varchar(64) NOT NULL,
  "decisions" integer NOT NULL,
  "quarantined" integer NOT NULL,
  "next_record" integer DEFAULT 0 NOT NULL,
  "inserted" integer DEFAULT 0 NOT NULL,
  "excepted" integer DEFAULT 0 NOT NULL,
  "loaded_at" timestamptz,
  "objects_marked_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_bulk_load_shards_pk"
    PRIMARY KEY ("source_id", "run_id", "shard_id"),
  CONSTRAINT "case_law_bulk_load_shards_source_fk"
    FOREIGN KEY ("source_id") REFERENCES "case_law_sources"("id") ON DELETE RESTRICT,
  CONSTRAINT "case_law_bulk_load_shards_counts" CHECK (
    "decisions" >= 0 AND "quarantined" >= 0
    AND "next_record" BETWEEN 0 AND "decisions"
    AND "inserted" >= 0 AND "excepted" >= 0
    AND "inserted" + "excepted" = "next_record"
  ),
  CONSTRAINT "case_law_bulk_load_shards_loaded" CHECK (
    ("loaded_at" IS NOT NULL) = ("next_record" = "decisions")
  ),
  CONSTRAINT "case_law_bulk_load_shards_marked" CHECK (
    "objects_marked_at" IS NULL OR "loaded_at" IS NOT NULL
  )
);--> statement-breakpoint

CREATE INDEX "case_law_bulk_load_shards_part_idx"
  ON "case_law_bulk_load_shards" ("source_id", "extract", "part");--> statement-breakpoint

-- The records of a loaded shard that did not become a row, kept for the
-- online path: the publisher document, why, and the line it was read from.
CREATE TABLE "case_law_bulk_load_exceptions" (
  "source_id" uuid NOT NULL,
  "run_id" varchar(64) NOT NULL,
  "shard_id" varchar(64) NOT NULL,
  "line_file" varchar(16) NOT NULL,
  "line" integer NOT NULL,
  "source_document_id" varchar(256),
  "kind" varchar(32) NOT NULL,
  "quarantine_stage" varchar(16),
  "quarantine_reason" text,
  "quarantine_message" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_bulk_load_exceptions_pk"
    PRIMARY KEY ("source_id", "run_id", "shard_id", "line_file", "line"),
  CONSTRAINT "case_law_bulk_load_exceptions_shard_fk"
    FOREIGN KEY ("source_id", "run_id", "shard_id")
    REFERENCES "case_law_bulk_load_shards"("source_id", "run_id", "shard_id") ON DELETE RESTRICT,
  CONSTRAINT "case_law_bulk_load_exceptions_kind_values" CHECK (
    "kind" IN ('stored', 'redacted', 'identity-reserved', 'identity-retired', 'identity-legacy', 'slugs-exhausted', 'row-exists', 'identity-held', 'reservation-lapsed', 'quarantined')
  ),
  CONSTRAINT "case_law_bulk_load_exceptions_line_file_values" CHECK (
    "line_file" IN ('decisions', 'quarantine')
  ),
  CONSTRAINT "case_law_bulk_load_exceptions_line" CHECK ("line" >= 0),
  CONSTRAINT "case_law_bulk_load_exceptions_quarantine_shape" CHECK (
    CASE WHEN "line_file" = 'quarantine'
    THEN "kind" = 'quarantined' AND "quarantine_stage" IS NOT NULL AND "quarantine_reason" IS NOT NULL AND "quarantine_message" IS NOT NULL
    ELSE "kind" <> 'quarantined' AND "source_document_id" IS NOT NULL AND "quarantine_stage" IS NULL AND "quarantine_reason" IS NULL AND "quarantine_message" IS NULL
    END
  )
);--> statement-breakpoint

CREATE INDEX "case_law_bulk_load_exceptions_document_idx"
  ON "case_law_bulk_load_exceptions" ("source_id", "source_document_id");--> statement-breakpoint

ALTER TABLE "case_law_bulk_load_shards" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_shards" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_bulk_load_shards"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_bulk_load_shards" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_bulk_load_shards" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "case_law_bulk_load_shards" TO stella_ingestion;--> statement-breakpoint

ALTER TABLE "case_law_bulk_load_exceptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_exceptions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_bulk_load_exceptions"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_bulk_load_exceptions" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_bulk_load_exceptions" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "case_law_bulk_load_exceptions" TO stella_ingestion;
