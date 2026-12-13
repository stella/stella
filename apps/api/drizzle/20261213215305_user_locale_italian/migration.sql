SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Admit Italian, now a UI locale. The schema builds this CHECK from
-- UI_LOCALES, so the constraint the database enforces widens with it. The
-- replacement lists every earlier locale, so no stored row is refused; it is
-- re-added NOT VALID, and the online phase validates it as it did for
-- 20261118090100_user_locale.
-- stella-migration-safety: reviewed drop-constraint - Drops only the locale check immediately replaced below in the same transaction with a superset of its values; no row data or unrelated constraints are changed.
ALTER TABLE "user"
  DROP CONSTRAINT "user_locale_supported_check";--> statement-breakpoint

ALTER TABLE "user"
  ADD CONSTRAINT "user_locale_supported_check" CHECK (
    "locale" IN ('en', 'ar', 'cs', 'de', 'es', 'et', 'fr', 'hu', 'it', 'lt', 'lv', 'pl', 'pt-BR', 'sk')
  ) NOT VALID;
