import type { TestDatabase } from "@/api/tests/security/test-utils";

// Statement triggers name the tables a case wrote, so putting the rows back
// costs what the case changed rather than a scan of the whole schema.
// Within a table only rows that differ are written: the embedded database keeps
// every dead copy in memory. A table without a primary key can hold equal rows,
// which that comparison cannot count, so it is emptied and written whole.
// Rows are compared as text, so the settings that shape text are fixed.
// `replica` keeps triggers and foreign keys out of the restore itself.
const CAPTURE_SEEDED_ROWS = `
  CREATE SCHEMA seeded_rows;
  CREATE TABLE seeded_rows.written (relation regclass PRIMARY KEY);
  CREATE TABLE seeded_rows.sequences AS
    SELECT format('%I.%I', schemaname, sequencename)::regclass AS sequence,
      coalesce(last_value, start_value) AS position,
      last_value IS NOT NULL AS used
    FROM pg_sequences WHERE schemaname = 'public';
  CREATE FUNCTION seeded_rows.note_write() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
    AS $$
    BEGIN
      INSERT INTO seeded_rows.written VALUES (TG_RELID) ON CONFLICT DO NOTHING;
      RETURN NULL;
    END $$;

  CREATE FUNCTION seeded_rows.restore() RETURNS void
    LANGUAGE plpgsql SET session_replication_role = replica
    SET search_path = pg_catalog
    SET extra_float_digits = 3 SET DateStyle = 'ISO, YMD' SET TimeZone = 'UTC'
    AS $$
    DECLARE
      target regclass;
      stored_columns text;
    BEGIN
      FOR target IN SELECT relation FROM seeded_rows.written LOOP
        SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum)
          INTO stored_columns
          FROM pg_attribute
          WHERE attrelid = target AND attnum > 0
            AND NOT attisdropped AND attgenerated = '';
        IF NOT EXISTS (
          SELECT FROM pg_index WHERE indrelid = target AND indisprimary
        ) THEN
          EXECUTE format('DELETE FROM %s', target);
        END IF;
        EXECUTE format(
          'DELETE FROM %s AS now_row WHERE NOT EXISTS (
             SELECT FROM seeded_rows.%I AS seeded_row
             WHERE seeded_row::text = now_row::text)',
          target, 'rows_' || target::oid
        );
        EXECUTE format(
          'INSERT INTO %s (%s) OVERRIDING SYSTEM VALUE
           SELECT %s FROM seeded_rows.%I AS seeded_row WHERE NOT EXISTS (
             SELECT FROM %s AS now_row
             WHERE now_row::text = seeded_row::text)',
          target, stored_columns, stored_columns, 'rows_' || target::oid, target
        );
      END LOOP;
      DELETE FROM seeded_rows.written;
      PERFORM setval(sequence, position, used) FROM seeded_rows.sequences;
    END $$;

  DO $$
  DECLARE
    target regclass;
  BEGIN
    FOR target IN
      SELECT oid FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
    LOOP
      EXECUTE format(
        'CREATE TABLE seeded_rows.%I AS TABLE %s', 'rows_' || target::oid, target
      );
      EXECUTE format(
        'CREATE TRIGGER seeded_rows_note_write
           AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %s
           FOR EACH STATEMENT EXECUTE FUNCTION seeded_rows.note_write()',
        target
      );
    END LOOP;
  END $$;
`;

/**
 * Remembers every row the database holds now, and where its sequences stand.
 * The returned function puts both back after whatever was written since, so
 * cases that share one seeded database each start from it, in any order.
 */
export const captureSeededRows = async ({
  $client: client,
}: Pick<TestDatabase, "$client">): Promise<() => Promise<void>> => {
  await client.exec(CAPTURE_SEEDED_ROWS);
  return async () => {
    await client.exec("SELECT seeded_rows.restore()");
  };
};
