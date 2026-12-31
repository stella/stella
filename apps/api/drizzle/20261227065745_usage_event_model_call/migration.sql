SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Which model served a metered call and the tokens its provider reported.
-- Null on every stored row: those were metered before models were recorded.
-- Nullable columns without a default, so no row is rewritten.
ALTER TABLE "usage_events"
  ADD COLUMN "model_provider" text,
  ADD COLUMN "model_id" text,
  ADD COLUMN "requested_model_id" text,
  ADD COLUMN "input_tokens" integer,
  ADD COLUMN "output_tokens" integer,
  ADD COLUMN "cache_read_tokens" integer,
  ADD COLUMN "cache_write_tokens" integer,
  ADD COLUMN "reasoning_tokens" integer;
