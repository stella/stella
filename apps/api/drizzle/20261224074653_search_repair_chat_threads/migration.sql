SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A chat records that its search documents are behind it the way documents,
-- contacts and matters do. The check is replaced in one statement and only
-- admits one value more, so every stored row satisfies it. It is validated
-- online after deployment (search-repair-kind-constraint-validation.ts).
-- stella-migration-safety: reviewed drop-constraint - drops only this check by name and re-adds it with `chat-thread` added in the same statement; no row data is touched. Rollback is the same statement without it, once no row holds that value. A rollback of the application alone deletes the rows of kind `chat-thread` with it: the version before has no repair for that kind.
ALTER TABLE "search_projection_repair_queue"
  DROP CONSTRAINT IF EXISTS "search_projection_repair_kind_values_check",
  ADD CONSTRAINT "search_projection_repair_kind_values_check" CHECK ("search_projection_repair_queue"."kind" IN ('chat-thread', 'contact', 'entity', 'workspace')) NOT VALID;
