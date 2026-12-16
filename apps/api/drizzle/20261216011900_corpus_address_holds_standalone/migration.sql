-- requires: 20261216001656_corpus_address_holds
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Standalone corpus objects are held while they are removed, as packs are.
-- The check takes the two whole key forms and nothing else. The table holds
-- only removals in progress, so validating it reads a handful of rows.
-- stella-migration-safety: reviewed drop-constraint - Drops only the address check replaced below in the same transaction by a wider one; no row data or unrelated constraints are changed.
ALTER TABLE "corpus_address_holds"
  DROP CONSTRAINT "corpus_address_holds_address_is_pack";--> statement-breakpoint
ALTER TABLE "corpus_address_holds"
  -- squawk-ignore constraint-missing-not-valid -- validated over the few removals in progress within the five-second statement timeout
  ADD CONSTRAINT "corpus_address_holds_address_is_object"
    CHECK ("address" ~ '^legal-corpus/packs/jurisdiction=[^/]+/[0-9a-f]{64}[.]stlpack$' OR "address" ~ '^legal-corpus/documents/jurisdiction=[^/]+/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{64}/(text|sections[.]json|ast[.]json)[.]zst$');--> statement-breakpoint
-- Removals are finished oldest first.
-- squawk-ignore require-concurrent-index-creation -- built over the few removals in progress within the five-second statement timeout
CREATE INDEX "corpus_address_holds_attempted_idx"
  ON "corpus_address_holds" ("attempted_at");
