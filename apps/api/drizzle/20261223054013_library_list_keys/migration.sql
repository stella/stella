SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Keys the library sorts its books by and an import finds them by. They are
-- columns because under row security an index answers only a comparison of a
-- plain column. Adding a stored generated column rewrites its table; both hold
-- one short row per book or edition of an organization's own library.
-- squawk-ignore adding-field-with-default
ALTER TABLE "library_works" ADD COLUMN "title_key" text GENERATED ALWAYS AS (left(btrim(regexp_replace(search_fold("title"), '[[:space:][:punct:]]+', '-', 'g'), '-'), 80)) STORED NOT NULL;--> statement-breakpoint
-- squawk-ignore adding-field-with-default
ALTER TABLE "library_editions" ADD COLUMN "isbn_key" text GENERATED ALWAYS AS (upper(regexp_replace("isbn", '[-[:space:]]', '', 'g'))) STORED;

-- The indexes are declared in src/db/schema/library.ts and built concurrently
-- after deploy by src/db/online-migration-entries/indexes-library-list.ts.
