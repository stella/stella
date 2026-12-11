import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import { provisionCitationCheckNames } from "@/api/lib/case-law/provision-state-backfill/citation-checks";

import { EARLIER_NOT_VALID_CONSTRAINTS } from "./earlier-not-valid-constraint-validation";
import { entityFeatureGateMetadata } from "./entity-feature-gate-metadata";
import { ENTITY_FEATURE_GATE_CONSTRAINT_NAMES } from "./entity-feature-gate-repair";
import { ONLINE_MIGRATION_ENTRIES } from "./online-migration-registry";
import { ONLINE_CONSTRAINT_VALIDATIONS } from "./online-migrations";
import * as schema from "./schema";
import { schemaTables } from "./schema-tables";
import { CORPUS_INDEX_JOB_SUCCEEDED_CHECKS } from "./schema/corpus-index-jobs";

const DRIZZLE = new URL("../../drizzle/", import.meta.url);

const NOT_VALID = /\bNOT\s+VALID\b/iu;
const DOLLAR_TAG = /^\$(?:[A-Z_a-z]\w*)?\$/u;
const DO_BLOCK = /^\s*DO(?:\s+LANGUAGE\s+\w+)?\s*$/iu;

type Scanned = {
  /** The statements that run, with comments and literals blanked out. */
  statements: string[];
  /** Literals and bodies that hold NOT VALID: SQL this scan cannot read. */
  opaque: string[];
};

/** The index of the quote that closes the literal opened at `start`. */
const literalEnd = (sql: string, start: number, backslash: boolean) => {
  let index = start + 1;
  while (index < sql.length) {
    if (backslash && sql[index] === "\\") {
      index += 2;
    } else if (sql[index] === "'" && sql[index + 1] === "'") {
      index += 2;
    } else if (sql[index] === "'") {
      return index;
    } else {
      index += 1;
    }
  }
  return sql.length;
};

/** The index after the comment opened at `start`; block comments nest. */
const commentEnd = (sql: string, start: number) => {
  if (sql.startsWith("--", start)) {
    const end = sql.indexOf("\n", start);
    return end === -1 ? sql.length : end;
  }
  let depth = 0;
  let index = start;
  while (index < sql.length) {
    if (sql.startsWith("/*", index)) {
      depth += 1;
      index += 2;
    } else if (sql.startsWith("*/", index)) {
      depth -= 1;
      index += 2;
      if (depth === 0) {
        return index;
      }
    } else {
      index += 1;
    }
  }
  return sql.length;
};

/**
 * Splits SQL into the statements it runs. Comments, string literals and
 * quoted identifiers cannot name or end a statement. A DO block's body runs,
 * so its statements count; any other dollar-quoted body (a function, a
 * literal) runs later or never, so it is read as opaque.
 */
const scan = (sql: string): Scanned => {
  const statements: string[] = [];
  const opaque: string[] = [];
  let current = "";
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (sql.startsWith("--", index) || sql.startsWith("/*", index)) {
      index = commentEnd(sql, index);
      current += " ";
    } else if (char === "'") {
      const end = literalEnd(sql, index, /(?:^|\W)E$/iu.test(current));
      const literal = sql.slice(index, end + 1);
      if (NOT_VALID.test(literal)) {
        opaque.push(literal);
      }
      index = end + 1;
      current += "''";
    } else if (char === '"') {
      let end = sql.indexOf('"', index + 1);
      while (end !== -1 && sql[end + 1] === '"') {
        end = sql.indexOf('"', end + 2);
      }
      const close = end === -1 ? sql.length : end + 1;
      current += sql.slice(index, close);
      index = close;
    } else if (char === "$" && !/[\w$]$/u.test(current)) {
      const tag = DOLLAR_TAG.exec(sql.slice(index, index + 64))?.[0];
      if (tag === undefined) {
        current += char;
        index += 1;
        continue;
      }
      const start = index + tag.length;
      const close = sql.indexOf(tag, start);
      const body = sql.slice(start, close === -1 ? sql.length : close);
      if (DO_BLOCK.test(current)) {
        const inner = scan(body);
        statements.push(...inner.statements);
        opaque.push(...inner.opaque);
      } else if (NOT_VALID.test(body)) {
        opaque.push(body.trim());
      }
      index = close === -1 ? sql.length : close + tag.length;
      current += " ";
    } else if (char === ";") {
      statements.push(current);
      current = "";
      index += 1;
    } else {
      current += char;
      index += 1;
    }
  }
  statements.push(current);
  return { statements, opaque };
};

/** Splits on the commas outside parentheses. */
const clausesOf = (text: string): string[] => {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  // UTF-16 indexes, the ones `slice` takes.
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      clauses.push(text.slice(start, index));
      start = index + 1;
    }
  }
  clauses.push(text.slice(start));
  return clauses;
};

const TABLE = String.raw`(?:"?public"?\s*\.\s*)?"?(\w+)"?`;
const IDENTIFIER = String.raw`(?:"([^"]+)"|(\w+))`;
const ALTER_TABLE = new RegExp(
  String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE}(?=\s)([\s\S]*)$`,
  "iu",
);
const DROP_TABLE = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]*)$/iu;
const DROPPED_TABLE = new RegExp(String.raw`^\s*${TABLE}`, "iu");
const CONSTRAINT_CLAUSE = new RegExp(
  String.raw`^\s*(ADD|DROP|VALIDATE)\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?${IDENTIFIER}([\s\S]*)$`,
  "iu",
);
const RENAME_CONSTRAINT = new RegExp(
  String.raw`^\s*RENAME\s+CONSTRAINT\s+${IDENTIFIER}\s+TO\s+${IDENTIFIER}`,
  "iu",
);
const RENAME_TABLE = /^\s*RENAME\s+TO\s+"?(\w+)"?/iu;

type Migration = { name: string; sql: string };

type Replay = {
  /** `table.constraint` keys left NOT VALID, with the migration that did. */
  owed: Map<string, string>;
  /** NOT VALID constraints the replay cannot attribute to a name. */
  unreadable: string[];
};

/**
 * Which constraints the migrations leave NOT VALID, replayed in order: a NOT
 * VALID add owes a validation, and a valid add, a drop, a VALIDATE or a drop
 * of its table settles it.
 */
const replay = (migrations: readonly Migration[]): Replay => {
  const owed = new Map<string, string>();
  const unreadable: string[] = [];
  const forgetTable = (table: string) => {
    for (const key of [...owed.keys()]) {
      if (key.startsWith(`${table}.`)) {
        owed.delete(key);
      }
    }
  };
  for (const migration of migrations) {
    const { statements, opaque } = scan(migration.sql);
    unreadable.push(...opaque.map((text) => `${migration.name}: ${text}`));
    for (const statement of statements) {
      const altered = ALTER_TABLE.exec(statement);
      if (altered === null) {
        const dropped = DROP_TABLE.exec(statement);
        if (dropped !== null) {
          for (const name of clausesOf(dropped[1] ?? "")) {
            const table = DROPPED_TABLE.exec(name)?.[1];
            if (table !== undefined) {
              forgetTable(table);
            }
          }
        } else if (NOT_VALID.test(statement)) {
          unreadable.push(`${migration.name}: ${statement.trim()}`);
        }
        continue;
      }
      const [, table = "", body = ""] = altered;
      for (const clause of clausesOf(body)) {
        const constraint = CONSTRAINT_CLAUSE.exec(clause);
        if (constraint !== null) {
          const [, verb = "", quoted, bare, rest = ""] = constraint;
          const key = `${table}.${quoted ?? bare ?? ""}`;
          if (verb.toUpperCase() === "ADD" && NOT_VALID.test(rest)) {
            owed.set(key, migration.name);
          } else {
            owed.delete(key);
          }
          continue;
        }
        const renamed = RENAME_CONSTRAINT.exec(clause);
        if (renamed !== null) {
          const [, fromQuoted, fromBare, toQuoted, toBare] = renamed;
          const from = `${table}.${fromQuoted ?? fromBare ?? ""}`;
          const source = owed.get(from);
          owed.delete(from);
          if (source !== undefined) {
            owed.set(`${table}.${toQuoted ?? toBare ?? ""}`, source);
          }
          continue;
        }
        const movedTo = RENAME_TABLE.exec(clause)?.[1];
        if (movedTo !== undefined) {
          for (const [key, source] of [...owed]) {
            if (key.startsWith(`${table}.`)) {
              owed.delete(key);
              owed.set(`${movedTo}.${key.slice(table.length + 1)}`, source);
            }
          }
          continue;
        }
        if (NOT_VALID.test(clause)) {
          unreadable.push(`${migration.name}: ${clause.trim()}`);
        }
      }
    }
  }
  return { owed, unreadable };
};

const readMigrations = (): Migration[] =>
  readdirSync(DRIZZLE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .toSorted()
    .map((name) => ({
      name,
      sql: readFileSync(new URL(`${name}/migration.sql`, DRIZZLE), "utf-8"),
    }));

/**
 * NOT VALID constraints that migrations before this check left without an
 * online validation, each with what has to settle before one is added.
 * Shrink-only: give one an online validation (or validate it in a migration)
 * and remove it here.
 */
const AWAITING_VALIDATION: ReadonlyMap<string, string> = new Map();

// timeout: deriving the gate graph from the whole schema and reading every migration is synchronous work of a few seconds on a cold runner.
test("every NOT VALID constraint the migrations leave is validated by an online step", () => {
  const owned = new Set(
    ONLINE_CONSTRAINT_VALIDATIONS.map(
      ({ tableName, constraintName }) => `${tableName}.${constraintName}`,
    ),
  );
  // The entity feature gate repair validates its checks on every relation of
  // the gate graph, and reads as incomplete while one is NOT VALID.
  for (const { tableName } of entityFeatureGateMetadata(schemaTables(schema))) {
    for (const constraintName of ENTITY_FEATURE_GATE_CONSTRAINT_NAMES) {
      owned.add(`${tableName}.${constraintName}`);
    }
  }
  // The provision state backfill validates every CHECK of the citation table
  // as its last step, and the index job detail backfill validates the
  // succeeded-row checks of both trails once it has moved their old rows;
  // both read their completion back from the catalog.
  for (const constraintName of provisionCitationCheckNames()) {
    owned.add(`case_law_provision_citations.${constraintName}`);
  }
  for (const [tableName, constraintName] of Object.entries(
    CORPUS_INDEX_JOB_SUCCEEDED_CHECKS,
  )) {
    owned.add(`${tableName}.${constraintName}`);
  }
  const { owed, unreadable } = replay(readMigrations());
  // A constraint this replay cannot name cannot be checked: name it, and add
  // it in SQL that runs as written.
  expect(unreadable).toEqual([]);
  // The earlier constraints are listed by hand: each must still be one the
  // migrations leave NOT VALID, not dropped or renamed since.
  expect(
    EARLIER_NOT_VALID_CONSTRAINTS.map(
      ({ tableName, constraintName }) => `${tableName}.${constraintName}`,
    ).filter((key) => !owed.has(key)),
  ).toEqual([]);
  const unowned = [...owed.keys()].filter((key) => !owned.has(key)).toSorted();
  expect(unowned.filter((key) => !AWAITING_VALIDATION.has(key))).toEqual([]);
  expect(
    [...AWAITING_VALIDATION.keys()].filter((key) => !unowned.includes(key)),
  ).toEqual([]);
}, 30_000);

// Pre-existing constraint re-widened under the legacy catch-all entry before
// this guard landed; any later re-widening of the same constraint still fails.
const PREEXISTING_REWIDENED_CONSTRAINTS = new Map<string, string>([
  [
    "case_law_index_jobs.case_law_index_jobs_operation_values",
    "20261210161033_case_law_index_job_removal_record",
  ],
]);

// An entry older than the migration that last re-added its constraint NOT
// VALID can be finalized before that migration reaches a database; the
// re-added constraint then reads as a regression of finished work. Migration
// folder names sort by time, so the comparison is by name.
test("each NOT VALID constraint is validated by an entry no older than the migration that left it", () => {
  const { owed } = replay(readMigrations());
  const stale = ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "constraints" && typeof entry.introducedBy === "string"
      ? entry.values.flatMap(({ tableName, constraintName }) => {
          const key = `${tableName}.${constraintName}`;
          const leftBy = owed.get(key);
          if (
            leftBy !== undefined &&
            PREEXISTING_REWIDENED_CONSTRAINTS.get(key) === leftBy
          ) {
            return [];
          }
          return leftBy !== undefined && leftBy > entry.introducedBy
            ? [`${key}: ${entry.id} predates ${leftBy}`]
            : [];
        })
      : [],
  );
  expect(stale).toEqual([]);
});

const owedAfter = (...sql: string[]) => {
  const { owed, unreadable } = replay(
    sql.map((text, index) => ({ name: `m${index}`, sql: text })),
  );
  return { owed: [...owed.keys()].toSorted(), unreadable };
};

test("the replay reads each shape a migration adds a constraint in", () => {
  expect(
    owedAfter(`ALTER TABLE IF EXISTS ONLY "public"."a"
      ADD CONSTRAINT "a_sep" CHECK (sep IN (',', ';')) NOT
        VALID, -- VALIDATE CONSTRAINT a_sep;
      ADD CONSTRAINT b_ok CHECK (x > 0);
    /* outer /* VALIDATE CONSTRAINT a_sep; */ ALTER TABLE a VALIDATE CONSTRAINT a_sep; */
    ALTER TABLE a ADD CONSTRAINT a_e CHECK (y <> E'\\';') NOT VALID;
    DO $outer$ BEGIN
      ALTER TABLE "a" ADD CONSTRAINT "a do" CHECK (z) NOT VALID;
    END $outer$;`),
  ).toEqual({ owed: ["a.a do", "a.a_e", "a.a_sep"], unreadable: [] });
});

test("the replay settles a constraint only by SQL that runs", () => {
  const added = "ALTER TABLE a ADD CONSTRAINT c CHECK (x) NOT VALID;";
  expect(owedAfter(added, "ALTER TABLE a VALIDATE CONSTRAINT c;").owed).toEqual(
    [],
  );
  expect(owedAfter(added, "DROP TABLE IF EXISTS b, a CASCADE;").owed).toEqual(
    [],
  );
  expect(
    owedAfter(added, 'ALTER TABLE a RENAME CONSTRAINT c TO "d";').owed,
  ).toEqual(["a.d"]);
  expect(owedAfter(added, "ALTER TABLE a RENAME TO b;").owed).toEqual(["b.c"]);
  // A function body runs later, or never; a literal never runs.
  expect(
    owedAfter(
      added,
      `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn$
        BEGIN ALTER TABLE a VALIDATE CONSTRAINT c; END $fn$;
      COMMENT ON TABLE a IS $$ALTER TABLE a VALIDATE CONSTRAINT c;$$;
      SELECT 'it''s; ALTER TABLE a VALIDATE CONSTRAINT c;';`,
    ).owed,
  ).toEqual(["a.c"]);
});

test("the replay reports a NOT VALID constraint it cannot name", () => {
  const { unreadable } = owedAfter(
    "ALTER TABLE a ADD CHECK (x > 0) NOT VALID;",
    "ALTER TABLE other.a ADD CONSTRAINT c CHECK (x > 0) NOT VALID;",
    `DO $$ BEGIN
      EXECUTE format($q$ALTER TABLE %I ADD CONSTRAINT c CHECK (x) NOT VALID$q$, 'a');
    END $$;`,
    "SELECT 'ALTER TABLE a ADD CONSTRAINT c CHECK (x) NOT VALID';",
  );
  expect(unreadable.map((entry) => entry.slice(0, 2))).toEqual([
    "m0",
    "m1",
    "m2",
    "m3",
  ]);
});
