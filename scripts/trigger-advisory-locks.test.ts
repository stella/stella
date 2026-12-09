import { describe, expect, test } from "bun:test";

import { readMigrationLockSources } from "./check-migration-locks";
import {
  exclusiveConstantAdvisoryLocks,
  rowTriggerAdvisoryLockProblems,
} from "./trigger-advisory-locks";

const migration = (name: string, source: string) => ({
  file: `apps/api/drizzle/${name}/migration.sql`,
  source,
});

const lockingFunction = (name: string, call: string) => `
CREATE OR REPLACE FUNCTION public.${name}() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM ${call};
  RETURN NEW;
END;
$$;--> statement-breakpoint`;

describe("exclusiveConstantAdvisoryLocks", () => {
  test.each([
    ["pg_advisory_xact_lock(732104, 1)", true],
    ["pg_try_advisory_xact_lock(hashtext('fold'))", true],
    ["pg_advisory_lock(hashtext('a'), hashtext('b'))", true],
    ["pg_advisory_xact_lock(hashtextextended('a', 0))", true],
    ["pg_advisory_xact_lock_shared(732104, 1)", false],
    ["pg_advisory_xact_lock(19053, lock_key)", false],
    ["pg_advisory_xact_lock(hashtext(NEW.id::text))", false],
  ])("%s -> %p", (call, expected) => {
    expect(exclusiveConstantAdvisoryLocks(`PERFORM ${call};`)).toHaveLength(
      expected ? 1 : 0,
    );
  });
});

describe("rowTriggerAdvisoryLockProblems", () => {
  const rowTrigger = `CREATE TRIGGER guard BEFORE INSERT ON "case_law_decisions"
  FOR EACH ROW EXECUTE FUNCTION public.guard();`;

  test("a row trigger on a high-volume table with a constant exclusive key", () => {
    expect(
      rowTriggerAdvisoryLockProblems([
        migration(
          "20990101000000_guard",
          `${lockingFunction("guard", "pg_advisory_xact_lock(1, 2)")}\n${rowTrigger}`,
        ),
      ]),
    ).toEqual([
      expect.stringContaining(
        "row trigger guard on high-volume table case_law_decisions",
      ),
    ]);
  });

  test("a statement trigger, a shared key and a small table pass", () => {
    expect(
      rowTriggerAdvisoryLockProblems([
        migration(
          "20990101000000_guard",
          `${lockingFunction("guard", "pg_advisory_xact_lock(1, 2)")}
CREATE TRIGGER guard BEFORE INSERT ON "case_law_decisions"
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard();
${lockingFunction("shared_guard", "pg_advisory_xact_lock_shared(1, 2)")}
CREATE TRIGGER shared_guard BEFORE INSERT ON "case_law_decisions"
  FOR EACH ROW EXECUTE FUNCTION public.shared_guard();
CREATE TRIGGER small_guard BEFORE INSERT ON "case_law_sources"
  FOR EACH ROW EXECUTE FUNCTION public.guard();`,
        ),
      ]),
    ).toEqual([]);
  });

  test("a later migration that replaces the function or drops the trigger clears it", () => {
    const first = migration(
      "20990101000000_guard",
      `${lockingFunction("guard", "pg_advisory_xact_lock(1, 2)")}\n${rowTrigger}`,
    );
    expect(
      rowTriggerAdvisoryLockProblems([
        first,
        migration(
          "20990102000000_guard_shared",
          lockingFunction("guard", "pg_advisory_xact_lock_shared(1, 2)"),
        ),
      ]),
    ).toEqual([]);
    expect(
      rowTriggerAdvisoryLockProblems([
        first,
        migration(
          "20990102000000_guard_dropped",
          `DROP TRIGGER IF EXISTS guard ON "case_law_decisions";`,
        ),
      ]),
    ).toEqual([]);
  });

  test("quoted schemas, pg_catalog hashes and comments", () => {
    expect(
      rowTriggerAdvisoryLockProblems([
        migration(
          "20990101000000_guard",
          `${lockingFunction("guard", "pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('k'))")}
-- DROP TRIGGER guard ON "public"."case_law_decisions";
/* DROP TRIGGER guard ON case_law_decisions; */
CREATE TRIGGER guard BEFORE INSERT ON "public"."case_law_decisions"
  FOR EACH ROW EXECUTE FUNCTION "public"."guard"();`,
        ),
      ]),
    ).toHaveLength(1);
    expect(
      rowTriggerAdvisoryLockProblems([
        migration(
          "20990101000000_guard",
          `${lockingFunction("guard", "pg_advisory_xact_lock_shared(1, 2)")}
CREATE OR REPLACE FUNCTION public.guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- PERFORM pg_advisory_xact_lock(1, 2);
  RETURN NEW;
END;
$$;
${rowTrigger}`,
        ),
      ]),
    ).toEqual([]);
  });

  test("dynamic SQL inside a function body is not a statement", () => {
    expect(
      rowTriggerAdvisoryLockProblems([
        migration(
          "20990101000000_guard",
          `${lockingFunction("guard", "pg_advisory_xact_lock(1, 2)")}\n${rowTrigger}
CREATE FUNCTION public.installer() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'DROP TRIGGER guard ON case_law_decisions';
END;
$$;`,
        ),
      ]),
    ).toHaveLength(1);
  });

  // Real sampled hit: the per-row retired-UUID guard the shared statement
  // trigger replaced.
  test("the repository's migrations pass, and without the shared guard the per-row lock is the hit", () => {
    const sources = readMigrationLockSources();
    expect(rowTriggerAdvisoryLockProblems(sources)).toEqual([]);
    expect(
      rowTriggerAdvisoryLockProblems(
        sources.filter(
          ({ file }) => !file.includes("_case_law_decision_uuid_guard_shared/"),
        ),
      ),
    ).toEqual([
      expect.stringContaining(
        "row trigger case_law_decision_reject_retired_uuid on high-volume table case_law_decisions takes pg_advisory_xact_lock(732104, 1)",
      ),
    ]);
  });
});
