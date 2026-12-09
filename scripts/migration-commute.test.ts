import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  commuteRefusal,
  findMigrationOrderViolations,
  MIGRATION_STAMP_CUTOFFS,
  migrationReach,
} from "./migration-commute";

const DRIZZLE = path.resolve(import.meta.dir, "../apps/api/drizzle");

const refusal = (earlier: string, later: string) =>
  commuteRefusal({
    earlier: migrationReach(earlier),
    later: migrationReach(later),
    laterName: "20990101000001_later",
  });

describe("the reader follows each statement shape it models", () => {
  test.each([
    [
      "timeout settings",
      "SET LOCAL lock_timeout = '1s';\nRESET statement_timeout;",
    ],
    [
      "a table with column and table constraints",
      'CREATE TABLE "x" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL, "n" varchar(32)[] NOT NULL DEFAULT \'{a}\'::varchar(32)[], "u" int REFERENCES "u" ("id") ON DELETE CASCADE, CONSTRAINT "x_n_check" CHECK (cardinality("n") <= 3));',
    ],
    [
      "an index with a method, expressions and a predicate",
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "x_u_idx" ON "x" USING btree ("u", lower("n"::text)) WHERE "u" IS NOT NULL;',
    ],
    [
      "added columns",
      'ALTER TABLE "x" ADD COLUMN IF NOT EXISTS "c" smallint DEFAULT 0 NOT NULL, ADD COLUMN "d" text;',
    ],
    [
      "an added check over an array literal",
      'ALTER TABLE "x" ADD CONSTRAINT "x_c" CHECK ("c" >= 0 AND "d" <@ ARRAY[\'a\', \'b\']::text[] AND ("d" IS NULL OR "d" IN (\'a\'))) NOT VALID;',
    ],
    [
      "defaults, NOT NULL and row security",
      'ALTER TABLE "x" ALTER COLUMN "d" SET DEFAULT \'a\', ALTER COLUMN "c" DROP NOT NULL;\nALTER TABLE "x" ENABLE ROW LEVEL SECURITY;\nALTER TABLE "x" FORCE ROW LEVEL SECURITY;',
    ],
    [
      "a dropped and a renamed constraint",
      'ALTER TABLE "x" DROP CONSTRAINT IF EXISTS "x_old";\nALTER TABLE "x" RENAME CONSTRAINT "x_a" TO "x_b";',
    ],
    [
      "a policy whose expressions run later",
      'CREATE POLICY "p" ON "x" AS RESTRICTIVE FOR SELECT TO stella USING (org_id = app.current_org() AND EXISTS (SELECT 1 FROM members m WHERE m.x = x.id)) WITH CHECK (true);',
    ],
    [
      "grants and revokes",
      'REVOKE ALL ON TABLE "x" FROM PUBLIC;\nGRANT SELECT, INSERT, UPDATE (d) ON TABLE "x" TO stella;\nGRANT EXECUTE ON FUNCTION f(text) TO stella;',
    ],
    ["a column comment", 'COMMENT ON COLUMN "x"."c" IS \'count\';'],
    [
      "an enum type and a new label",
      "CREATE TYPE \"e\" AS ENUM ('a', 'b');\nALTER TYPE \"e\" ADD VALUE IF NOT EXISTS 'c' AFTER 'b';",
    ],
    [
      "rows written into a table the migration created",
      "CREATE TABLE fresh (id int, n text);\nINSERT INTO fresh (id) VALUES (1), (2) ON CONFLICT DO NOTHING;\nINSERT INTO fresh (id, n) VALUES (3, lower('A'));",
    ],
    [
      "statements split at breakpoints",
      'SET lock_timeout = \'1s\';--> statement-breakpoint\nCREATE INDEX "i" ON "x" ("c");',
    ],
  ])("%s", (_kind, sql) => {
    expect(migrationReach(sql)).toMatchObject({ known: true });
  });
});

describe("any other statement, clause or call commutes with nothing", () => {
  test.each([
    ["a DO block", "DO $$ BEGIN PERFORM 1; END $$;"],
    [
      "a function body",
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT count(*) FROM t $$;",
    ],
    [
      "a trigger",
      "CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
    ],
    ["a query", "SELECT refresh_everything();"],
    ["a view", "CREATE VIEW v AS SELECT id FROM u;"],
    [
      "a replaced function",
      "CREATE OR REPLACE FUNCTION f() RETURNS int AS 'select 1' LANGUAGE sql;",
    ],
    ["a dropped table", "DROP TABLE t;"],
    ["a dropped index", "DROP INDEX i;"],
    ["a dropped column", "ALTER TABLE t DROP COLUMN c;"],
    ["a dropped column without COLUMN", "ALTER TABLE t DROP c;"],
    ["a column type change", "ALTER TABLE t ALTER COLUMN c TYPE bigint;"],
    ["a dropped identity", "ALTER TABLE t ALTER COLUMN c DROP IDENTITY;"],
    ["a validated constraint", "ALTER TABLE t VALIDATE CONSTRAINT c;"],
    ["a moved table", "ALTER TABLE t SET SCHEMA s2;"],
    ["an owner change", "ALTER TABLE t OWNER TO r;"],
    ["a partition", "CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1);"],
    ["an inheritance child", "CREATE TABLE c (a int) INHERITS (p);"],
    ["a table copied from a query", "CREATE TABLE snap AS SELECT * FROM t;"],
    ["a temporary table", "CREATE TEMP TABLE u (id int);"],
    [
      "a dropped constraint with CASCADE",
      "ALTER TABLE t DROP CONSTRAINT c CASCADE;",
    ],
    ["a row update", "UPDATE t SET a = 1;"],
    ["a row delete", "DELETE FROM t WHERE a = 1;"],
    ["an insert into an existing table", "INSERT INTO t (a) VALUES (1);"],
    [
      "an insert into a table created IF NOT EXISTS",
      "CREATE TABLE IF NOT EXISTS u (id int);\nINSERT INTO u (id) VALUES (1);",
    ],
    [
      "an insert into a same-named table in another schema",
      "CREATE TABLE scratch.u (id int);\nINSERT INTO public.u (id) VALUES (1);",
    ],
    [
      "an insert into a created table whose default calls a function",
      "CREATE TABLE fresh (id int DEFAULT next_id(), name text);\nINSERT INTO fresh (name) VALUES ('a');",
    ],
    [
      "an insert into a created table under row security",
      "CREATE TABLE fresh (id int);\nALTER TABLE fresh FORCE ROW LEVEL SECURITY;\nINSERT INTO fresh (id) VALUES (1);",
    ],
    [
      "an insert ... select, which may read through a view",
      "CREATE TABLE snap (id int);\nINSERT INTO snap SELECT id FROM active_users;",
    ],
    [
      "an inserted value that reads a setting",
      "CREATE TABLE cfg (v text);\nINSERT INTO cfg (v) VALUES (current_setting('statement_timeout'));",
    ],
    ["a role membership", "GRANT stella_gate TO stella;"],
    ["a revoked role membership", "REVOKE owner_role FROM migrator_role;"],
    [
      "an unnamed index over many expressions",
      `CREATE INDEX ON ${"t".repeat(30)} ((1+1), (1+2), (1+3), (1+4));`,
    ],
    [
      "an insert ... select with a data-changing CTE",
      "CREATE TABLE fresh (id int);\nINSERT INTO fresh SELECT id FROM (WITH d AS (DELETE FROM t RETURNING id) SELECT id FROM d) q;",
    ],
    ["a search path", "SET search_path = other;"],
    ["a role switch", "SET LOCAL ROLE stella_owner;"],
    ["a role reset", "RESET ROLE;"],
    [
      "default privileges",
      "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;",
    ],
    ["a grant over all tables", "GRANT SELECT ON ALL TABLES IN SCHEMA s TO r;"],
    ["a grant on a shared schema", "GRANT USAGE ON SCHEMA public TO r;"],
    ["an unlisted privilege", "GRANT CREATE ON SCHEMA s TO r;"],
    ["a revoke with CASCADE", "REVOKE SELECT ON t FROM r CASCADE;"],
    ["a role setting", "ALTER ROLE postgres SET search_path = s1;"],
    ["an extension", "CREATE EXTENSION pg_trgm;"],
    ["a comment on an extension", "COMMENT ON EXTENSION pg_trgm IS 'a';"],
    ["a copy", "COPY t FROM STDIN;"],
    ["a lock", "LOCK TABLE t IN SHARE MODE;"],
    [
      "a default that calls a function on an existing table",
      "ALTER TABLE t ADD COLUMN c int DEFAULT next_id();",
    ],
    [
      "a default that queries on an existing table",
      "ALTER TABLE t ADD COLUMN c int DEFAULT (SELECT max(id) FROM u);",
    ],
    [
      "a check that calls a function",
      "ALTER TABLE t ADD CONSTRAINT c CHECK (is_valid(a));",
    ],
    [
      "a check with an operator outside the builtin list",
      "ALTER TABLE t ADD CONSTRAINT c CHECK (a +++ b);",
    ],
    [
      "an index expression that calls a function",
      "CREATE INDEX i ON t (f(a));",
    ],
    ["a builtin name in another schema", "CREATE INDEX i ON t (app.lower(a));"],
    [
      "a call hidden behind an operator",
      "ALTER TABLE t ADD CONSTRAINT c CHECK (view + setval('s', 100) > 0);",
    ],
    [
      "a statement after a breakpoint without a semicolon",
      "SET lock_timeout = '1s'\n--> statement-breakpoint\nCREATE EXTENSION pg_trgm;",
    ],
    [
      "a statement after a breakpoint inside a comment",
      "-- note --> statement-breakpoint CREATE EXTENSION pg_trgm;",
    ],
    [
      "a name at the identifier length limit",
      `ALTER TABLE t RENAME CONSTRAINT ${"a".repeat(63)} TO b;`,
    ],
    [
      "a serial column whose implicit name reaches the length limit",
      `CREATE TABLE ${"a".repeat(30)} (${"b".repeat(30)} serial);`,
    ],
    [
      "an unnamed index over long columns",
      `CREATE INDEX ON ${"t".repeat(20)} (${"a".repeat(20)}, ${"b".repeat(20)});`,
    ],
    [
      "an unnamed index with a method over long names",
      `CREATE INDEX ON ${"a".repeat(30)} USING btree (${"b".repeat(30)});`,
    ],
    [
      "an unnamed expression index on a long table",
      `CREATE INDEX ON ${"a".repeat(55)} ((1));`,
    ],
    [
      "a serial column quoted as constraint on a long table",
      `ALTER TABLE ${"a".repeat(55)} ADD COLUMN "constraint" serial;`,
    ],
  ])("%s", (_kind, sql) => {
    expect(migrationReach(sql).known).toBe(false);
    expect(refusal(sql, "CREATE TABLE unrelated (id int);")).toStartWith(
      "it holds",
    );
    expect(refusal("CREATE TABLE unrelated (id int);", sql)).toContain(
      "20990101000001_later holds",
    );
  });
});

describe("two known migrations commute only when neither writes what the other names", () => {
  test.each([
    [
      "independent tables",
      "CREATE TABLE a (id int PRIMARY KEY);",
      "CREATE TABLE b (id int PRIMARY KEY);",
    ],
    [
      "two foreign keys to one table",
      "CREATE TABLE a (u int REFERENCES u (id));",
      "CREATE TABLE b (u int REFERENCES u (id));",
    ],
    [
      "two named indexes on one table",
      "CREATE INDEX a_idx ON u (a);",
      "CREATE INDEX b_idx ON u (b);",
    ],
    [
      "two policies on different tables reading one table",
      "CREATE POLICY p ON a USING (EXISTS (SELECT 1 FROM u WHERE u.id = a.u));",
      "CREATE POLICY q ON b USING (EXISTS (SELECT 1 FROM u WHERE u.id = b.u));",
    ],
    [
      "grants on different tables to one role",
      "GRANT SELECT ON a TO reader;",
      "GRANT SELECT ON b TO reader;",
    ],
    [
      "bounding settings",
      "SET LOCAL lock_timeout = '1s';\nCREATE TABLE a (id int);",
      "SET statement_timeout = '5s';\nCREATE TABLE b (id int);",
    ],
  ])("%s commute", (_kind, earlier, later) => {
    expect(refusal(earlier, later)).toBeNull();
    expect(refusal(later, earlier)).toBeNull();
  });

  test.each([
    [
      "a foreign key to a table the other alters",
      "CREATE TABLE a (u int REFERENCES u (id));",
      "ALTER TABLE u RENAME COLUMN id TO uid;",
    ],
    [
      "a policy reading a table the other renames",
      "CREATE POLICY p ON a USING (a.u IN (SELECT id FROM u));",
      "ALTER TABLE u RENAME TO w;",
    ],
    [
      "a policy subquery reading a table the other alters",
      "CREATE POLICY p ON a USING (EXISTS (SELECT 1 FROM members m WHERE m.a = a.id));",
      "ALTER TABLE members ADD COLUMN role text;",
    ],
    [
      "an inserted value naming a table the other renames",
      "CREATE TABLE copy (id regclass);\nINSERT INTO copy (id) VALUES ('source'::regclass);",
      "ALTER TABLE source RENAME TO origin;",
    ],
    [
      "a key one drops and a foreign key the other drops",
      "ALTER TABLE child DROP CONSTRAINT child_parent_id_fkey;",
      "ALTER TABLE parent DROP CONSTRAINT parent_pkey;",
    ],
    [
      "a table with a leading underscore and its implicit key",
      "CREATE TABLE _foo (id int PRIMARY KEY);",
      "CREATE TABLE _foo_pkey (x int);",
    ],
    [
      "two tables whose array types collide",
      "CREATE TABLE _foo (id int);",
      "CREATE TABLE __foo (id int);",
    ],
    [
      "a grant and a revoke on one sequence",
      "GRANT USAGE ON SEQUENCE s TO r;",
      "REVOKE USAGE ON SEQUENCE s FROM r;",
    ],
    [
      "a grant and a revoke on one type",
      "GRANT USAGE ON TYPE e TO r;",
      "REVOKE USAGE ON TYPE e FROM r;",
    ],
    [
      "an implicit sequence name",
      "CREATE TABLE t (id serial);",
      "COMMENT ON SEQUENCE t_id_seq IS 'ids';",
    ],
    [
      "an implicit index name",
      "CREATE INDEX ON t (a);",
      "COMMENT ON INDEX t_a_idx IS 'a';",
    ],
    [
      "a table's array type",
      "CREATE TABLE t (id int);",
      "COMMENT ON TYPE _t IS 'rows';",
    ],
    [
      "an enum label the other compares with",
      "ALTER TYPE state ADD VALUE 'archived';",
      "ALTER TABLE t ADD CONSTRAINT t_state CHECK (state <> 'archived');",
    ],
    [
      "a quoted table named like a keyword",
      'ALTER TABLE "user" ADD COLUMN "a" text;',
      'ALTER TABLE "user" ADD COLUMN "b" text;',
    ],
    [
      "a table renamed to a word SQL also uses",
      "ALTER TABLE t RENAME TO count;",
      "CREATE POLICY p ON a USING (EXISTS (SELECT 1 FROM count));",
    ],
    [
      "a grant on a table the other renames",
      "GRANT SELECT ON t TO reader;",
      "ALTER TABLE t RENAME TO t2;",
    ],
    [
      "a revoke on a table the other alters",
      "REVOKE ALL ON TABLE t FROM migrator;",
      "ALTER TABLE t ADD COLUMN note text;",
    ],
    [
      "a comment on a column the other renames",
      "COMMENT ON COLUMN t.a IS 'x';",
      "ALTER TABLE t RENAME COLUMN a TO b;",
    ],
    [
      "two comments on one table",
      "COMMENT ON TABLE t IS 'a';",
      "COMMENT ON TABLE t IS 'b';",
    ],
    [
      "two columns added after semicolon-less breakpoints",
      "SET lock_timeout = '1s'\n--> statement-breakpoint\nALTER TABLE u ADD COLUMN a text;",
      "SET lock_timeout = '1s'\n--> statement-breakpoint\nALTER TABLE u ADD COLUMN b text;",
    ],
    [
      "a quoted table named in a literal",
      'CREATE TABLE "my table" (id int);',
      "CREATE POLICY p ON x USING ('public.\"my table\"'::regclass IS NOT NULL);",
    ],
  ])("%s does not commute", (_kind, earlier, later) => {
    expect(refusal(earlier, later)).toStartWith("one writes");
    expect(refusal(later, earlier)).toStartWith("one writes");
  });

  test("a migration that requires a later one keeps its order", () => {
    expect(
      refusal(
        "-- requires: 20990101000001_later\nCREATE TABLE a (id int);",
        "CREATE TABLE b (id int);",
      ),
    ).toBe("it requires 20990101000001_later");
  });
});

describe("the order rule", () => {
  const directory = (name: string) => `apps/api/drizzle/${name}`;
  const sql = new Map([
    [directory("20990101000000_start"), "CREATE TABLE start (id int);"],
    [directory("20990102000000_new_table"), "CREATE TABLE fresh (id int);"],
    [directory("20990103000000_alters_u"), "ALTER TABLE u ADD COLUMN a text;"],
    [directory("20990104000000_merged"), "CREATE TABLE merged (id int);"],
    [directory("20990105000000_merged_u"), "ALTER TABLE u ADD COLUMN b text;"],
  ]);
  const violations = (
    added: string[],
    base: string[],
    online: readonly string[] = [],
  ) =>
    findMigrationOrderViolations({
      addedDirectories: added.map(directory),
      mergeBaseDirectories: [directory("20990101000000_start")],
      baseDirectories: [
        directory("20990101000000_start"),
        ...base.map(directory),
      ],
      readAddedSql: (name) => sql.get(name) ?? "",
      readBaseSql: (name) => sql.get(name) ?? "",
      introducesOnlineStep: (folder) => online.includes(folder),
    });

  test("a migration after every base one passes", () => {
    expect(violations(["20990104000000_merged"], [])).toEqual([]);
  });

  test("a migration before newer commuting base ones passes", () => {
    expect(
      violations(["20990102000000_new_table"], ["20990104000000_merged"]),
    ).toEqual([]);
  });

  test("a migration before a newer base one it does not commute with is refused", () => {
    expect(
      violations(["20990103000000_alters_u"], ["20990105000000_merged_u"]),
    ).toEqual([
      {
        type: "order-dependent",
        directory: directory("20990103000000_alters_u"),
        newerBaseDirectory: directory("20990105000000_merged_u"),
        reason: "one writes what the other names: u",
      },
    ]);
  });

  test("a migration an online entry names keeps the newest place", () => {
    expect(
      violations(
        ["20990102000000_new_table"],
        ["20990104000000_merged"],
        ["20990102000000_new_table"],
      ),
    ).toMatchObject([{ reason: "it introduces an online step" }]);
  });

  test("a migration before a newer base one with an online step is refused", () => {
    expect(
      violations(
        ["20990102000000_new_table"],
        ["20990104000000_merged"],
        ["20990104000000_merged"],
      ),
    ).toMatchObject([
      { reason: "20990104000000_merged introduces an online step" },
    ]);
  });

  test("a migration at or before the branch start is stale whatever it touches", () => {
    expect(violations(["20990101000000_start"], [])).toEqual([
      {
        type: "stale-timestamp",
        directory: directory("20990101000000_start"),
        newestBaseDirectory: directory("20990101000000_start"),
      },
    ]);
  });

  test("a migration at or before a stamp cutoff is stale", () => {
    const cutoff = MIGRATION_STAMP_CUTOFFS.toSorted().at(-1) ?? "";
    expect(
      findMigrationOrderViolations({
        addedDirectories: [directory(`${cutoff}_early`)],
        mergeBaseDirectories: [],
        baseDirectories: [],
        readAddedSql: () => "CREATE TABLE early (id int);",
        readBaseSql: () => "",
        introducesOnlineStep: () => false,
      }),
    ).toMatchObject([{ type: "stale-timestamp" }]);
  });
});

test("every committed migration is read or refused with a reason", () => {
  const folders = readdirSync(DRIZZLE).filter((folder) =>
    /^[0-9]{14}_/u.test(folder),
  );
  let known = 0;
  for (const folder of folders) {
    const reach = migrationReach(
      readFileSync(path.join(DRIZZLE, folder, "migration.sql"), "utf-8"),
    );
    if (reach.known) {
      known++;
      // Every name the reader takes as written also counts as mentioned.
      for (const name of reach.writes) {
        expect(reach.mentions.has(name)).toBe(true);
      }
    } else {
      expect(reach.reason).not.toBe("");
    }
  }
  // Both outcomes occur in the real history: the reader neither refuses
  // everything nor follows everything.
  expect(known).toBeGreaterThan(0);
  expect(known).toBeLessThan(folders.length);
});
