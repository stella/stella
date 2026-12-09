import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  aggregateLockSites,
  ownerOnlyRowLockProblems,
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
        'await tx.select().from(caseLawDecisions).for("update");',
        'await tx.select().from(caseLawDecisions).innerJoin(caseLawSources, on).for("update", { of: caseLawDecisions });',
        "await tx.select().from(caseLawSources).where(w);",
        "await tx.execute(sql`SELECT d.id FROM case_law_decisions d JOIN case_law_sources s ON s.id = d.source_id FOR UPDATE OF d`);",
      ].join("\n"),
    ),
  ).toEqual([]);
  // The baseline cannot admit one: the rule reports it on its own line
  // besides the unowned acquisition, and never inside the owner.
  const planted = 'tx.select().from(caseLawSources).for("share");';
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
  expect(
    await lintSingleRule("confine-aggregate-lock", source, {
      cwd: "scratch",
      sourcePath: "apps/api/src/lib/db/aggregate-lock.ts",
    }),
  ).toEqual([]);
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
