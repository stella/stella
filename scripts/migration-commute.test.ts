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

describe("a migration this reader cannot follow commutes with nothing", () => {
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
    ["a call to a function it cannot see", "SELECT refresh_everything();"],
    ["a schema-qualified call", "SELECT public.backfill_rows(10);"],
    ["DROP ... CASCADE", "DROP VIEW v CASCADE;"],
    ["DROP TABLE, which drops its indexes by catalog", "DROP TABLE t;"],
    ["a dropped column", "ALTER TABLE t DROP COLUMN c;"],
    ["a dropped column without COLUMN", "ALTER TABLE t DROP c;"],
    ["a materialized view refresh", "REFRESH MATERIALIZED VIEW m;"],
    ["a partition", "CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1);"],
    [
      "an attached partition",
      "ALTER TABLE p ATTACH PARTITION p2 FOR VALUES IN (2);",
    ],
    ["an inheritance child", "CREATE TABLE c (a int) INHERITS (p);"],
    [
      "a name at the identifier length limit",
      `ALTER TABLE t RENAME CONSTRAINT ${"a".repeat(63)} TO b;`,
    ],
    ["a row write to an existing table", "UPDATE t SET a = 1;"],
    ["a delete from an existing table", "DELETE FROM t WHERE a = 1;"],
    ["an insert into an existing table", "INSERT INTO t (a) VALUES (1);"],
    ["session state", "SET search_path = other;"],
    [
      "default privileges",
      "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;",
    ],
    ["a grant over all tables", "GRANT SELECT ON ALL TABLES IN SCHEMA s TO r;"],
    ["an unknown verb", "COPY t FROM STDIN;"],
    ["an unknown object kind", "CREATE EXTENSION pg_trgm;"],
    [
      "a statement after a breakpoint without a semicolon",
      "SELECT 1\n--> statement-breakpoint\nCREATE EXTENSION pg_trgm;",
    ],
    ["a call in a join condition", "SELECT 1 FROM u JOIN v ON f(u.id);"],
    ["a builtin name in another schema", "SELECT app.now();"],
    ["a sequence function", "SELECT setval(('s'), 100);"],
    [
      "a row write after CREATE TABLE IF NOT EXISTS",
      "CREATE TABLE IF NOT EXISTS u (id int);\nDELETE FROM u;",
    ],
    [
      "a row write to a same-named table in another schema",
      "CREATE TABLE scratch.u (id int);\nDELETE FROM public.u;",
    ],
    ["a call after SIMILAR TO", "SELECT '' SIMILAR TO setval('s', 100)::text;"],
    [
      "a row write after CREATE TEMP TABLE of that name",
      "CREATE TEMP TABLE u (id int);\nDELETE FROM public.u;",
    ],
    [
      "names whose implicit name reaches the length limit",
      `CREATE TABLE ${"a".repeat(30)} (${"b".repeat(30)} serial);`,
    ],
    [
      "an unnamed index over long columns",
      `CREATE INDEX ON ${"t".repeat(20)} (${"a".repeat(20)}, ${"b".repeat(20)});`,
    ],
    [
      "a statement after a breakpoint inside a comment",
      "-- note --> statement-breakpoint CREATE EXTENSION pg_trgm;",
    ],
    ["a renamed shared schema", 'ALTER SCHEMA "public" RENAME TO s1;'],
    ["a grant on a shared schema", "GRANT USAGE ON SCHEMA public TO r;"],
    ["a role setting", "ALTER ROLE postgres SET search_path = s1;"],
    ["a moved table", "ALTER TABLE t SET SCHEMA s2;"],
    ["a dropped column with a keyword name", 'ALTER TABLE t DROP "default";'],
    ["a dropped identity", "ALTER TABLE t ALTER COLUMN c DROP IDENTITY;"],
    ["a written name spelled like SQL", "ALTER TABLE t RENAME TO count;"],
    [
      "a call behind an operator after a keyword-named column",
      "SELECT view + setval('s', 100) FROM (SELECT 1 AS view) q;",
    ],
    ["a dropped view", "DROP VIEW v1;"],
    ["a dropped role", "DROP ROLE r;"],
    ["a column type change", "ALTER TABLE t ALTER COLUMN c TYPE bigint;"],
    ["CASCADE after a quoted name", 'DROP SCHEMA "update" CASCADE;'],
    ["a dropped column named expression", "ALTER TABLE t DROP expression;"],
    ["SELECT INTO", "SELECT 1 AS id INTO UNLOGGED TABLE new_table;"],
    [
      "an unnamed index with a method over long names",
      `CREATE INDEX ON ${"a".repeat(30)} USING btree (${"b".repeat(30)});`,
    ],
    [
      "a serial column quoted as constraint on a long table",
      `ALTER TABLE ${"a".repeat(55)} ADD COLUMN "constraint" serial;`,
    ],
    [
      "an unnamed expression index on a long table",
      `CREATE INDEX ON ${"a".repeat(55)} ((1));`,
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

  test("a write to a table the migration creates is followed", () => {
    const reach = migrationReach(
      "CREATE TABLE fresh (id int);\nINSERT INTO fresh (id) VALUES (1);\nUPDATE fresh SET id = 2;",
    );
    expect(reach.known).toBe(true);
    expect(
      migrationReach(
        "CREATE TABLE scratch.u (id int);\nDELETE FROM scratch.u;\nCREATE INDEX i ON scratch.u (id);",
      ).known,
    ).toBe(true);
  });

  test("operators and keyword lists are no calls", () => {
    expect(
      migrationReach(
        [
          "GRANT SELECT, UPDATE (a, b) ON t TO r;",
          "CREATE POLICY p ON t USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.t'::regclass));",
          "ALTER TABLE t ADD CONSTRAINT t_c CHECK (CASE WHEN a > 0 THEN (b IS NOT NULL) ELSE true END);",
          'CREATE TABLE IF NOT EXISTS "u" ("id" uuid DEFAULT gen_random_uuid(), "n" varchar(10));',
        ].join("\n"),
      ).known,
    ).toBe(true);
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
      "two views over one table",
      "CREATE VIEW va AS SELECT id FROM u;",
      "CREATE VIEW vb AS SELECT id FROM u;",
    ],
    [
      "two indexes on one table",
      "CREATE INDEX a_idx ON u (a);",
      "CREATE INDEX b_idx ON u (b);",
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
      "a view over a table the other alters",
      "CREATE VIEW v AS SELECT a.id FROM a JOIN u ON u.id = a.id;",
      "ALTER TABLE u RENAME TO w;",
    ],
    [
      "a policy subquery reading a table the other alters",
      "CREATE POLICY p ON a USING (EXISTS (SELECT 1 FROM members m WHERE m.a = a.id));",
      "ALTER TABLE members ADD COLUMN role text;",
    ],
    [
      "an insert ... select from a table the other drops",
      "CREATE TABLE copy (id int);\nINSERT INTO copy (id) SELECT id FROM source;",
      "ALTER TABLE source RENAME TO origin;",
    ],
    [
      "a sequence the other restarts",
      "ALTER SEQUENCE s RESTART WITH 10;",
      "ALTER SEQUENCE s RESTART WITH 100;",
    ],
    [
      "an implicit sequence name",
      "CREATE TABLE t (id serial);",
      "ALTER SEQUENCE t_id_seq OWNED BY NONE;",
    ],
    [
      "an implicit index name",
      "CREATE INDEX ON t (a);",
      "ALTER INDEX t_a_idx RENAME TO t_a_index;",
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
      "a grant on a view the other renames",
      "GRANT SELECT ON t TO reader;",
      "ALTER VIEW t RENAME TO t2;",
    ],
    [
      "a role membership the other revokes",
      "GRANT stella_reader TO stella_app;",
      "REVOKE stella_reader FROM stella_app;",
    ],
    [
      "a role the other renames",
      "GRANT SELECT ON a TO reader;",
      "ALTER ROLE reader RENAME TO viewer;",
    ],
    [
      "a policy on a table the other copies",
      "CREATE POLICY p ON t FOR SELECT USING (true);",
      "CREATE TABLE snap AS SELECT * FROM t;",
    ],
    [
      "a comment on a column the other renames",
      "COMMENT ON COLUMN t.a IS 'x';",
      "ALTER TABLE t RENAME COLUMN a TO b;",
    ],
    [
      "two columns added after semicolon-less breakpoints",
      "SELECT 1\n--> statement-breakpoint\nALTER TABLE u ADD COLUMN a text;",
      "SELECT 1\n--> statement-breakpoint\nALTER TABLE u ADD COLUMN b text;",
    ],
    [
      "two comments on one extension",
      "COMMENT ON EXTENSION pg_trgm IS 'a';",
      "COMMENT ON EXTENSION pg_trgm IS 'b';",
    ],
    [
      "two comments on one domain",
      "COMMENT ON DOMAIN d IS 'a';",
      "COMMENT ON DOMAIN d IS 'b';",
    ],
    [
      "a grant and a revoke on one domain",
      "GRANT USAGE ON DOMAIN d TO r;",
      "REVOKE USAGE ON DOMAIN d FROM r;",
    ],
    [
      "a quoted table named in a literal",
      'CREATE TABLE "my table" (id int);',
      "CREATE VIEW v AS SELECT 'public.\"my table\"'::regclass AS t;",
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
      // Every name the reader takes as touched also counts as mentioned.
      for (const name of [...reach.writes, ...reach.reads]) {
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
