import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const repoRoot = path.resolve(import.meta.dir, "../../../..");

// Every driver transaction and savepoint opens its commit-effect scope where
// `createSqlClient` builds the client (`scopeTransactions`), and lint
// (`sql-client-owner`) refuses a `SQL` client built anywhere else. What could
// still open a transaction without one: a transaction-control statement
// issued as text, a two-phase transaction, Bun's default client, or another
// Postgres driver. Statements as text have one owner each, which opens the
// same scope.
const RAW_TRANSACTION_OWNER = {
  file: "apps/api/src/lib/db/raw-transaction.ts",
  name: "runRawTransaction",
};
const RAW_SAVEPOINT_OWNER = {
  file: "apps/api/src/lib/db/aggregate-lock.ts",
  name: "withExecutorSavepoint",
};
const SAVEPOINT_STATEMENT = /^(?:SAVEPOINT|RELEASE|ROLLBACK\s+TO)\b/iu;

// Files whose statements are text another program runs, keyed by file.
const STATEMENTS_RUN_ELSEWHERE: Readonly<Record<string, string>> = {
  "apps/api/scripts/entity-feature-gate-ddl.ts":
    "Writes a migration file; the migration runner executes its statements.",
};

/** A whole statement that opens, ends or marks a transaction. */
const TRANSACTION_CONTROL =
  /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION|ISOLATION|READ|NOT|DEFERRABLE)\b[^;]*)?|START\s+TRANSACTION\b[^;]*|(?:COMMIT|END|ABORT)(?:\s+(?:WORK|TRANSACTION|AND\s+(?:NO\s+)?CHAIN))*|COMMIT\s+PREPARED\b[^;]*|ROLLBACK(?:\s+(?:WORK|TRANSACTION|PREPARED|TO)\b[^;]*)?|PREPARE\s+TRANSACTION\b[^;]*|SAVEPOINT\b[^;]*|RELEASE(?:\s+SAVEPOINT)?\s+\w+)$/iu;

const TWO_PHASE_METHODS = new Set([
  "beginDistributed",
  "distributed",
  "commitDistributed",
  "rollbackDistributed",
]);

const OTHER_DRIVERS = new Set([
  "pg",
  "pg-pool",
  "postgres",
  "@electric-sql/pglite",
  "@neondatabase/serverless",
  "@vercel/postgres",
  "drizzle-orm/neon-http",
  "drizzle-orm/neon-serverless",
  "drizzle-orm/node-postgres",
  "drizzle-orm/pglite",
  "drizzle-orm/postgres-js",
  "drizzle-orm/vercel-postgres",
]);

// Cheap prefilter: only files that could name an entry are parsed. A bare
// keyword counts only in upper case ("commit" is also an ordinary value).
const MAY_ENTER_TRANSACTION = [
  /\b(?:BEGIN|COMMIT|ROLLBACK|END|ABORT)\b/u,
  /\b(?:begin|start\s+transaction|savepoint|release\s+savepoint|rollback\s+(?:to|work|transaction|prepared)|commit\s+(?:work|transaction|prepared|and)|prepare\s+transaction|end\s+(?:work|transaction)|abort\s+(?:work|transaction))\b/iu,
  /istributed|\bBun\.sql\b|from\s+"bun"|"(?:pg|pg-pool|postgres|@electric-sql\/pglite|@neondatabase\/serverless|@vercel\/postgres|drizzle-orm\/(?:neon-http|neon-serverless|node-postgres|pglite|postgres-js|vercel-postgres))"/u,
];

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

/**
 * The statements of a literal that control a transaction. Dollar-quoted
 * bodies and comments are not statements the client runs; a bare keyword
 * counts only in upper case.
 */
const transactionStatements = (text: string): string[] =>
  text
    .replaceAll(/\$(\w*)\$[\s\S]*?\$\1\$/gu, " ")
    .replaceAll(/\/\*[\s\S]*?\*\//gu, " ")
    .replaceAll(/--[^\n]*/gu, " ")
    .split(";")
    .map((statement) => statement.trim())
    .filter(
      (statement) =>
        TRANSACTION_CONTROL.test(statement) &&
        (!/^\w+$/u.test(statement) || statement === statement.toUpperCase()),
    );

const isCall = (node: Node, name: string) =>
  node.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === name;

export const transactionEntries = (
  file: string,
  sourceText: string,
): Offender[] => {
  const parsed = parseSource(file, sourceText);
  const offenders: Offender[] = [];
  const report = (node: Node, reason: string) => {
    offenders.push({ file, line: parsed.locate(node.start).line, reason });
  };
  const runsStatements = !Object.hasOwn(STATEMENTS_RUN_ELSEWHERE, file);
  walk(parsed.program, (node, ancestors) => {
    const text = literalText(node);
    const parent = ancestors.at(-1);
    const passedToOwner =
      parent !== undefined && isCall(parent, RAW_TRANSACTION_OWNER.name);
    if (text !== undefined && runsStatements && !passedToOwner) {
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
    const imported =
      node.type === "ImportDeclaration" || node.type === "ImportExpression"
        ? node.source
        : undefined;
    const required =
      isCall(node, "require") && node.type === "CallExpression"
        ? node.arguments.at(0)
        : undefined;
    const source = imported ?? required;
    if (
      source?.type === "Literal" &&
      typeof source.value === "string" &&
      OTHER_DRIVERS.has(source.value)
    ) {
      report(
        node,
        `${source.value} opens transactions outside createSqlClient`,
      );
    }
    const defaultClient =
      (node.type === "ImportDeclaration" &&
        node.source.value === "bun" &&
        node.specifiers.some(
          (specifier) =>
            specifier.type === "ImportSpecifier" &&
            specifier.imported.type === "Identifier" &&
            specifier.imported.name === "sql",
        )) ||
      (node.type === "MemberExpression" &&
        !node.computed &&
        node.object.type === "Identifier" &&
        node.object.name === "Bun" &&
        node.property.type === "Identifier" &&
        node.property.name === "sql");
    if (defaultClient) {
      report(
        node,
        "Bun's default sql client opens transactions outside createSqlClient",
      );
    }
  });
  return offenders;
};

const sourceFiles = (): string[] =>
  ["apps/api/src/**/*.{ts,tsx}", "apps/api/scripts/**/*.ts", "scripts/**/*.ts"]
    .flatMap((pattern) => [
      ...new Bun.Glob(pattern).scanSync({ cwd: repoRoot }),
    ])
    .filter(
      (file) =>
        !file.endsWith(".test.ts") &&
        !file.endsWith(".d.ts") &&
        !file.includes("/tests/") &&
        !file.includes("/__fixtures__/"),
    )
    .toSorted();

const reasons = (sourceText: string) =>
  transactionEntries("apps/api/src/fixture.ts", sourceText).map(
    ({ reason }) => reason,
  );

describe("transaction entry census", () => {
  test("fixtures prove a transaction opened outside the owners fails the census", () => {
    expect(reasons(`await connection.execute("BEGIN");`)).toEqual([
      `"BEGIN" controls a transaction as text; use runRawTransaction`,
    ]);
    expect(
      reasons("await session.unsafe(`begin isolation level serializable`);"),
    ).toEqual([
      `"begin isolation level serializable" controls a transaction as text; use runRawTransaction`,
    ]);
    expect(reasons(`await run("SELECT 1; COMMIT;");`)).toEqual([
      `"COMMIT" controls a transaction as text; use runRawTransaction`,
    ]);
    expect(
      reasons(`await run("/* unit */ BEGIN; DO $$ x $$; COMMIT");`),
    ).toEqual([
      `"BEGIN" controls a transaction as text; use runRawTransaction`,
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
    expect(
      reasons(
        `import { Pool } from "pg"; const neon = require("@neondatabase/serverless");`,
      ),
    ).toEqual([
      "pg opens transactions outside createSqlClient",
      "@neondatabase/serverless opens transactions outside createSqlClient",
    ]);
    expect(
      reasons(`import { sql } from "bun"; await Bun.sql.begin(work);`),
    ).toEqual([
      "Bun's default sql client opens transactions outside createSqlClient",
      "Bun's default sql client opens transactions outside createSqlClient",
    ]);
    // The owner's own statement, named where it is called.
    expect(
      reasons(`await runRawTransaction(connection, "BEGIN", work);`),
    ).toEqual([]);
    // A procedural body is not a statement the client runs on its own.
    expect(
      reasons(
        "await run(`DO $check$ BEGIN IF true THEN PERFORM 1; END IF; END $check$;`);",
      ),
    ).toEqual([]);
    expect(
      reasons(`const ended = { end: "commit" }; log("END of batch");`),
    ).toEqual([]);
  });

  test("every transaction opens through createSqlClient or an owner", () => {
    const offenders = sourceFiles().flatMap((file) => {
      const sourceText = readFileSync(path.join(repoRoot, file), "utf-8");
      return MAY_ENTER_TRANSACTION.some((pattern) => pattern.test(sourceText))
        ? transactionEntries(file, sourceText)
        : [];
    });
    expect(
      offenders.map(({ file, line, reason }) => `${file}:${line} ${reason}`),
    ).toEqual([]);
  });
});
