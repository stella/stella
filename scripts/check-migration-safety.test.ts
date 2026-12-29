import { panic } from "better-result";
import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty, drawPropertySamples } from "@stll/property-testing";

import {
  checkIndexReaders,
  checkMigrationSources,
  formatIndexLedgerIssue,
  parseIndexLedger,
  reviewedMigrationStatements,
} from "./check-migration-safety";
import {
  AWAITING_READER_RELEASES,
  type AwaitingReaderInput,
  checkAwaitingReader,
  parseAwaitingReader,
  readAwaitingReaderAt,
  readOnlineIndexesAt,
  readScannedIndexesAt,
  releasesAwaitingReader,
} from "./migration-index-awaiting-reader";
import {
  currentIndexReaderInput,
  headIndexLedger,
} from "./migration-index-readers";
import { parseMigrationStatements } from "./migration-statements";

type CheckerResult = {
  exitCode: number | null;
  stderr: string;
  stdout: string;
};

const TIMEOUTS = `
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';
`;

// The scripts read the whole migration tree, which takes seconds and grows with
// it. Only the cases about the command line itself run them, with this limit.
const CLI_TIMEOUT_MS = 30_000;

const runScript = async (
  script: string,
  args: readonly string[],
): Promise<CheckerResult> => {
  const child = Bun.spawn(
    ["bun", path.join(import.meta.dir, script), ...args],
    {
      cwd: path.resolve(import.meta.dir, ".."),
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  const [exitCode, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);

  return { exitCode, stderr, stdout };
};

const runCheckerCli = async (...args: string[]) =>
  await runScript("check-migration-safety.ts", args);
const runIndexReadersCli = async (...args: string[]) =>
  await runScript("migration-index-readers.ts", args);

const runCheckerCliOnSource = async (sql: string) => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "stella-migration-safety-"),
  );
  const file = path.join(directory, "migration.sql");

  writeFileSync(file, sql);

  try {
    return await runCheckerCli(file);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const expectCliClean = (result: CheckerResult) => {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
};

// Outside the repository, so a corpus read sorts the sample first.
const SAMPLE_MIGRATION = "../property-sample/migration.sql";

const checkSource = (source: string, file = SAMPLE_MIGRATION) =>
  checkMigrationSources([{ file, source }]).flatMap(
    ({ invariantFindings, guardedFindings, acknowledgementErrors }) =>
      invariantFindings.concat(guardedFindings, acknowledgementErrors),
  );

type Findings = ReturnType<typeof checkSource>;

// Every fixture sets the timeouts the file invariants require, so each test
// exercises only the rule it names.
const findingsIn = (sql: string) => checkSource(`${TIMEOUTS}${sql}`);

const ruleIdsOf = (findings: Findings) => findings.map(({ ruleId }) => ruleId);

const messagesOf = (findings: Findings) =>
  findings
    .map(({ description, guidance }) => `${description}\n${guidance ?? ""}`)
    .join("\n");

const expectClean = (findings: Findings) => {
  expect(findings).toEqual([]);
};

const expectFinding = (findings: Findings, ruleId: string) => {
  expect(ruleIdsOf(findings)).toContain(ruleId);
};

describe("check-migration-safety", () => {
  describe("baseline", () => {
    // The default scan walks every migration not listed in the baseline, so
    // the standalone checker stays usable for developers.
    // timeout: runs a script that reads the whole migration tree
    it(
      "passes the full no-argument scan of the migration tree",
      async () => {
        expectCliClean(await runCheckerCli());
      },
      CLI_TIMEOUT_MS,
    );

    // timeout: the same limit for every case that runs a script
    it(
      "skips a baselined applied migration",
      async () => {
        const result = await runCheckerCli(
          "apps/api/drizzle/20260429220500_global-search-unaccent/migration.sql",
        );

        expect(result.stdout).toContain("Skipping");
        expectCliClean(result);
      },
      CLI_TIMEOUT_MS,
    );

    it("lists only migration files that exist", () => {
      const entries = readFileSync("scripts/migration-baseline.txt", "utf-8")
        .split("\n")
        .filter((line) => line.length > 0 && !line.startsWith("#"));

      for (const entry of entries) {
        expect(Bun.file(entry).size).toBeGreaterThan(0);
      }
    });
  });

  describe("file invariants", () => {
    it("requires lock_timeout and statement_timeout", () => {
      const result = checkSource(`
        ALTER TABLE "documents" ADD COLUMN "status" text;
      `);

      expectFinding(result, "missing-lock-timeout");
      expectFinding(result, "missing-statement-timeout");
    });

    it("requires the timeouts before the first migration operation", () => {
      const result = checkSource(`
        ALTER TABLE "documents" ADD COLUMN "status" text;
        SET LOCAL lock_timeout = '1s';
        SET LOCAL statement_timeout = '30s';
      `);

      expectFinding(result, "missing-lock-timeout");
      expectFinding(result, "missing-statement-timeout");
    });

    it("accepts session-level timeouts around a split transaction", () => {
      expectClean(
        checkSource(`
          SET lock_timeout = '1s';
          SET statement_timeout = '10min';
          COMMIT;
          CREATE TABLE "review_marks" ("status" text);
          CREATE INDEX IF NOT EXISTS "review_marks_status_idx" ON "review_marks" ("status");
          BEGIN;
        `),
      );
    });
  });

  describe("statement invariants", () => {
    const reviewedDefiner = (options: string) => `
      -- stella-migration-safety: reviewed security-definer - Reviewed fixed helper privileges
      CREATE FUNCTION probe() RETURNS integer
      LANGUAGE sql SECURITY DEFINER ${options}
      AS $$ SELECT 1 $$;
    `;

    it("requires SECURITY DEFINER search paths to end in pg_temp", () => {
      for (const options of [
        "",
        "SET search_path = ''",
        "SET search_path FROM CURRENT",
        "SET search_path = pg_catalog, pg_temp, public",
      ]) {
        expectFinding(
          findingsIn(reviewedDefiner(options)),
          "security-definer-search-path",
        );
      }
    });

    it("accepts a canonical SECURITY DEFINER search path", () => {
      expectClean(
        findingsIn(
          reviewedDefiner("SET search_path = pg_catalog, public, pg_temp"),
        ),
      );
    });

    it.each([
      'SET search_path = pg_catalog, "PG_TEMP"',
      "SET search_path = 'pg_catalog, public, pg_temp'",
      "SET search_path = pg_catalog, pg_temp, 'public'",
      "SET search_path = pg_temp, public, pg_temp",
      "SET search_path = pg_temp_3, public, pg_temp",
    ])("rejects non-canonical search path %s", (options) => {
      expectFinding(
        findingsIn(reviewedDefiner(options)),
        "security-definer-search-path",
      );
    });

    it("rejects repeated SECURITY DEFINER search_path settings", () => {
      for (const options of [
        "SET search_path = pg_catalog, pg_temp SET search_path = public",
        "SET search_path = pg_temp SET search_path = pg_catalog, pg_temp",
      ]) {
        const result = findingsIn(reviewedDefiner(options));

        expectFinding(result, "security-definer-search-path");
        expect(messagesOf(result)).toContain(
          "function probe has a repeated search_path setting",
        );
      }
    });

    it("rejects repeated ALTER FUNCTION search_path settings", () => {
      const result = findingsIn(`
        ALTER FUNCTION probe()
        SET search_path = pg_catalog, pg_temp
        SET search_path = public;
      `);

      expectFinding(result, "security-definer-search-path");
      expect(messagesOf(result)).toContain(
        "function probe has a repeated search_path setting",
      );
    });

    it("rejects a non-canonical ALTER FUNCTION search path", () => {
      expectFinding(
        findingsIn(`
          ALTER FUNCTION public.entity_feature_gate_value(text, jsonb)
          SET search_path = public;
        `),
        "security-definer-search-path",
      );
    });

    it.each([
      "ALTER FUNCTION f(int) RESET search_path;",
      'ALTER FUNCTION f(int) RESET "search_path";',
      'ALTER FUNCTION f(int) RESET "SEARCH_PATH";',
      'ALTER FUNCTION f(int) SET "search_path" = public;',
      'ALTER FUNCTION f(int) SET "search_path" = pg_catalog, pg_temp;',
    ])("rejects ALTER FUNCTION search path reset or quoted name %s", (sql) => {
      expectFinding(findingsIn(sql), "security-definer-search-path");
    });

    it("accepts a canonical ALTER FUNCTION search path", () => {
      expectClean(
        findingsIn(
          "ALTER FUNCTION f(int) SET search_path = pg_catalog, pg_temp;",
        ),
      );
    });

    it("rejects unparseable SECURITY DEFINER search paths by function name", () => {
      const result = findingsIn(
        reviewedDefiner("SET search_path = pg_catalog + pg_temp"),
      );

      expectFinding(result, "security-definer-search-path");
      expect(messagesOf(result)).toContain("function probe");
    });

    it("rejects column-target ON CONFLICT clauses", () => {
      const result = findingsIn(`
        INSERT INTO "mcp_connectors" ("slug")
        VALUES ('salvia')
        ON CONFLICT ("slug") DO NOTHING;
      `);

      expectFinding(result, "on-conflict-column-target");
      expect(messagesOf(result)).toContain("WHERE NOT EXISTS");
    });

    it("allows named-constraint ON CONFLICT clauses", () => {
      expectClean(
        findingsIn(`
          INSERT INTO "practice_areas" ("slug")
          VALUES ('corporate')
          ON CONFLICT ON CONSTRAINT "practice_areas_slug_unique" DO NOTHING;
        `),
      );
    });

    it("allows partial-index idempotence via WHERE NOT EXISTS", () => {
      expectClean(
        findingsIn(`
          INSERT INTO "mcp_connectors" ("slug", "organization_id")
          SELECT 'salvia', NULL
          WHERE NOT EXISTS (
            SELECT 1
            FROM "mcp_connectors"
            WHERE "slug" = 'salvia'
              AND "organization_id" IS NULL
          );
        `),
      );
    });
  });

  describe("uniqueness contract steps", () => {
    it("flags a unique index added to an existing table", () => {
      expectFinding(
        findingsIn(
          `CREATE UNIQUE INDEX "documents_external_id_unique" ON "documents" ("external_id");`,
        ),
        "add-unique-constraint",
      );
    });

    const addedUniquenessContracts = [
      `ALTER TABLE documents ADD UNIQUE NULLS NOT DISTINCT (external_id) INCLUDE (source) USING INDEX TABLESPACE fastspace DEFERRABLE INITIALLY DEFERRED NOT VALID;`,
      `ALTER TABLE documents ADD PRIMARY KEY NULLS DISTINCT (external_id) INCLUDE (source) USING INDEX TABLESPACE fastspace DEFERRABLE;`,
      `ALTER TABLE documents ADD EXCLUDE USING gist (validity WITH &&) INCLUDE (source) USING INDEX TABLESPACE fastspace DEFERRABLE NOT VALID;`,
      `ALTER TABLE documents ADD CONSTRAINT documents_external_id_unique UNIQUE USING INDEX documents_external_id_idx;`,
      `ALTER TABLE documents ADD PRIMARY KEY USING INDEX documents_external_id_idx;`,
      `ALTER TABLE documents ADD COLUMN external_id text PRIMARY KEY;`,
      `ALTER TABLE documents ADD external_id text UNIQUE;`,
      `ALTER TABLE documents ADD COLUMN IF NOT EXISTS external_id text CONSTRAINT documents_external_id_key UNIQUE;`,
      `ALTER TABLE documents ADD IF NOT EXISTS external_id text CONSTRAINT documents_external_id_pkey PRIMARY KEY;`,
      `AlTeR TaBlE "legal"."Documents" ADD CONSTRAINT "External Id Key" UNIQUE ("External Id");`,
    ];

    it.each(addedUniquenessContracts)(
      "flags an added table uniqueness contract: %s",
      (sql) => {
        expectFinding(findingsIn(sql), "add-unique-constraint");
      },
    );

    it.each(addedUniquenessContracts)(
      "allows an added uniqueness contract on a table created in the migration: %s",
      (sql) => {
        const qualified = sql.includes('"legal"."Documents"');
        const create = qualified
          ? `CREATE TABLE "legal"."Documents" (seed text);`
          : `CREATE TABLE documents (seed text);`;

        expectClean(findingsIn(`${create}\n${sql}`));
      },
    );

    it("flags a uniqueness contract in the second ALTER TABLE action", () => {
      expectFinding(
        findingsIn(`
          ALTER TABLE "legal"."Documents"
            ADD COLUMN "status" text,
            ADD COLUMN IF NOT EXISTS "External Id" text UNIQUE;
        `),
        "add-unique-constraint",
      );
    });

    it("allows the same SQL only for a step in the pending-contract registry", () => {
      const name = "20260101000000_documents_external_id_contract";
      const sources = [
        {
          file: `apps/api/src/lib/db/pending-contract-migrations/${name}.sql`,
          source: `${TIMEOUTS}CREATE UNIQUE INDEX "documents_external_id_unique" ON "documents" ("external_id");`,
        },
      ];
      const [registered] = checkMigrationSources(sources, [{ name }]);

      expect(registered?.guardedFindings).toEqual([]);
      expect(registered?.invariantFindings).toEqual([]);
      expect(registered?.acknowledgementErrors).toEqual([]);

      const [unregistered] = checkMigrationSources(sources, []);

      expect(
        unregistered?.guardedFindings.map(({ ruleId }) => ruleId),
      ).toContain("add-unique-constraint");
    });

    it("allows inline uniqueness on a table created in the migration", () => {
      expectClean(
        findingsIn(`
          CREATE TABLE "document_aliases" (
            "id" uuid PRIMARY KEY,
            "alias" text UNIQUE
          );
        `),
      );
    });

    it("allows a unique index on a table created in the migration", () => {
      expectClean(
        findingsIn(`
          CREATE TABLE "document_aliases" ("alias" text);
          CREATE UNIQUE INDEX "document_aliases_alias_unique"
            ON "document_aliases" ("alias");
        `),
      );
    });

    it("recognises concurrently and quoted identifiers", () => {
      const result = findingsIn(`
        CREATE UNIQUE INDEX CONCURRENTLY "Document External Id Unique"
          ON "Legal Documents" ("External Id");
      `);

      expectFinding(result, "add-unique-constraint");
      expectFinding(result, "pre-deploy-concurrent-index");
    });

    it("requires typed writer names in an acknowledgement", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed add-unique-constraint - application code already checks this
        ALTER TABLE "documents"
          ADD CONSTRAINT "documents_external_id_unique" UNIQUE ("external_id");
      `);

      expectFinding(result, "invalid-uniqueness-writers");

      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed add-unique-constraint - writers: createDocument, importDocuments; both reject duplicate external identifiers
          ALTER TABLE "documents"
            ADD CONSTRAINT "documents_external_id_unique" UNIQUE ("external_id");
        `),
      );
    });
  });

  describe("unbounded-update", () => {
    it("flags a full-table UPDATE with no WHERE clause", () => {
      expectFinding(
        findingsIn(`UPDATE "documents" SET "status" = 'archived';`),
        "unbounded-update",
      );
    });

    it("flags a tautological WHERE clause", () => {
      expectFinding(
        findingsIn(`UPDATE "documents" SET "status" = 'archived' WHERE true;`),
        "unbounded-update",
      );
      expectFinding(
        findingsIn(`UPDATE "documents" SET "status" = 'archived' WHERE 1 = 1;`),
        "unbounded-update",
      );
    });

    it("rejects an UPDATE bounded by a WHERE clause in pre-deploy", () => {
      expectFinding(
        findingsIn(
          `UPDATE "documents" SET "status" = 'archived' WHERE "id" = 2;`,
        ),
        "pre-deploy-update",
      );
    });

    it("allows an INSERT ... ON CONFLICT DO UPDATE SET upsert", () => {
      expectClean(
        findingsIn(`
          INSERT INTO "documents" ("id", "status") VALUES (1, 'archived')
          ON CONFLICT ON CONSTRAINT "documents_pkey" DO UPDATE SET "status" = EXCLUDED."status";
        `),
      );
    });

    it("flags a CTE upsert wrapping an unbounded outer UPDATE", () => {
      expectFinding(
        findingsIn(`
          WITH "seed" AS (
            INSERT INTO "documents" ("id", "status") VALUES (1, 'archived')
            ON CONFLICT ON CONSTRAINT "documents_pkey" DO NOTHING RETURNING "id"
          )
          UPDATE "documents" SET "status" = 'archived';
        `),
        "unbounded-update",
      );
    });

    it("flags an unbounded UPDATE inside a data-modifying CTE", () => {
      expectFinding(
        findingsIn(`
          WITH "u" AS (
            UPDATE "documents" SET "status" = 'archived' RETURNING "id"
          )
          SELECT count(*) FROM "u";
        `),
        "unbounded-update",
      );
    });

    it("rejects a WHERE-bounded UPDATE inside a data-modifying CTE", () => {
      expectFinding(
        findingsIn(`
          WITH "u" AS (
            UPDATE "documents" SET "status" = 'archived' WHERE "id" = 2 RETURNING "id"
          )
          SELECT count(*) FROM "u";
        `),
        "pre-deploy-update",
      );
    });

    it("flags an unbounded UPDATE inside a DO block", () => {
      expectFinding(
        findingsIn(`
          DO $$
          BEGIN
            UPDATE "documents" SET "status" = 'archived';
          END
          $$;
        `),
        "unbounded-update",
      );
    });

    it("allows a CREATE POLICY ... FOR UPDATE clause", () => {
      expectClean(
        findingsIn(`
          CREATE POLICY "documents_update" ON "documents"
          FOR UPDATE USING ("organization_id" = current_setting('app.org')::uuid);
        `),
      );
    });

    it("allows a CREATE TRIGGER ... BEFORE UPDATE definition", () => {
      expectClean(
        findingsIn(`
          CREATE TRIGGER "documents_touch" BEFORE UPDATE ON "documents"
          FOR EACH ROW EXECUTE FUNCTION "touch_updated_at"();
        `),
      );
    });

    it("flags a full-table UPDATE whose only WHERE is in a SET subquery", () => {
      expectFinding(
        findingsIn(`
          UPDATE "documents"
          SET "workspace_id" = (
            SELECT "id" FROM "workspaces" WHERE "workspaces"."slug" = 'x'
          );
        `),
        "unbounded-update",
      );
    });

    it("rejects a FROM-join UPDATE bounded by a top-level WHERE", () => {
      expectFinding(
        findingsIn(`
          UPDATE "documents" AS d
          SET "workspace_id" = w."id"
          FROM "workspaces" AS w
          WHERE d."workspace_slug" = w."slug";
        `),
        "pre-deploy-update",
      );
    });
  });

  describe("expand-only pre-deploy migrations", () => {
    it("treats UPDATE as a privilege or trigger event, not a row update, before ON, OF, OR or a column list", () => {
      for (const sql of [
        `GRANT SELECT, INSERT, UPDATE ON TABLE "time_daily_targets" TO stella;`,
        `GRANT UPDATE ("status") ON "documents" TO stella;`,
        `REVOKE UPDATE ON "documents" FROM stella;`,
        `CREATE TRIGGER "documents_touch" AFTER INSERT OR UPDATE OF "status" ON "documents" FOR EACH ROW EXECUTE FUNCTION touch();`,
        `CREATE TRIGGER "documents_touch" AFTER UPDATE OR INSERT ON "documents" FOR EACH ROW EXECUTE FUNCTION touch();`,
        `CREATE TRIGGER "documents_guard" BEFORE INSERT OR UPDATE OR DELETE ON "documents" FOR EACH ROW EXECUTE FUNCTION guard();`,
      ]) {
        const result = findingsIn(sql);
        expect(ruleIdsOf(result), sql).not.toContain("pre-deploy-update");
      }
      // A real UPDATE in the same migration is still refused.
      expectFinding(
        findingsIn(
          `GRANT UPDATE ON "documents" TO stella;\nUPDATE "documents" SET "status" = 'ready';`,
        ),
        "pre-deploy-update",
      );
    });

    it("rejects every operation owned by the online phase", () => {
      const refused = [
        [
          `CREATE INDEX CONCURRENTLY "documents_status_idx" ON "documents" ("status");`,
          "pre-deploy-concurrent-index",
        ],
        [
          `CREATE UNIQUE INDEX CONCURRENTLY "documents_slug_idx" ON "documents" ("slug");`,
          "pre-deploy-concurrent-index",
        ],
        [
          `ALTER TABLE "documents" VALIDATE CONSTRAINT "documents_owner_fk";`,
          "pre-deploy-validate-constraint",
        ],
        [
          `UPDATE "documents" SET "status" = 'ready' WHERE "status" = 'new';`,
          "pre-deploy-update",
        ],
        [
          `UPDATE "audit"."documents" SET "status" = 'ready' WHERE "id" = 1;`,
          "pre-deploy-update",
        ],
        [
          `INSERT INTO "documents_v2" ("id") SELECT "id" FROM "documents";`,
          "pre-deploy-row-copy",
        ],
        [
          `MERGE INTO "documents_v2" AS t USING "documents" AS s ON t."id" = s."id" WHEN NOT MATCHED THEN INSERT ("id") VALUES (s."id");`,
          "pre-deploy-row-copy",
        ],
        [
          `CREATE TABLE "documents_copy" AS SELECT * FROM "documents";`,
          "pre-deploy-row-copy",
        ],
        [
          `SELECT * INTO "documents_copy" FROM "documents";`,
          "pre-deploy-row-copy",
        ],
        [
          `DO $$ BEGIN EXECUTE 'SELECT * INTO documents_copy FROM documents'; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `CREATE MATERIALIZED VIEW "document_totals" AS SELECT count(*) FROM "documents";`,
          "pre-deploy-row-copy",
        ],
        [`REFRESH MATERIALIZED VIEW "document_totals";`, "pre-deploy-row-copy"],
        [
          `DO $$ BEGIN EXECUTE 'UPDATE documents SET status = ''ready'' WHERE id = 1'; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE format('UPDATE %I SET status = %L', 'documents', 'ready'); END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE format('INSERT INTO %I (id) SELECT id FROM documents', 'documents_v2'); END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE 'CREATE TABLE documents_copy AS SELECT * FROM documents'; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE 'CREATE MATERIALIZED VIEW document_totals AS SELECT count(*) FROM documents'; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE 'REFRESH MATERIALIZED VIEW document_totals'; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE 'UPDATE ' || quote_ident('documents') || ' SET status = ''ready'''; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ DECLARE command text := 'UPDATE documents SET status = ''ready'''; BEGIN EXECUTE command; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN EXECUTE 'ALTER TABLE documents VALIDATE CONSTRAINT documents_owner_fk'; END $$;`,
          "pre-deploy-dynamic-sql",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT id FROM documents LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `CREATE FUNCTION copy_documents() RETURNS void LANGUAGE plpgsql AS $$ BEGIN FOR item IN SELECT id FROM documents LOOP INSERT INTO documents_v2 (id) VALUES (item.id); END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        // Unpacking a value beside a relation is still a loop over rows.
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2]) AS wanted(id), documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM jsonb_array_elements(ids) wanted JOIN documents d ON true LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT value FROM unnest(ARRAY(SELECT id FROM documents)) value LOOP PERFORM item.value; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2]) WITH ORDINALITY AS wanted(id, place), documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2]) "wanted", documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT value FROM unnest(ARRAY[1, 2]) value UNION TABLE documents LOOP PERFORM item.value; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2]) loop, documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2]) AS loop, documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2]) AS loop(id), documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT id FROM unnest(ARRAY[1, 2]) id WHERE id > 0 UNION TABLE documents LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN (SELECT id FROM unnest(ARRAY[1, 2])) UNION TABLE documents LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT value FROM unnest(ARRAY(TABLE document_ids)) value LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        [
          `DO $$ BEGIN FOR item IN SELECT d.id FROM unnest(ARRAY[1, 2], documents d LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
        // A trigger routine is not callable, but a DO block that loops is
        // refused whatever routine it sits beside.
        [
          `CREATE FUNCTION touch_children() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
          DO $$ BEGIN FOR item IN SELECT id FROM documents LOOP PERFORM item.id; END LOOP; END $$;`,
          "pre-deploy-row-loop",
        ],
      ] as const;

      for (const [sql, ruleId] of refused) {
        expectFinding(findingsIn(sql), ruleId);
      }
    });

    it("allows a loop over a value the routine already holds", () => {
      expectClean(
        findingsIn(`
          CREATE FUNCTION first_parent(refs jsonb, ids uuid[]) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN
            FOR reference IN SELECT value FROM jsonb_array_elements(coalesce(refs, to_jsonb(ids))) LOOP
              ids := ARRAY(SELECT DISTINCT id FROM unnest(ids) id ORDER BY id);
            END LOOP;
            RETURN reference;
          END $$;
        `),
      );
    });

    it("allows additive DDL and fixed seed rows", () => {
      expectClean(
        findingsIn(`
          CREATE TABLE "document_states" ("id" bigint PRIMARY KEY, "slug" text);
          ALTER TABLE "documents" ADD COLUMN "state_id" bigint;
          ALTER TABLE "documents" ADD CONSTRAINT "documents_state_fk"
            FOREIGN KEY ("state_id") REFERENCES "document_states" ("id") NOT VALID;
          CREATE INDEX "document_states_slug_idx" ON "document_states" ("slug");
          INSERT INTO "document_states" ("id", "slug") VALUES (1, 'ready'), (2, 'archived');
        `),
      );
    });

    it("allows a trigger routine that loops over the rows a write touched", () => {
      expectClean(
        findingsIn(`
          SET lock_timeout = '1s';
          SET statement_timeout = '5s';
          CREATE FUNCTION touch_children() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            FOR child IN SELECT id FROM documents WHERE parent_id = NEW.id LOOP
              PERFORM child.id;
            END LOOP;
            RETURN NULL;
          END $$;
        `),
      );
    });

    it("allows empty copies and dynamic DDL", () => {
      for (const sql of [
        `CREATE TABLE "documents_shape" AS SELECT * FROM "documents" WITH NO DATA;`,
        `CREATE MATERIALIZED VIEW "document_totals" AS SELECT count(*) FROM "documents" WITH NO DATA;`,
        `DO $$ BEGIN EXECUTE 'ALTER TABLE documents ADD COLUMN state text'; END $$;`,
        `DO $$ DECLARE total bigint; BEGIN SELECT count(*) INTO total FROM pg_class; RAISE NOTICE '%', total; END $$;`,
        `DO $$ BEGIN EXECUTE 'GRANT SELECT, UPDATE ON documents TO stella'; END $$;`,
        `DO $$ BEGIN EXECUTE 'CREATE TABLE documents_shape AS SELECT * FROM documents WITH NO DATA'; END $$;`,
      ]) {
        const result = findingsIn(sql);
        expect(ruleIdsOf(result).join(" "), sql).not.toMatch(
          /pre-deploy-(?:row-copy|dynamic-sql|update)/u,
        );
      }
    });

    it("ignores refused syntax in comments, literals and identifiers", () => {
      expectClean(
        findingsIn(`
          CREATE TABLE "CREATE INDEX CONCURRENTLY" (
            "ALTER TABLE x VALIDATE CONSTRAINT y" text DEFAULT 'UPDATE documents SET x = 1',
            "INSERT INTO x SELECT y FROM z" text
          );
          -- DO $$ BEGIN FOR row IN SELECT * FROM documents LOOP END LOOP; END $$;
        `),
      );
    });
  });

  describe("other backfill rules", () => {
    it("flags INSERT ... SELECT ... FROM a relation", () => {
      expectFinding(
        findingsIn(`
          INSERT INTO "documents_v2" ("id", "status")
          SELECT "id", "status" FROM "documents";
        `),
        "insert-select",
      );
    });

    it("flags MERGE, CREATE TABLE AS, and materialized-view population", () => {
      expectFinding(
        findingsIn(`
          MERGE INTO "documents" d USING "staged" s ON d."id" = s."id"
          WHEN MATCHED THEN UPDATE SET "status" = s."status";
        `),
        "merge",
      );
      expectFinding(
        findingsIn(
          `CREATE TABLE "documents_copy" AS SELECT * FROM "documents";`,
        ),
        "create-table-as",
      );
      expectFinding(
        findingsIn(
          `CREATE MATERIALIZED VIEW "document_counts" AS SELECT count(*) FROM "documents";`,
        ),
        "materialized-view-populate",
      );
    });

    it("allows a materialized view created WITH NO DATA", () => {
      expectClean(
        findingsIn(
          `CREATE MATERIALIZED VIEW "document_counts" AS SELECT count(*) FROM "documents" WITH NO DATA;`,
        ),
      );
    });

    it("flags a recursive CTE", () => {
      expectFinding(
        findingsIn(`
          WITH RECURSIVE "ancestors" AS (
            SELECT "id", "parent_id" FROM "matters" WHERE "id" = 1
            UNION ALL
            SELECT "m"."id", "m"."parent_id"
            FROM "matters" "m"
            JOIN "ancestors" "a" ON "m"."id" = "a"."parent_id"
          )
          UPDATE "matters" SET "depth" = 0 WHERE "id" IN (SELECT "id" FROM "ancestors");
        `),
        "recursive-cte",
      );
    });
  });

  describe("destructive rules", () => {
    it("requires a reviewed acknowledgement for every constraint drop", () => {
      for (const existence of ["", "IF EXISTS "]) {
        const statement = `ALTER TABLE "documents" DROP CONSTRAINT ${existence}"documents_status_check";`;
        expectFinding(findingsIn(statement), "drop-constraint");
        expectClean(
          findingsIn(`
            -- stella-migration-safety: reviewed drop-constraint - expanded replacement commits atomically; rollback restores the existing check
            ${statement}
          `),
        );
      }
    });

    it("flags enum value renames, unlogged tables, and disabled triggers", () => {
      expectFinding(
        findingsIn(
          `ALTER TYPE "document_status" RENAME VALUE 'draft' TO 'pending';`,
        ),
        "rename-enum-value",
      );
      expectFinding(
        findingsIn(`ALTER TABLE "documents" SET UNLOGGED;`),
        "set-unlogged",
      );
      expectFinding(
        findingsIn(`ALTER TABLE "documents" DISABLE TRIGGER ALL;`),
        "disable-trigger",
      );
    });

    it("classifies DROP IDENTITY as its own rule, not a column drop", () => {
      const result = findingsIn(
        `ALTER TABLE "documents" ALTER COLUMN "id" DROP IDENTITY;`,
      );

      expectFinding(result, "drop-column-identity");
      expect(ruleIdsOf(result)).not.toContain("drop-column");
    });

    it("treats DROP INDEX followed by CREATE INDEX of the same name as a rebuild", () => {
      expectClean(
        findingsIn(`
          DROP INDEX CONCURRENTLY IF EXISTS "documents_status_idx";
          CREATE INDEX IF NOT EXISTS "documents_status_idx" ON "documents" ("status");
        `),
      );
    });

    it("does not match a rebuild across schemas", () => {
      expectFinding(
        findingsIn(`
          DROP INDEX IF EXISTS "audit"."documents_status_idx";
          CREATE INDEX IF NOT EXISTS "documents_status_idx" ON "documents" ("status");
        `),
        "drop-object",
      );
    });

    // .squawk.toml excludes squawk's ban-drop-function because this rule owns
    // function drops; pin that the acknowledgement is still required.
    it("requires a reviewed drop-object acknowledgement for DROP FUNCTION", () => {
      expectFinding(
        findingsIn(`DROP FUNCTION "documents_is_live"(jsonb);`),
        "drop-object",
      );
      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-object - every caller was replaced above
          DROP FUNCTION "documents_is_live"(jsonb);
        `),
      );
    });

    it("still flags a DROP INDEX with no matching CREATE", () => {
      expectFinding(
        findingsIn(`
          DROP INDEX CONCURRENTLY IF EXISTS "documents_status_idx";
          CREATE INDEX CONCURRENTLY IF NOT EXISTS "documents_other_idx" ON "documents" ("other");
        `),
        "drop-object",
      );
    });

    it("ignores stored-routine bodies", () => {
      // CREATE FUNCTION only stores the body; nothing in it runs during the
      // migration.
      expectClean(
        findingsIn(`
          CREATE OR REPLACE FUNCTION "archive_all"() RETURNS void AS $$
          BEGIN
            DELETE FROM "documents";
            UPDATE "documents" SET "status" = 'archived';
          END
          $$ LANGUAGE plpgsql;
        `),
      );
    });
  });

  describe("access-control rules", () => {
    it("flags broad grants: PUBLIC, ALL, GRANT OPTION, role membership, defaults", () => {
      for (const grant of [
        `GRANT SELECT ON "documents" TO PUBLIC;`,
        `GRANT ALL ON "documents" TO "reporting";`,
        `GRANT SELECT ON "documents" TO "reporting" WITH GRANT OPTION;`,
        `GRANT "stella_reader" TO "reporting";`,
        `GRANT pg_read_all_data TO "reporting";`,
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "reporting";`,
      ]) {
        expectFinding(findingsIn(grant), "grant-privileges");
      }
    });

    it("allows routine table grants to a named role and role-scoped true policies", () => {
      expectClean(
        findingsIn(`
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "documents" TO stella;
          GRANT SELECT (id, name) ON "documents" TO "reporting";
          GRANT USAGE ON SCHEMA public TO "reporting";
          CREATE POLICY "documents_ingestion" ON "documents"
            AS PERMISSIVE FOR ALL TO "stella_ingestion"
            USING (true) WITH CHECK (true);
        `),
      );
    });

    it("flags policy changes and privilege escalation surfaces", () => {
      expectFinding(
        findingsIn(
          `CREATE POLICY "documents_all" ON "documents" FOR SELECT TO PUBLIC USING (true);`,
        ),
        "permissive-policy",
      );
      // No USING and no WITH CHECK defaults to permitting every row for PUBLIC.
      expectFinding(
        findingsIn(`CREATE POLICY "documents_open" ON "documents";`),
        "permissive-policy",
      );
      expectFinding(
        findingsIn(
          `ALTER POLICY "documents_select" ON "documents" USING (true);`,
        ),
        "alter-policy",
      );
      expectFinding(
        findingsIn(
          `CREATE POLICY "documents_all" ON "documents" FOR SELECT USING (true);`,
        ),
        "permissive-policy",
      );
      expectFinding(
        findingsIn(`
          CREATE FUNCTION "lookup"() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
            SELECT 1;
          $$;
        `),
        "security-definer",
      );
      expectFinding(
        findingsIn(`ALTER TABLE "documents" NO FORCE ROW LEVEL SECURITY;`),
        "disable-row-level-security",
      );
    });

    it("allows REVOKE, which only tightens access", () => {
      expectClean(findingsIn(`REVOKE ALL ON "documents" FROM PUBLIC;`));
    });
  });

  describe("acknowledgements", () => {
    it.each([" ", "\n", "\n  "])(
      "a function header owns its review independently of body layout (%j)",
      (separator) => {
        const sql = `-- stella-migration-safety: reviewed security-definer - Reviewed fixed read-only helper privileges
CREATE FUNCTION probe() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$${separator}SELECT 1;${separator}$$;`;
        const statements = parseMigrationStatements(sql);
        const header = statements.findIndex(
          (statement) =>
            statement.enclosingLine === undefined &&
            statement.text.includes("SECURITY DEFINER"),
        );
        expect(header).toBeGreaterThanOrEqual(0);
        expect(
          statements.some((statement) => statement.enclosingLine !== undefined),
        ).toBe(true);
        expect(findingsIn(sql)).toEqual([]);
        expect(reviewedMigrationStatements(sql).get(header)).toEqual(
          new Set(["security-definer"]),
        );
      },
    );

    it("a review inside a function body cannot approve its header", () => {
      const sql = `CREATE FUNCTION probe() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$
-- stella-migration-safety: reviewed security-definer - This marker belongs only inside the body
SELECT 1;
$$;`;
      expect(findingsIn(sql).map(({ ruleId }) => ruleId)).toContain(
        "security-definer",
      );
    });

    it("a nested statement retains its own preceding review", () => {
      const sql = `DO $$
-- stella-migration-safety: reviewed drop-object - Remove the retired table after the contract step
BEGIN DROP TABLE retired; END
$$;`;
      expect(findingsIn(sql)).toEqual([]);
    });

    it("an enclosing review cannot approve a different nested rule", () => {
      const sql = `-- stella-migration-safety: reviewed unbounded-update - Reviewed small bounded maintenance operation
DO $$ BEGIN UPDATE probe SET title = 'updated'; DROP TABLE retired; END $$;`;
      const rules = findingsIn(sql).map(({ ruleId }) => ruleId);
      expect(rules).not.toContain("unbounded-update");
      expect(rules).toContain("drop-object");
    });

    it("clears a finding when the acknowledgement names its rule", () => {
      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed delete-data - table has under ten rows
          DELETE FROM "documents";
        `),
      );
    });

    it("clears several rules on one statement", () => {
      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-column, disable-trigger - column unused
          -- since v0.7; trigger re-enabled in the next statement after the rewrite
          ALTER TABLE "documents" DROP COLUMN "legacy_status", DISABLE TRIGGER ALL;
          ALTER TABLE "documents" ENABLE TRIGGER ALL;
        `),
      );
    });

    it("does not let an acknowledgement for one rule clear another", () => {
      expectFinding(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-object - rollback handled separately
          UPDATE "documents" SET "status" = 'archived';
        `),
        "unbounded-update",
      );
    });

    it("scopes an acknowledgement to the statement directly below it", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed drop-object - replaced by documents_v2
        DROP TABLE "documents_old";
        DROP TABLE "documents";
      `);

      expectFinding(result, "drop-object");
      expect(
        ruleIdsOf(result).filter((ruleId) => ruleId === "drop-object"),
      ).toHaveLength(1);
    });

    it("lets an acknowledgement above a DO block cover its inner statements", () => {
      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed delete-data - guarded by the row
          -- count check inside the block
          DO $$
          BEGIN
            IF (SELECT count(*) FROM "documents") < 100 THEN
              DELETE FROM "documents";
            END IF;
          END
          $$;
        `),
      );
    });

    it("counts a multi-line reason", () => {
      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-object - see
          -- the replacement table created in the previous migration
          DROP TABLE "documents_old";
        `),
      );
    });

    it("rejects a listed rule id that clears nothing on a multi-rule acknowledgement", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed drop-object, security-definer - replaced by documents_v2
        DROP TABLE "documents";
      `);

      expectFinding(result, "unused-acknowledgement");
      expect(messagesOf(result)).toContain(
        "acknowledgement for security-definer",
      );
    });

    it("rejects an acknowledgement that clears nothing", () => {
      expectFinding(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-object - nothing here drops anything
          ALTER TABLE "documents" ADD COLUMN "status" text;
        `),
        "unused-acknowledgement",
      );
    });

    it("rejects an unknown rule id, including the retired category names", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed destructive-change - replaced by documents_v2
        DROP TABLE "documents";
      `);

      expectFinding(result, "unknown-acknowledgement-rule");
      expectFinding(result, "drop-object");
    });

    it("rejects a reason that is too short", () => {
      expectFinding(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-object - ok
          DROP TABLE "documents";
        `),
        "acknowledgement-reason-too-short",
      );
    });

    it("rejects a malformed marker", () => {
      expectFinding(
        findingsIn(`
          -- stella-migration-safety: reviewed drop-object
          DROP TABLE "documents";
        `),
        "malformed-acknowledgement",
      );
    });
  });

  describe("masking", () => {
    const UNSAFE_FRAGMENTS = [
      `DROP TABLE "documents"`,
      `UPDATE "documents" SET "status" = 'x'`,
      `GRANT ALL ON "documents" TO PUBLIC`,
      `ON CONFLICT ("slug") DO NOTHING`,
      `DELETE FROM "documents"`,
      `SECURITY DEFINER`,
    ];

    const wrappers: ((fragment: string) => string)[] = [
      (fragment) => `SELECT 1; -- ${fragment}\n`,
      (fragment) => `SELECT 1; /* ${fragment} */`,
      (fragment) => `SELECT '${fragment.replace(/'/gu, "''")}';`,
      (fragment) => `SELECT E'${fragment.replace(/['\\]/gu, "\\$&")}';`,
      (fragment) => `SELECT 1 AS "${fragment.replace(/"/gu, '""')}";`,
      (fragment) => `SELECT $tag$${fragment}$tag$;`,
    ];

    const maskedSql = fc
      .tuple(
        fc.constantFrom(...UNSAFE_FRAGMENTS),
        fc.constantFrom(...wrappers),
        fc.constantFrom(...wrappers),
      )
      .map(
        ([fragment, first, second]) =>
          `${first(fragment)}\n${second(fragment)}`,
      );

    const executedSql = fc
      .tuple(
        fc.constantFrom(...UNSAFE_FRAGMENTS.slice(0, 5)),
        fc.constantFrom(...wrappers),
      )
      .map(([fragment, wrapper]) => {
        const executable = fragment.startsWith("ON CONFLICT")
          ? `INSERT INTO "documents" ("slug") VALUES ('x') ${fragment};`
          : `${fragment};`;
        return `${wrapper(fragment)}\n${executable}`;
      });

    it("never fires on unsafe SQL inside comments, literals, or identifiers", async () => {
      await assertProperty(
        "never fires on unsafe SQL inside comments, literals, or identifiers",
        fc.property(maskedSql, (sql) => {
          expect(findingsIn(sql)).toEqual([]);
        }),
        { numRuns: 30 },
      );
    });

    it("always fires on the same unsafe SQL when it executes", async () => {
      await assertProperty(
        "always fires on the same unsafe SQL when it executes",
        fc.property(executedSql, (sql) => {
          expect(findingsIn(sql).length).toBeGreaterThan(0);
        }),
        { numRuns: 20 },
      );
    });

    // Every rule case asserts the in-process verdict, so this one holds the
    // spawned CLI to it: no finding exactly when it prints no error and exits
    // 0.
    // timeout: ten spawns measure ~1 s; 30 s leaves a cold runner a margin
    // above 20x.
    it("the CLI reports exactly the in-process findings for drawn samples", async () => {
      for (const { value: sql, label } of [
        ...(await drawPropertySamples(maskedSql, { numRuns: 5 })).map(
          ({ value, label: drawn }) => ({ value, label: `maskedSql ${drawn}` }),
        ),
        ...(await drawPropertySamples(executedSql, { numRuns: 5 })).map(
          ({ value, label: drawn }) => ({
            value,
            label: `executedSql ${drawn}`,
          }),
        ),
      ]) {
        const findings = findingsIn(sql);
        const result = await runCheckerCliOnSource(`${TIMEOUTS}${sql}`);
        expect(result.exitCode, label).toBe(findings.length > 0 ? 1 : 0);
        expect(result.stderr === "", label).toBe(findings.length === 0);
        for (const { ruleId } of findings) {
          expect(result.stderr, label).toContain(`[${ruleId}]`);
        }
      }
    }, 30_000);
  });

  describe("high-volume-table-dml", () => {
    // The shape that outran the migration budget on a corpus-sized table: a
    // filtered UPDATE whose predicate the table cannot serve from an index.
    const CITATION_REOPEN = `
      WITH affected AS (
        SELECT "id", "citation_key"
          FROM "case_law_decisions"
         WHERE "decision_date" >= ((now() AT TIME ZONE 'UTC')::date + 2)
      )
      UPDATE "case_law_citations" c
         SET "resolution_status" = 'pending',
             "cited_decision_id" = NULL
       WHERE c."resolution_status" <> 'pending'
         AND (
              c."citing_decision_id" IN (SELECT "id" FROM affected)
           OR c."cited_decision_id" IN (SELECT "id" FROM affected)
           OR c."citation_key" IN (SELECT "citation_key" FROM affected)
         );
    `;

    it("rejects a filtered UPDATE of a high-volume table", () => {
      const result = findingsIn(CITATION_REOPEN);

      expectFinding(result, "high-volume-table-dml");
      expect(messagesOf(result)).toContain("online repair");
    });

    it("cannot be acknowledged", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed high-volume-table-dml - bounded by the date index, a handful of rows
        ${CITATION_REOPEN}
      `);

      expectFinding(result, "high-volume-table-dml");
      expectFinding(result, "unacknowledgeable-rule");
    });

    it("rejects DELETE, INSERT ... SELECT and MERGE against a registered table", () => {
      expectFinding(
        findingsIn(
          `DELETE FROM public."case_law_decisions" WHERE "id" = '00000000-0000-0000-0000-000000000000';`,
        ),
        "high-volume-table-dml",
      );
      // A qualifier with whitespace around its dot is the same relation.
      expectFinding(
        findingsIn(
          `UPDATE ONLY "public" . case_law_decisions SET "content_hash" = NULL WHERE "id" = 'x';`,
        ),
        "high-volume-table-dml",
      );
      expectFinding(
        findingsIn(`
          INSERT INTO case_law_search_documents ("decision_id")
          SELECT "id" FROM "case_law_decisions" WHERE "content_hash" IS NULL;
        `),
        "high-volume-table-dml",
      );
      expectFinding(
        findingsIn(`
          MERGE INTO "case_law_citations" c
          USING "case_law_decisions" d ON d."id" = c."cited_decision_id"
          WHEN MATCHED THEN UPDATE SET "resolution_status" = 'pending';
        `),
        "high-volume-table-dml",
      );
    });

    it("rejects UPDATE against an unregistered table in pre-deploy", () => {
      expectFinding(
        findingsIn(`
          UPDATE "case_law_polarity_rules"
             SET "source" = 'retired'
           WHERE "pattern" = 'x';
        `),
        "pre-deploy-update",
      );
    });

    it("allows DDL, seed rows and row locks on a registered table", () => {
      expectClean(
        findingsIn(`
          ALTER TABLE "case_law_citations" ADD COLUMN "note" text;
          INSERT INTO "case_law_decisions" ("id") VALUES ('x')
            ON CONFLICT ON CONSTRAINT "case_law_decisions_pkey" DO UPDATE SET "id" = 'x';
          SELECT "id" FROM "case_law_decisions" WHERE "id" = 'x' FOR UPDATE;
        `),
      );
    });

    it("rejects the index-job backfill that outran the migration budget", () => {
      // The trail carries one row per document per index operation and has no
      // index on `operation`, so this filtered UPDATE scans it whole. It is
      // registered now; the repair belongs to a bounded online pass.
      const result = findingsIn(`
        UPDATE "case_law_index_jobs"
          SET "detail" = "error_message", "error_message" = NULL
          WHERE "operation" = 'withdraw'
            AND "status" = 'succeeded'
            AND "error_message" IS NOT NULL;
      `);

      expectFinding(result, "high-volume-table-dml");
      expectFinding(
        findingsIn(`
          UPDATE "legislation_index_jobs"
            SET "detail" = "error_message", "error_message" = NULL
            WHERE "operation" = 'withdraw';
        `),
        "high-volume-table-dml",
      );
    });

    it("ignores the table name inside comments, strings and routine bodies", () => {
      expectClean(
        findingsIn(`
          -- UPDATE "case_law_citations" SET "resolution_status" = 'pending';
          /* DELETE FROM case_law_decisions; */
          INSERT INTO "audit_notes" ("body")
            VALUES ('UPDATE case_law_citations SET resolution_status = NULL');
          CREATE OR REPLACE FUNCTION repair_later() RETURNS void AS $$
            UPDATE "case_law_citations" SET "resolution_status" = 'pending';
          $$ LANGUAGE sql;
        `),
      );
    });
  });

  describe("code-owned-table-write", () => {
    // The seed that left clean and upgraded databases with different rows.
    const REGISTRATION_SWEEP_SEED = `
      INSERT INTO "scheduler_jobs" ("id", "task", "description", "schedule", "enabled", "next_run_at")
      VALUES ('auth.sweepRegistrations.hour', 'auth.sweepRegistrations', 'Delete expired unused registrations', '{"type":"interval","everyMs":3600000}', true, now())
      ON CONFLICT ON CONSTRAINT "scheduler_jobs_pkey" DO NOTHING;
    `;

    it("rejects the migration-seeded scheduler job", () => {
      const result = findingsIn(REGISTRATION_SWEEP_SEED);

      expectFinding(result, "code-owned-table-write");
      expectFinding(result, "volatile-data-write");
      expect(messagesOf(result)).toContain("DECLARED_SCHEDULER_JOBS");
    });

    it("cannot be acknowledged", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed code-owned-table-write - the boot sync upserts the same row anyway
        ${REGISTRATION_SWEEP_SEED}
      `);

      expectFinding(result, "code-owned-table-write");
      expectFinding(result, "unacknowledgeable-rule");
    });

    it("rejects every insert, update and merge of a code-owned table", () => {
      const writes = [
        `INSERT INTO "scheduler_jobs" ("id", "enabled") VALUES ('x.hour', true);`,
        `INSERT INTO public.scheduler_jobs ("id") SELECT 'x.hour' WHERE NOT EXISTS (SELECT 1 FROM "scheduler_jobs" WHERE "id" = 'x.hour');`,
        `UPDATE "scheduler_jobs" SET "enabled" = false WHERE "id" = 'x.hour';`,
        `UPDATE ONLY "public" . "scheduler_jobs" SET "schedule" = '{}' WHERE "id" = 'x.hour';`,
        `WITH retired AS (SELECT 'x.hour' AS id) UPDATE scheduler_jobs SET "enabled" = false FROM retired WHERE scheduler_jobs."id" = retired.id;`,
        `MERGE INTO "scheduler_jobs" j USING (VALUES ('x.hour')) v(id) ON j."id" = v.id WHEN NOT MATCHED THEN INSERT ("id") VALUES (v.id);`,
        `DO $$ BEGIN INSERT INTO "scheduler_jobs" ("id") VALUES ('x.hour'); END $$;`,
        // A comment is whitespace between any two tokens.
        `INSERT /* seed */ INTO "scheduler_jobs" ("id") VALUES ('x.hour');`,
        `INSERT -- seed\n INTO scheduler_jobs ("id") VALUES ('x.hour');`,
        `UPDATE /* a */ ONLY /* b */ "public" /* c */ . /* d */ "scheduler_jobs" SET "enabled" = false WHERE "id" = 'x.hour';`,
        `MERGE /* m */ INTO public./* t */scheduler_jobs j USING (VALUES ('x.hour')) v(id) ON j."id" = v.id WHEN NOT MATCHED THEN INSERT ("id") VALUES (v.id);`,
      ];

      for (const sql of writes) {
        expect([
          sql,
          findingsIn(sql).some(
            ({ ruleId }) => ruleId === "code-owned-table-write",
          ),
        ]).toEqual([sql, true]);
      }
    });

    it("allows deletes, DDL and mentions that write nothing", () => {
      expectClean(
        findingsIn(`
          -- stella-migration-safety: reviewed delete-data - one row by primary key, recreated from code at boot
          DELETE FROM "scheduler_jobs" WHERE "id" = 'auth.sweepRegistrations.hour';
          ALTER TABLE "scheduler_jobs" ADD COLUMN "note" text;
          SELECT "id" FROM "scheduler_jobs" WHERE "id" = 'x' FOR UPDATE;
          -- INSERT INTO "scheduler_jobs" ("id") VALUES ('x');
          INSERT INTO "audit_notes" ("body")
            VALUES ('UPDATE scheduler_jobs SET enabled = false');
          CREATE OR REPLACE FUNCTION reschedule_later() RETURNS void AS $$
            UPDATE "scheduler_jobs" SET "enabled" = false;
          $$ LANGUAGE sql;
        `),
      );
    });

    it("passes the migration that removes the seeded job", () => {
      const file =
        "apps/api/drizzle/20261004104000_unseed_registration_sweep_job/migration.sql";
      expectClean(checkSource(readFileSync(file, "utf-8"), file));
    });
  });

  describe("volatile-data-write", () => {
    const VOLATILE_VALUES = [
      "now()",
      "pg_catalog.now()",
      "NOW ()",
      "current_timestamp",
      "CURRENT_TIMESTAMP(3)",
      "current_date",
      "current_time",
      "localtimestamp",
      "localtime",
      "clock_timestamp()",
      "statement_timestamp()",
      "transaction_timestamp()",
      "timeofday()",
      "random()",
      "gen_random_uuid()",
      "uuid_generate_v4()",
      "uuidv7()",
    ];
    const WRITE_SHAPES = [
      (value: string) =>
        `INSERT INTO "practice_areas" ("slug", "created_at") VALUES ('corporate', ${value});`,
      (value: string) =>
        `INSERT INTO "practice_areas" ("id", "slug") SELECT ${value}, v.slug FROM (VALUES ('corporate')) v(slug);`,
      (value: string) =>
        `UPDATE "practice_areas" SET "updated_at" = ${value} WHERE "slug" = 'corporate';`,
      (value: string) =>
        `INSERT INTO "practice_areas" ("slug") VALUES ('corporate') ON CONFLICT ON CONSTRAINT "practice_areas_slug_unique" DO UPDATE SET "updated_at" = ${value};`,
      (value: string) =>
        `MERGE INTO "practice_areas" p USING (VALUES ('corporate')) v(slug) ON p."slug" = v.slug WHEN MATCHED THEN UPDATE SET "updated_at" = ${value};`,
      (value: string) =>
        `DO $$ BEGIN UPDATE "practice_areas" SET "updated_at" = ${value} WHERE "slug" = 'corporate'; END $$;`,
    ];

    it("rejects every volatile value in every row-writing shape", () => {
      for (const value of VOLATILE_VALUES) {
        for (const shape of WRITE_SHAPES) {
          const sql = shape(value);
          expect([
            sql,
            findingsIn(sql).some(
              ({ ruleId }) => ruleId === "volatile-data-write",
            ),
          ]).toEqual([sql, true]);
        }
      }
    });

    it("cannot be acknowledged", () => {
      const result = findingsIn(`
        -- stella-migration-safety: reviewed volatile-data-write - the column default is volatile anyway
        UPDATE "practice_areas" SET "updated_at" = now() WHERE "slug" = 'corporate';
      `);

      expectFinding(result, "volatile-data-write");
      expectFinding(result, "unacknowledgeable-rule");
    });

    it("allows volatile column defaults, DEFAULT writes, deletes and inert mentions", () => {
      expectClean(
        findingsIn(`
          CREATE TABLE "practice_area_notes" (
            "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            "created_at" timestamptz NOT NULL DEFAULT now()
          );
          ALTER TABLE "practice_areas" ADD COLUMN "seen_at" timestamptz DEFAULT clock_timestamp();
          ALTER TABLE "practice_areas" ALTER COLUMN "updated_at" SET DEFAULT current_timestamp;
          INSERT INTO "practice_areas" ("id", "slug", "created_at") VALUES (DEFAULT, 'corporate', DEFAULT);
          -- stella-migration-safety: reviewed delete-data - expired rows only, the sweeper deletes them anyway
          DELETE FROM "verification" WHERE "expires_at" < now();
          -- UPDATE "practice_areas" SET "updated_at" = now();
          INSERT INTO "audit_notes" ("body") VALUES ('set at now() by random()');
          CREATE OR REPLACE FUNCTION touch_practice_area() RETURNS trigger AS $$
          BEGIN
            UPDATE "practice_areas" SET "updated_at" = now() WHERE "id" = NEW."id";
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `),
      );
    });
  });

  describe("indexes on high-volume tables", () => {
    const head = headIndexLedger();
    if (!head.success) {
      panic(head.issues.map(formatIndexLedgerIssue).join(" "));
    }
    const tree = currentIndexReaderInput(head.ledger);
    const check = (
      input: Partial<Parameters<typeof checkIndexReaders>[0]> = {},
    ) => checkIndexReaders({ ...tree, baseLedger: null, ...input });
    const without = (names: readonly string[], name: string) =>
      names.filter((entry) => entry !== name);
    const indexNamed = (name: string) =>
      tree.indexes.find((index) => index.name === name) ??
      panic(`${name} is not an online index on a high-volume table`);

    it("passes on the tree, against its own ledger as the base", () => {
      expect(check({ baseLedger: tree.ledger })).toEqual([]);
    });

    // timeout: runs a script that reads the whole migration tree
    it(
      "passes on the tree from the command line",
      async () => {
        expectCliClean(await runIndexReadersCli());
      },
      CLI_TIMEOUT_MS,
    );

    // Every ledger entry is a real hit: without it the index fails the rule.
    it("flags each ledgered unproven index once its entry is gone", () => {
      expect(tree.ledger.unproven.length).toBeGreaterThan(0);
      for (const name of tree.ledger.unproven) {
        // A cutover's staged index is read under the final name too.
        const readBy = tree.indexes
          .filter((index) => (index.readerName ?? index.name) === name)
          .map((index) => expect.stringContaining(`${index.name} on `));
        expect(
          check({
            ledger: {
              ...tree.ledger,
              unproven: without(tree.ledger.unproven, name),
            },
          }),
        ).toEqual(readBy);
      }
    });

    it("keeps a pending index to its plan and to its ledger entry", () => {
      const pending = tree.indexes.filter((index) => index.pending === true);
      const scanned = pending.filter(
        ({ isUnique, name }) => !isUnique && tree.scannedIndexes.has(name),
      );
      const ledgered = pending.filter(({ name }) =>
        tree.ledger.unproven.includes(name),
      );
      expect(scanned.map(({ name }) => name)).toContain(
        "corpus_index_projection_states_created_seq_idx",
      );
      expect(ledgered.map(({ name }) => name)).toContain(
        "case_law_citations_polarity_pending_idx",
      );
      for (const { name, tableName } of scanned) {
        expect(
          check({
            scannedIndexes: new Set(
              [...tree.scannedIndexes].filter((entry) => entry !== name),
            ),
          }),
        ).toEqual([
          expect.stringContaining(`${name} on ${tableName} names no reader`),
        ]);
      }
      for (const { name, tableName } of ledgered) {
        expect(
          check({
            ledger: {
              ...tree.ledger,
              unproven: without(tree.ledger.unproven, name),
            },
          }),
        ).toEqual([
          expect.stringContaining(`${name} on ${tableName} names no reader`),
        ]);
      }
    });

    describe("awaiting their reader", () => {
      const awaited = {
        definitionBody: "ON public.case_law_decisions USING btree (id)",
        isUnique: false,
        name: "case_law_decisions_awaited_idx",
        pending: true,
        tableName: "case_law_decisions",
      };
      // Beside whatever the tree's own list holds.
      const listed = {
        indexes: [...tree.indexes, awaited],
        awaitingReader: [...tree.awaitingReader, awaited.name],
      };
      const list = (input: Partial<AwaitingReaderInput> = {}) =>
        checkAwaitingReader({
          ...tree,
          ...listed,
          awaitingReader: [awaited.name],
          base: null,
          releases: [],
          ...input,
        });
      const releases = (count: number) =>
        Array.from({ length: count }, (_, at) => ({
          ref: `v1.0.${count - at}`,
          awaitingReader: [awaited.name],
        }));

      it("excuses only a listed index whose entry is pending", () => {
        expect(check(listed)).toEqual([]);
        expect(list()).toEqual([]);
        const noReader = [
          expect.stringContaining(
            `${awaited.name} on ${awaited.tableName} names no reader`,
          ),
        ];
        expect(
          check({ ...listed, awaitingReader: tree.awaitingReader }),
        ).toEqual(noReader);
        const finalized = [...tree.indexes, { ...awaited, pending: false }];
        expect(check({ ...listed, indexes: finalized })).toEqual(noReader);
        expect(list({ indexes: finalized })).toEqual([
          expect.stringContaining("its entry is not pending"),
        ]);
      });

      it("finalizes a listed index only with a plan that scans it", () => {
        const indexes = [...tree.indexes, { ...awaited, pending: false }];
        expect(check({ indexes })).toHaveLength(1);
        expect(
          check({
            indexes,
            scannedIndexes: new Set([...tree.scannedIndexes, awaited.name]),
          }),
        ).toEqual([]);
      });

      it("refuses a name that waits for nothing", () => {
        const [ledgered] = tree.ledger.unproven;
        if (ledgered === undefined) {
          panic("The ledger lists no unproven index");
        }
        const refusals: readonly [Partial<AwaitingReaderInput>, string][] = [
          [{ indexes: tree.indexes }, "no online index"],
          [
            { indexes: [...tree.indexes, { ...awaited, isUnique: true }] },
            "a unique index needs no reader",
          ],
          [
            { scannedIndexes: new Set([awaited.name]) },
            "a query-plan contract scans it",
          ],
          [
            {
              ledger: {
                ...tree.ledger,
                unproven: [...tree.ledger.unproven, awaited.name],
              },
            },
            "lists it",
          ],
        ];
        for (const [input, reason] of refusals) {
          expect(list(input)).toEqual([
            expect.stringMatching(
              new RegExp(`lists ${awaited.name}, but .*${reason}`, "u"),
            ),
          ]);
        }
      });

      it("never lists an index the base held to a plan or to the ledger", () => {
        const base = {
          awaitingReader: [],
          onlineIndexes: new Set<string>(),
          scannedIndexes: new Set<string>(),
          ledger: null,
        };
        expect(list({ base })).toEqual([]);
        expect(list({ base: { ...base, onlineIndexes: null } })).toEqual([]);
        const refused = [
          expect.stringContaining(`gained ${awaited.name}, which the base`),
        ];
        const built = { ...base, onlineIndexes: new Set([awaited.name]) };
        expect(list({ base: built })).toEqual(refused);
        // An index the base already listed keeps its place.
        expect(
          list({ base: { ...built, awaitingReader: [awaited.name] } }),
        ).toEqual([]);
        expect(
          list({ base: { ...base, scannedIndexes: new Set([awaited.name]) } }),
        ).toEqual(refused);
        for (const ledger of [
          { unproven: [awaited.name] },
          { schemaUnproven: [awaited.name] },
        ]) {
          expect(list({ base: { ...base, ledger } })).toEqual(refused);
        }
      });

      it("reads the list at the newest promoted releases, newest first", () => {
        // Release v1.0.N is promoted on day N; the newest is never promoted.
        const promoted = AWAITING_READER_RELEASES + 2;
        const manifest = Object.fromEntries([
          ["_note", "Publication times."],
          ...Array.from({ length: promoted }, (_, at) => [
            `v1.0.${at + 1}`,
            `2026-01-${String(at + 1).padStart(2, "0")}T00:00:00Z`,
          ]),
          [`v1.0.${promoted + 1}`, null],
        ]);
        const read: string[] = [];
        const shipped = releasesAwaitingReader({
          manifest,
          readAt: (release) => {
            read.push(release);
            return [`${release}_idx`];
          },
        });
        const newest = Array.from(
          { length: AWAITING_READER_RELEASES },
          (_, at) => `v1.0.${promoted - at}`,
        );
        // No older tag is read, so no checkout fetches one.
        expect(read).toEqual(newest);
        expect(shipped).toEqual(
          newest.map((ref) => ({ ref, awaitingReader: [`${ref}_idx`] })),
        );
        expect(() =>
          releasesAwaitingReader({ manifest: {}, readAt: () => [] }),
        ).toThrow("no promoted release");
      });

      it("fails once the bound of promoted releases shipped it", () => {
        expect(
          list({ releases: releases(AWAITING_READER_RELEASES - 1) }),
        ).toEqual([]);
        expect(list({ releases: releases(AWAITING_READER_RELEASES) })).toEqual([
          expect.stringContaining(
            `${awaited.name} waits for its reader since v1.0.1, and ${AWAITING_READER_RELEASES} promoted releases`,
          ),
        ]);
      });

      it("reads the list as sorted index names, once each", () => {
        expect(parseAwaitingReader(["a_idx", "b_idx"], "list")).toEqual([
          "a_idx",
          "b_idx",
        ]);
        for (const malformed of [
          {},
          [1],
          [""],
          ["a_idx", "a_idx"],
          ["b_idx", "a_idx"],
        ]) {
          expect(() => parseAwaitingReader(malformed, "list")).toThrow("list");
        }
      });

      it("reads a commit's list and plans, and none where the files are absent", () => {
        // Git knows its empty tree in every checkout, a shallow one included.
        const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        expect(readAwaitingReaderAt(emptyTree)).toEqual([]);
        expect(readScannedIndexesAt(emptyTree).size).toBe(0);
        expect(readOnlineIndexesAt(emptyTree)).toBeNull();
        expect(readScannedIndexesAt("HEAD").size).toBeGreaterThan(0);
        expect(() => readAwaitingReaderAt("no-such-commit")).toThrow(
          "Cannot read",
        );
      });
    });

    it("reads a cutover's staged index under its final name", () => {
      const staged = tree.indexes.find(
        ({ readerName }) => readerName !== undefined,
      );
      if (staged?.readerName === undefined) {
        panic("No cutover stages an index on a high-volume table");
      }
      const final = staged.readerName;
      const ledger = {
        ...tree.ledger,
        unproven: without(tree.ledger.unproven, final),
      };
      expect(
        check({
          ledger,
          scannedIndexes: new Set([...tree.scannedIndexes, final]),
        }),
      ).toEqual([]);
      expect(
        check({
          ledger: {
            ...tree.ledger,
            unproven: [...tree.ledger.unproven, staged.name],
          },
        }),
      ).toEqual([expect.stringContaining(`lists ${staged.name} as unproven`)]);
    });

    it("reads no stamped column inside a string literal", () => {
      const read = indexNamed("corpus_index_projection_states_created_seq_idx");
      const literal = {
        ...read,
        definitionBody: `ON public.${read.tableName} USING btree (((payload ->> 'updated_at'::text)))`,
      };
      expect(
        check({
          indexes: [...tree.indexes, literal],
          stampedColumns: new Map([[read.tableName, ["updated_at"]]]),
        }).filter((problem) => problem.startsWith(`${read.name} on`)),
      ).toEqual([]);
      expect(
        check({
          indexes: [
            ...tree.indexes,
            {
              ...literal,
              definitionBody: `ON public.${read.tableName} USING btree (updated_at)`,
            },
          ],
          stampedColumns: new Map([[read.tableName, ["updated_at"]]]),
        }).filter((problem) => problem.startsWith(`${read.name} on`)),
      ).toEqual([expect.stringContaining("reads updated_at")]);
    });

    it("flags each ledgered index on an every-update column once its entry is gone", () => {
      expect(tree.ledger.stamped).toContain(
        "case_law_decisions_updated_id_idx",
      );
      for (const name of tree.ledger.stamped) {
        expect(
          check({
            ledger: {
              ...tree.ledger,
              stamped: without(tree.ledger.stamped, name),
            },
          }),
        ).toEqual([
          expect.stringMatching(
            new RegExp(
              `^${name} on .* reads updated_at, which every update stamps`,
              "u",
            ),
          ),
        ]);
      }
    });

    it("accepts a new index a committed plan scans, and flags it unscanned", () => {
      // A real scanned index, under a name the ledger does not know.
      const read = indexNamed("corpus_index_projection_states_created_seq_idx");
      expect(tree.scannedIndexes.has(read.name)).toBe(true);
      const added = { ...read, name: "corpus_index_projection_states_new_idx" };
      expect(check({ indexes: [...tree.indexes, added] })).toEqual([
        expect.stringContaining(
          `${added.name} on ${read.tableName} names no reader`,
        ),
      ]);
      expect(
        check({
          indexes: [...tree.indexes, added],
          scannedIndexes: new Set([...tree.scannedIndexes, added.name]),
        }),
      ).toEqual([]);
    });

    it("never asks a unique index for a reader", () => {
      const unique = tree.indexes.find(
        ({ isUnique, name }) => isUnique && !tree.scannedIndexes.has(name),
      );
      expect(unique).toBeDefined();
      expect(check().join("\n")).not.toContain(unique?.name ?? "");
    });

    it("refuses a stale entry and a ledger that grows", () => {
      const [first] = tree.ledger.unproven;
      if (first === undefined) {
        panic("The ledger lists no unproven index");
      }
      expect(
        check({ scannedIndexes: new Set([...tree.scannedIndexes, first]) }),
      ).toEqual([expect.stringContaining(`lists ${first} as unproven`)]);
      expect(
        check({
          baseLedger: {
            ...tree.ledger,
            unproven: without(tree.ledger.unproven, first),
          },
        }),
      ).toEqual([expect.stringContaining(`gained ${first}`)]);
    });

    // timeout: the same limit for every case that runs a script
    it(
      "refuses a malformed invocation",
      async () => {
        const { exitCode } = await runIndexReadersCli("--base");
        expect(exitCode).toBe(2);
      },
      CLI_TIMEOUT_MS,
    );

    describe("built by a schema migration", () => {
      const schemaIndexNamed = (name: string) =>
        tree.schemaIndexes.find((index) => index.name === name) ??
        panic(`${name} is not a schema index on a high-volume table`);

      it("holds every schema index no online migration builds", () => {
        const online = new Set(tree.indexes.map(({ name }) => name));
        expect(tree.schemaIndexes.length).toBeGreaterThan(0);
        expect(
          tree.schemaIndexes.filter(({ name }) => online.has(name)),
        ).toEqual([]);
      });

      it("accepts a schema index a committed plan scans, and flags it unscanned", () => {
        const read = schemaIndexNamed("case_law_decisions_created_at_idx");
        expect(read.isUnique).toBe(false);
        expect(tree.scannedIndexes.has(read.name)).toBe(true);
        expect(tree.ledger.schemaUnproven).not.toContain(read.name);
        expect(
          check({
            scannedIndexes: new Set(
              [...tree.scannedIndexes].filter((name) => name !== read.name),
            ),
          }),
        ).toEqual([
          expect.stringContaining(
            `${read.name} on ${read.tableName} names no reader`,
          ),
        ]);
      });

      it("flags each ledgered unproven schema index once its entry is gone", () => {
        expect(tree.ledger.schemaUnproven).toContain(
          "case_law_decisions_case_number_idx",
        );
        for (const name of tree.ledger.schemaUnproven) {
          expect(
            check({
              ledger: {
                ...tree.ledger,
                schemaUnproven: without(tree.ledger.schemaUnproven, name),
              },
            }),
          ).toEqual([expect.stringContaining(`${name} on `)]);
        }
      });

      it("flags each ledgered schema index on an every-update column once its entry is gone", () => {
        // An expression key names the column too.
        expect(
          schemaIndexNamed("case_law_decisions_textless_detail_recheck_idx")
            .definitionBody,
        ).toContain('coalesce("textless_detail_rechecked_at", "updated_at")');
        for (const name of tree.ledger.schemaStamped) {
          expect(
            check({
              ledger: {
                ...tree.ledger,
                schemaStamped: without(tree.ledger.schemaStamped, name),
              },
            }),
          ).toEqual([
            expect.stringMatching(
              new RegExp(
                `^${name} on .* reads updated_at, which every update stamps`,
                "u",
              ),
            ),
          ]);
        }
      });

      it("refuses a stale schema entry and one listed in the online section", () => {
        const read = schemaIndexNamed("case_law_decisions_created_at_idx");
        const [first] = tree.ledger.schemaUnproven;
        if (first === undefined) {
          panic("The ledger lists no unproven schema index");
        }
        expect(
          check({
            ledger: {
              ...tree.ledger,
              schemaUnproven: [...tree.ledger.schemaUnproven, read.name],
            },
          }),
        ).toEqual([
          expect.stringContaining(`lists ${read.name} as schemaUnproven`),
        ]);
        expect(
          check({
            ledger: {
              ...tree.ledger,
              unproven: [...tree.ledger.unproven, first],
              schemaUnproven: without(tree.ledger.schemaUnproven, first),
            },
          }),
        ).toEqual([
          // Gone from the online indexes, the entry still is no evidence
          // that nothing read the index.
          expect.stringMatching(
            new RegExp(
              `lists ${first} as unproven, but no online index .*no query-plan contract proves a reader yet, not that nothing reads the index, so dropping one needs production scan evidence`,
              "u",
            ),
          ),
          expect.stringContaining(`${first} on `),
        ]);
      });

      it("creates a section once, then only lets it shrink", () => {
        const [first] = tree.ledger.schemaUnproven;
        const [stamped] = tree.ledger.schemaStamped;
        if (first === undefined || stamped === undefined) {
          panic("The ledger lists no unproven or stamped schema index");
        }
        const [online] = tree.ledger.unproven;
        if (online === undefined) {
          panic("The ledger lists no unproven online index");
        }
        const beforeSections = {
          unproven: tree.ledger.unproven,
          stamped: tree.ledger.stamped,
        };
        expect(check({ baseLedger: beforeSections })).toEqual([]);
        expect(
          check({
            baseLedger: {
              stamped: tree.ledger.stamped,
              schemaUnproven: tree.ledger.schemaUnproven,
              schemaStamped: tree.ledger.schemaStamped,
            },
          }),
        ).toEqual([]);
        // Creating the schema sections lets no online entry in.
        expect(
          check({
            baseLedger: {
              ...beforeSections,
              unproven: without(tree.ledger.unproven, online),
            },
          }),
        ).toEqual([expect.stringContaining(`gained ${online}`)]);
        expect(
          check({
            baseLedger: {
              ...tree.ledger,
              schemaUnproven: without(tree.ledger.schemaUnproven, first),
            },
          }),
        ).toEqual([expect.stringContaining(`gained ${first}`)]);
        expect(
          check({
            baseLedger: {
              ...tree.ledger,
              schemaStamped: without(tree.ledger.schemaStamped, stamped),
            },
          }),
        ).toEqual([expect.stringContaining(`gained ${stamped}`)]);
        // An index rebuilt online under its own name keeps its entry.
        expect(
          check({
            baseLedger: {
              ...tree.ledger,
              unproven: [...tree.ledger.unproven, first],
              schemaUnproven: without(tree.ledger.schemaUnproven, first),
            },
          }),
        ).toEqual([]);
      });
    });

    describe("the ledger file", () => {
      const issuesOf = (value: unknown) => {
        const parsed = parseIndexLedger(value);
        return parsed.success
          ? []
          : parsed.issues.map((issue) => ({
              key: issue.key,
              text: formatIndexLedgerIssue(issue),
            }));
      };

      it("holds exactly the four sections", () => {
        expect(issuesOf(tree.ledger)).toEqual([]);
      });

      it("refuses a missing section", () => {
        const { schemaStamped, ...rest } = tree.ledger;
        expect(schemaStamped.length).toBeGreaterThan(0);
        expect(issuesOf(rest)).toEqual([
          {
            key: "schemaStamped",
            text: expect.stringContaining(
              "section schemaStamped is missing; the ledger holds exactly unproven, stamped, schemaUnproven, schemaStamped",
            ),
          },
        ]);
      });

      it("refuses an unknown section, such as an earlier name", () => {
        expect(
          issuesOf({ ...tree.ledger, unread: tree.ledger.unproven }),
        ).toEqual([
          {
            key: "unread",
            text: expect.stringContaining(
              "section unread is not a ledger section",
            ),
          },
        ]);
      });

      it("refuses an entry that is not an index name", () => {
        expect(
          issuesOf({ ...tree.ledger, stamped: [...tree.ledger.stamped, 7] }),
        ).toEqual([
          {
            key: "stamped",
            text: expect.stringContaining(
              "section stamped holds an entry that is not an index name",
            ),
          },
        ]);
      });

      it("refuses an index listed twice in one section", () => {
        const [first] = tree.ledger.schemaUnproven;
        if (first === undefined) {
          panic("The ledger lists no unproven schema index");
        }
        expect(
          issuesOf({
            ...tree.ledger,
            schemaUnproven: [...tree.ledger.schemaUnproven, first],
          }),
        ).toEqual([
          {
            key: "schemaUnproven",
            text: expect.stringContaining(
              `section schemaUnproven lists ${first} more than once`,
            ),
          },
        ]);
      });

      it("refuses a ledger that is not an object of sections", () => {
        expect(issuesOf("unproven")).toEqual([
          {
            key: null,
            text: expect.stringContaining(
              "is not an object of ledger sections",
            ),
          },
        ]);
      });
    });
  });
});
