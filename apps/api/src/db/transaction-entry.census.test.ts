import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const apiRoot = path.resolve(import.meta.dir, "../..");

// Every driver transaction and savepoint opens its commit-effect scope where
// `createSqlClient` builds the client (`scopeTransactions`), and lint
// (`sql-client-owner`) refuses a client built anywhere else. What could still
// open a transaction without one: a transaction-control statement issued as
// text, a two-phase transaction, or another Postgres driver. Statements as
// text have one owner each, which opens the same scope.
const RAW_TRANSACTION_OWNER = {
  file: "src/lib/db/raw-transaction.ts",
  name: "runRawTransaction",
};
const RAW_SAVEPOINT_OWNER = {
  file: "src/lib/db/aggregate-lock.ts",
  name: "withExecutorSavepoint",
};
const SAVEPOINT_STATEMENT = /^(?:SAVEPOINT|RELEASE|ROLLBACK\s+TO)\b/u;

/** A whole statement that opens, ends or marks a transaction. */
const TRANSACTION_CONTROL =
  /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION|ISOLATION|READ|NOT|DEFERRABLE)\b[^;]*)?|START\s+TRANSACTION\b[^;]*|(?:COMMIT|END|ABORT)(?:\s+(?:WORK|TRANSACTION|AND\s+(?:NO\s+)?CHAIN))*|COMMIT\s+PREPARED\b[^;]*|ROLLBACK(?:\s+(?:WORK|TRANSACTION|PREPARED|TO)\b[^;]*)?|PREPARE\s+TRANSACTION\b[^;]*|SAVEPOINT\b[^;]*|RELEASE(?:\s+SAVEPOINT)?\s+\w+)$/u;

const TWO_PHASE_METHODS = new Set([
  "beginDistributed",
  "distributed",
  "commitDistributed",
  "rollbackDistributed",
]);

const OTHER_DRIVERS = new Set([
  "pg",
  "postgres",
  "@electric-sql/pglite",
  "drizzle-orm/node-postgres",
  "drizzle-orm/postgres-js",
  "drizzle-orm/pglite",
]);

// Cheap prefilter: only files that could name an entry are parsed.
const MAY_ENTER_TRANSACTION =
  /BEGIN|START|COMMIT|END|ABORT|ROLLBACK|PREPARE|SAVEPOINT|RELEASE|istributed|(?:from |import\()"(?:pg|postgres|@electric-sql\/pglite|drizzle-orm\/(?:node-postgres|postgres-js|pglite))"/u;

type Offender = { file: string; line: number; reason: string };

/** The text of a string or template literal, with each substitution blank. */
const literalText = (node: Node): string | undefined => {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral") {
    return node.quasis.map((quasi) => quasi.value.raw).join(" ");
  }
  return undefined;
};

/** Statements of a literal that are transaction control, skipping dollar-quoted bodies. */
const transactionStatements = (text: string): string[] =>
  /\$\w*\$/u.test(text)
    ? []
    : text
        .split(";")
        .map((statement) => statement.trim())
        .filter((statement) => TRANSACTION_CONTROL.test(statement));

export const transactionEntries = (
  file: string,
  sourceText: string,
): Offender[] => {
  const parsed = parseSource(file, sourceText);
  const offenders: Offender[] = [];
  const report = (node: Node, reason: string) => {
    offenders.push({ file, line: parsed.locate(node.start).line, reason });
  };
  walk(parsed.program, (node, ancestors) => {
    const text = literalText(node);
    const parent = ancestors.at(-1);
    const passedToOwner =
      parent?.type === "CallExpression" &&
      parent.callee.type === "Identifier" &&
      parent.callee.name === "runRawTransaction";
    if (text !== undefined && !passedToOwner) {
      for (const statement of transactionStatements(text)) {
        const owner = SAVEPOINT_STATEMENT.test(statement)
          ? RAW_SAVEPOINT_OWNER
          : RAW_TRANSACTION_OWNER;
        if (file !== owner.file) {
          report(
            node,
            `"${statement}" controls a transaction as text; use ${owner.name}`,
          );
        }
      }
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      TWO_PHASE_METHODS.has(node.callee.property.name)
    ) {
      report(
        node,
        `${node.callee.property.name} opens a two-phase transaction, which cannot defer its effects`,
      );
    }
    if (
      (node.type === "ImportDeclaration" || node.type === "ImportExpression") &&
      node.source.type === "Literal" &&
      typeof node.source.value === "string" &&
      OTHER_DRIVERS.has(node.source.value)
    ) {
      report(
        node,
        `${node.source.value} opens transactions outside createSqlClient`,
      );
    }
  });
  return offenders;
};

const sourceFiles = (): string[] =>
  [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync({ cwd: apiRoot })]
    .filter(
      (file) =>
        !file.endsWith(".test.ts") &&
        !file.endsWith(".d.ts") &&
        !file.includes("/tests/"),
    )
    .toSorted();

const reasons = (sourceText: string) =>
  transactionEntries("src/fixture.ts", sourceText).map(({ reason }) => reason);

describe("transaction entry census", () => {
  test("fixtures prove a transaction opened outside the owners fails the census", () => {
    expect(reasons(`await connection.execute("BEGIN");`)).toEqual([
      `"BEGIN" controls a transaction as text; use runRawTransaction`,
    ]);
    expect(
      reasons("await session.unsafe(`BEGIN ISOLATION LEVEL SERIALIZABLE`);"),
    ).toEqual([
      `"BEGIN ISOLATION LEVEL SERIALIZABLE" controls a transaction as text; use runRawTransaction`,
    ]);
    expect(reasons(`await run("SELECT 1; COMMIT;");`)).toEqual([
      `"COMMIT" controls a transaction as text; use runRawTransaction`,
    ]);
    expect(reasons("await sql.beginDistributed('tx', async () => 0);")).toEqual(
      [
        "beginDistributed opens a two-phase transaction, which cannot defer its effects",
      ],
    );
    expect(
      reasons(
        "await tx.execute(sql`SAVEPOINT preview`); await tx.execute(sql`RELEASE SAVEPOINT preview`);",
      ),
    ).toEqual([
      `"SAVEPOINT preview" controls a transaction as text; use withExecutorSavepoint`,
      `"RELEASE SAVEPOINT preview" controls a transaction as text; use withExecutorSavepoint`,
    ]);
    // The owner's own statement, named where it is called.
    expect(
      reasons(`await runRawTransaction(connection, "BEGIN", work);`),
    ).toEqual([]);
    expect(reasons(`import { Pool } from "pg";`)).toEqual([
      "pg opens transactions outside createSqlClient",
    ]);
    // A procedural body is not a statement the client runs on its own.
    expect(
      reasons(
        "await run(`DO $check$ BEGIN IF true THEN PERFORM 1; END IF; END $check$;`);",
      ),
    ).toEqual([]);
    expect(
      reasons(`const end = { end: "commit" }; log("END of batch");`),
    ).toEqual([]);
  });

  test("every transaction opens through createSqlClient or runRawTransaction", () => {
    const offenders = sourceFiles().flatMap((file) => {
      const sourceText = readFileSync(path.join(apiRoot, file), "utf-8");
      return MAY_ENTER_TRANSACTION.test(sourceText)
        ? transactionEntries(file, sourceText)
        : [];
    });
    expect(
      offenders.map(({ file, line, reason }) => `${file}:${line} ${reason}`),
    ).toEqual([]);
  });
});
