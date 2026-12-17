// oxlint-disable no-template-curly-in-string -- these strings are the linted source, not templates.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  AGGREGATE_LOCK_OWNER_FILES,
  aggregateLockSites,
  ownerOnlyRowLockProblems,
  unorderedOwnerRowLockProblems,
} from "../aggregate-lock-sites.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

test("only the owner locks case-law source rows, however the lock is spelled", async () => {
  const file = "apps/api/src/handlers/planted.ts";
  const lockedLines = (source: string) =>
    ownerOnlyRowLockProblems(aggregateLockSites(file, source)).map((problem) =>
      problem.split(":").at(1),
    );
  expect(
    lockedLines(
      [
        'await tx.select().from(caseLawSources).where(w).for("update");',
        'await tx.select().from(caseLawDecisions).innerJoin(caseLawSources, on).for("key share", { of: caseLawSources });',
        'await tx.select().from(schema.caseLawSources).for("share", { skipLocked: true });',
        "await tx.execute(sql`SELECT id FROM case_law_sources WHERE id = $1 FOR UPDATE`);",
        "await tx.execute(sql`SELECT d.id FROM case_law_decisions d JOIN case_law_sources s ON s.id = d.source_id FOR SHARE OF s`);",
      ].join("\n"),
    ),
  ).toEqual(["1", "2", "3", "4", "5"]);
  expect(
    lockedLines(
      [
        'await tx.select().from(caseLawDecisionJudges).for("update");',
        'await tx.select().from(caseLawDecisionJudges).innerJoin(caseLawSources, on).for("update", { of: caseLawDecisionJudges });',
        "await tx.select().from(caseLawSources).where(w);",
        "await tx.execute(sql`SELECT j.id FROM case_law_decision_judges j JOIN case_law_sources s ON s.id = j.source_id FOR UPDATE OF j`);",
      ].join("\n"),
    ),
  ).toEqual([]);
  // The baseline cannot admit one: the rule reports it on its own line
  // besides the unowned acquisition, and never inside the owner.
  const planted =
    'tx.select().from(caseLawSources).orderBy(caseLawSources.id).for("share");';
  expect(
    await lintSingleRule("confine-aggregate-lock", planted, {
      cwd: "scratch",
      sourcePath: file,
    }),
  ).toEqual([1, 1]);
  expect(
    await lintSingleRule("confine-aggregate-lock", planted, {
      cwd: "scratch",
      sourcePath: "apps/api/src/lib/db/aggregate-lock.ts",
    }),
  ).toEqual([]);
});

test("only the owner locks decision rows and their upload reservations", () => {
  const lockedTables = (source: string) =>
    ownerOnlyRowLockProblems(
      aggregateLockSites("apps/api/src/handlers/planted.ts", source),
    ).map((problem) => / locks (\w+) rows/u.exec(problem)?.at(1));
  for (const [table, exported] of [
    ["case_law_decisions", "caseLawDecisions"],
    ["case_law_corpus_upload_intents", "caseLawCorpusUploadIntents"],
  ] as const) {
    expect(
      lockedTables(
        [
          `await tx.select().from(${exported}).orderBy(${exported}.id).for("update");`,
          `await tx.select().from(${exported}).limit(1).for("no key update");`,
          `await tx.select().from(caseLawDecisionJudges).innerJoin(${exported}, on).for("update", { of: ${exported}, skipLocked: true });`,
          `await tx.execute(sql\`SELECT id FROM ${table} ORDER BY id FOR SHARE\`);`,
          `await tx.execute(sql\`SELECT owned.id FROM public.${table} AS owned FOR KEY SHARE OF owned\`);`,
        ].join("\n"),
      ),
    ).toEqual([table, table, table, table, table]);
    // A clause built as a fragment names its relations in the statement that
    // takes it, whose substitutions may stand on either side.
    expect(
      lockedTables(
        [
          `const read = (lock) => sql\`SELECT d.id FROM ${table} d WHERE \${w} LIMIT \${n} \${lock ? sql\`FOR NO KEY UPDATE OF d\` : sql\`\`}\`;`,
          `const join = (lock) => sql\`WITH page AS (SELECT \${a}) SELECT d.id FROM page p JOIN \${${exported}} d ON d.id = p.id \${lock ? sql\`FOR UPDATE OF d\` : sql\`\`} \${tail}\`;`,
        ].join("\n"),
      ),
    ).toEqual([table, table]);
    expect(
      lockedTables(
        `const read = (lock) => sql\`SELECT j.id FROM case_law_decision_judges j JOIN ${table} d ON true \${lock ? sql\`FOR UPDATE OF j\` : sql\`\`}\`;`,
      ),
    ).toEqual([]);
  }
});

const OWNER_FILE = "apps/api/src/lib/db/aggregate-lock.ts";
const unorderedLines = (source: string, file = OWNER_FILE) =>
  unorderedOwnerRowLockProblems(aggregateLockSites(file, source)).map(
    (problem) => problem.split(":").at(1),
  );

test("the owner states an order for every lock that may wait for several rows", async () => {
  const unordered = [
    'await tx.select().from(decisions).where(w).for("update");',
    'await tx.select().from(decisions).limit(2).for("update");',
    'await tx.select().from(decisions).limit(size).for("share", { noWait: true });',
    'await tx.select().from(decisions).for("update", { skipLocked: maybe });',
    "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE id = ANY(${ids}) FOR UPDATE`);",
    "await tx.execute(sql`SELECT id FROM case_law_decisions LIMIT 10 FOR UPDATE NOWAIT`);",
    // An order of a nested query is not the order the rows are locked in.
    "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE id IN (SELECT id FROM picks ORDER BY id LIMIT 1) FOR UPDATE`);",
    "await tx.execute(sql`SELECT array_agg(id ORDER BY id) FROM case_law_decisions FOR UPDATE`);",
    "await tx.execute(sql`WITH held AS (SELECT id FROM case_law_decisions FOR UPDATE) SELECT id FROM held ORDER BY id`);",
    // Nor is an order that only a comment or a literal states.
    "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE name = 'ORDER BY' /* ORDER BY id */ FOR UPDATE`);",
    // A second clause that skips does not speak for the first.
    "await tx.execute(sql`SELECT i.id FROM case_law_decisions i JOIN tags t ON true FOR UPDATE OF i FOR SHARE OF t SKIP LOCKED`);",
    // A subquery's rows are locked as it returns them, before the outer sort.
    "await tx.execute(sql`SELECT s.id FROM (SELECT id FROM case_law_decisions LIMIT 10) s ORDER BY s.id FOR UPDATE`);",
    "await tx.execute(sql`SELECT s.id FROM (SELECT id FROM case_law_decisions LIMIT 10) s LIMIT 1 FOR UPDATE`);",
    "await tx.execute(sql`SELECT i.id FROM tags t JOIN LATERAL (SELECT id FROM case_law_decisions) i ON true ORDER BY i.id FOR UPDATE`);",
    'const decisions = tx.select().from(caseLawDecisions).limit(10).as("decisions"); await tx.select().from(decisions).orderBy(decisions.id).for("update");',
    // A limit that only starts with 1 takes more than one row.
    "await tx.execute(sql`SELECT id FROM case_law_decisions LIMIT 1 + ${n} FOR UPDATE`);",
    // PostgreSQL also locks the rows an offset skips.
    "await tx.execute(sql`SELECT id FROM case_law_decisions LIMIT 1 OFFSET 1 FOR UPDATE`);",
    "await tx.execute(sql`SELECT id FROM case_law_decisions OFFSET ${n} LIMIT 1 FOR UPDATE`);",
    'await tx.select().from(decisions).limit(1).offset(1).for("update");',
    'await tx.select().from(decisions).limit(1).offset(n).for("update");',
    // The fragment is read in the statement it completes.
    'await tx.execute(sql`SELECT id FROM case_law_decisions ${sql.raw("FOR UPDATE")}`);',
  ];
  expect(unorderedLines(unordered.join("\n"))).toEqual(
    unordered.map((_, index) => String(index + 1)),
  );
  expect(
    unorderedLines(
      [
        'await tx.select().from(decisions).orderBy(asc(decisions.id)).for("update");',
        'await tx.select().from(decisions).limit(1).for("update");',
        'await tx.select().from(decisions).for("update").limit(1);',
        'await tx.select().from(decisions).limit(1).offset(0).for("update");',
        'await tx.select().from(decisions).for("update", { skipLocked: true });',
        "const page = () => tx.select().from(decisions).orderBy(decisions.id);",
        'await page().for("update");',
        "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`);",
        "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE id = ${id} LIMIT 1 FOR UPDATE`);",
        "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE id = ${id} FOR UPDATE LIMIT 1`);",
        "await tx.execute(sql`SELECT i.id FROM case_law_decisions i FOR UPDATE OF i SKIP LOCKED`);",
        "await tx.execute(sql`SELECT i.id FROM (SELECT id FROM tags) t JOIN case_law_decisions i ON i.id = t.id ORDER BY i.id FOR UPDATE OF i`);",
        "await tx.execute(sql`SELECT id FROM case_law_decisions WHERE id = ${id} LIMIT 1 OFFSET 0 FOR UPDATE`);",
        "await tx.execute(sql`WITH held AS (SELECT id FROM case_law_decisions ORDER BY id FOR UPDATE) SELECT id FROM held`);",
        'await tx.execute(sql`SELECT id FROM case_law_decisions ORDER BY id ${sql.raw("FOR UPDATE")}`);',
        "await tx.execute(sql`SELECT id FROM case_law_decisions LIMIT 1 ${sql.raw(`FOR ${mode}`)}`);",
      ].join("\n"),
    ),
  ).toEqual([]);
  // Outside the owner the baseline speaks; the lint reports inside it.
  const planted = 'tx.select().from(decisions).where(w).for("update");';
  expect(unorderedLines(planted, "apps/api/src/handlers/planted.ts")).toEqual(
    [],
  );
  expect(
    await Promise.all(
      [...AGGREGATE_LOCK_OWNER_FILES].map(
        async (sourcePath) =>
          await lintSingleRule("confine-aggregate-lock", planted, {
            cwd: "scratch",
            sourcePath,
          }),
      ),
    ),
  ).toEqual([...AGGREGATE_LOCK_OWNER_FILES].map(() => [1]));
});

test("a single-row lock repeated for each outer row takes the outer query's order", () => {
  const lateral = ({
    page = "SELECT id FROM picks ORDER BY id",
    found = "i.id = page.id",
    limit = "LIMIT 1",
  }: {
    page?: string;
    found?: string;
    limit?: string;
  } = {}) =>
    `await tx.execute(sql\`WITH page AS MATERIALIZED (${page}) SELECT held.id FROM page LEFT JOIN LATERAL (SELECT i.id FROM case_law_decisions i WHERE ${found} ${limit} FOR UPDATE) held ON true\`);`;
  expect(
    unorderedLines(
      [
        lateral(),
        lateral({
          page: "SELECT p.id, p.kind FROM picks p ORDER BY p.id, p.kind",
        }),
        lateral({ found: "i.id = page.id AND page.kind" }),
      ].join("\n"),
    ),
  ).toEqual([]);
  const unordered = [
    lateral({ page: "SELECT id FROM picks" }),
    // Neither a descending order nor an expression is one every lock shares.
    lateral({ page: "SELECT id FROM picks ORDER BY id DESC" }),
    lateral({ page: "SELECT id FROM picks ORDER BY lower(id)" }),
    // The page is in order, but not by what the subquery finds its row by.
    lateral({ page: "SELECT id, at FROM picks ORDER BY at, id" }),
    lateral({ limit: "LIMIT 2" }),
    "await tx.execute(sql`SELECT held.id FROM picks p CROSS JOIN LATERAL (SELECT i.id FROM case_law_decisions i WHERE i.id = p.id LIMIT 1 FOR UPDATE) held ORDER BY p.id`);",
    'const held = tx.select().from(decisions).where(w).limit(1).for("update").as("held");',
    'const last = tx.select().from(decisions).where(w).for("update").limit(1).as("last");',
  ];
  expect(unorderedLines(unordered.join("\n"))).toEqual(
    unordered.map((_, index) => String(index + 1)),
  );
});

test("the owner locks decisions and upload reservations in id order, by whatever name", () => {
  for (const { table, names } of [
    { table: "case_law_decisions", names: ["caseLawDecisions", "decisions"] },
    {
      table: "case_law_corpus_upload_intents",
      names: ["caseLawCorpusUploadIntents", "intents"],
    },
  ]) {
    const elsewhere = [
      ...names.flatMap((name) => [
        `await tx.select().from(${name}).orderBy(asc(${name}.createdAt)).for("update");`,
        `await tx.select().from(${name}).orderBy(${name}.createdAt, ${name}.id).for("share");`,
        `await tx.select().from(${name}).orderBy(desc(${name}.id)).for("update");`,
        `await tx.select().from(${name}).orderBy(...keys).for("update");`,
        // Another table's id is another order.
        `await tx.select().from(${name}).innerJoin(tags, on).orderBy(asc(tags.id)).for("update", { of: ${name} });`,
      ]),
      `await tx.execute(sql\`SELECT id FROM ${table} ORDER BY created_at FOR UPDATE\`);`,
      `await tx.execute(sql\`SELECT id FROM ${table} ORDER BY id DESC FOR UPDATE\`);`,
      `await tx.execute(sql\`SELECT parent_id AS id FROM ${table} ORDER BY id FOR UPDATE\`);`,
      `await tx.execute(sql\`SELECT d.id FROM ${table} d JOIN tags t ON true ORDER BY t.id FOR UPDATE OF d\`);`,
      // A bare key may be another relation's output column.
      `await tx.execute(sql\`SELECT t.id FROM tags t JOIN ${table} d ON true ORDER BY id FOR UPDATE OF d\`);`,
      // A lookup that may find its row by another key follows no page order.
      `await tx.execute(sql\`WITH page AS MATERIALIZED (SELECT id FROM tags ORDER BY id) SELECT held.id FROM page JOIN LATERAL (SELECT d.id FROM ${table} d WHERE d.id = page.id OR d.id = page.alternate_id LIMIT 1 FOR UPDATE) held ON true\`);`,
      `await tx.execute(sql\`WITH page AS MATERIALIZED (SELECT id FROM tags ORDER BY id) SELECT held.id FROM page JOIN LATERAL (SELECT d.id FROM ${table} d WHERE d.parent_id = page.id LIMIT 1 FOR UPDATE) held ON true\`);`,
      // PostgreSQL may fold a CTE that is not materialized, order and all.
      ...["", "NOT MATERIALIZED "].map(
        (folded) =>
          `await tx.execute(sql\`WITH page AS ${folded}(SELECT id FROM tags ORDER BY id) SELECT held.id FROM page JOIN LATERAL (SELECT d.id FROM ${table} d WHERE d.id = page.id LIMIT 1 FOR UPDATE) held ON true\`);`,
      ),
    ];
    expect(unorderedLines(elsewhere.join("\n"))).toEqual(
      elsewhere.map((_, index) => String(index + 1)),
    );
    expect(
      unorderedLines(
        [
          ...names.flatMap((name) => [
            `await tx.select().from(${name}).orderBy(asc(${name}.id)).for("update");`,
            `await tx.select().from(${name}).orderBy(${name}.id, ${name}.createdAt).for("share");`,
            `await tx.select().from(${name}).orderBy(asc(${name}.createdAt)).for("update", { skipLocked: true });`,
            `await tx.select().from(${name}).limit(1).for("update");`,
          ]),
          `await tx.execute(sql\`SELECT id FROM public.${table} ORDER BY id ASC FOR UPDATE\`);`,
          `await tx.execute(sql\`SELECT d.id::text AS id FROM ${table} d ORDER BY d.id FOR UPDATE\`);`,
          `await tx.execute(sql\`SELECT t.id FROM tags t JOIN ${table} d ON true ORDER BY d.id FOR UPDATE OF d\`);`,
          `await tx.execute(sql\`SELECT id FROM ${table} ORDER BY created_at FOR UPDATE SKIP LOCKED\`);`,
          `await tx.execute(sql\`WITH page AS MATERIALIZED (SELECT id FROM tags ORDER BY id) SELECT held.id FROM page JOIN LATERAL (SELECT d.id FROM ${table} d WHERE d.id = page.id LIMIT 1 FOR UPDATE) held ON true\`);`,
        ].join("\n"),
      ),
    ).toEqual([]);
  }
});

test("permits the pure invoice-lock owner and rejects its neighboring modules", async () => {
  const source =
    "export const snapshot = sql`SELECT id FROM invoices ORDER BY id FOR UPDATE`;";
  expect(
    await lintSingleRule("confine-aggregate-lock", source, {
      cwd: "scratch",
      sourcePath:
        "apps/api/src/lib/db/aggregate-lock/invoice-transition-source.ts",
    }),
  ).toEqual([]);
  expect(
    await lintSingleRule("confine-aggregate-lock", source, {
      cwd: "scratch",
      sourcePath: "apps/api/src/lib/db/aggregate-lock/neighbor.ts",
    }),
  ).toEqual([1]);
});

test("rejects the planted acquisition outside the aggregate owner", async () => {
  const source = readFileSync(
    new URL(
      "../__fixtures__/confine-aggregate-lock.fixture.ts",
      import.meta.url,
    ),
    "utf-8",
  ).replace(/^\/\/ oxlint-disable-next-line[^\n]*/gmu, "");
  expect(source).toContain('.for("update")');
  expect(source).toContain("pg_advisory_xact_lock_shared(");
  expect(source).toContain("pg_try_advisory_xact_lock_shared(");
  const lines = source.split("\n");
  const plantedLines = [
    '.for("update")',
    "pg_advisory_xact_lock_shared(",
    "pg_try_advisory_xact_lock_shared(",
  ].map(
    (marker) =>
      lines.findIndex(
        (line) => line.startsWith("tx.") && line.includes(marker),
      ) + 1,
  );
  expect(plantedLines.every((line) => line > 0)).toBe(true);
  expect(
    await lintSingleRule("confine-aggregate-lock", source, {
      cwd: "scratch",
      sourcePath: "apps/api/src/handlers/planted.ts",
    }),
  ).toEqual(plantedLines);
  // Inside the owner only the row lock that states no order is reported.
  expect(
    await lintSingleRule("confine-aggregate-lock", source, {
      cwd: "scratch",
      sourcePath: "apps/api/src/lib/db/aggregate-lock.ts",
    }),
  ).toEqual(plantedLines.slice(0, 1));
});

for (const primitive of [
  "pg_advisory_xact_lock_shared",
  "pg_try_advisory_xact_lock_shared",
]) {
  test(`confines ${primitive} in newly added production modules`, async () => {
    const source = `tx.execute("SELECT ${primitive}(1, 2)");`;
    expect(
      await lintSingleRule("confine-aggregate-lock", source, {
        cwd: "scratch",
        sourcePath: "packages/new/src/worker.ts",
      }),
    ).toEqual([1]);
  });
}
