import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "due-rows-in-laps";
const ROOT = path.resolve(import.meta.dir, "../..");
const DUE = "db.select().from(t).where(lte(t.expiresAt, now)).limit(50);";

/** The lines reported when a change touched exactly `changedLines`. */
const lintChange = async (
  lines: readonly string[],
  changedLines: readonly number[],
) => {
  const directory = await mkdtemp(path.join(ROOT, ".due-rows-rollout-"));
  const pluginPath = path.join(directory, "plugin.ts");
  const from = (file: string) => JSON.stringify(path.join(ROOT, file));
  await writeFile(
    pluginPath,
    `
import { createDueRowsPlugin } from ${from(".oxlint-plugins/due-rows-in-laps.ts")};
import { guardEnforcesLine } from ${from("scripts/guard-rollouts.ts")};
import { repoRelativePath } from ${from("packages/portable-path/src/index.ts")};
import path from "node:path";
export default createDueRowsPlugin((options) => guardEnforcesLine({
  ...options,
  rollouts: [{ id: ${JSON.stringify(RULE_NAME)}, type: "changed-lines" }],
  changedLines: new Map([[
    path.isAbsolute(options.file) ? repoRelativePath(${JSON.stringify(ROOT)}, options.file) : options.file,
    new Set(${JSON.stringify(changedLines)}),
  ]]),
}));
`,
  );
  try {
    return await lintSingleRule(RULE_NAME, [...lines, ""].join("\n"), {
      pluginPath,
      sourcePath: "sweep.ts",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const lint = async (lines: readonly string[]) =>
  await lintChange(
    lines,
    lines.map((_, index) => index + 1),
  );

describe.serial(RULE_NAME, () => {
  test("reports a bounded read of rows that stay due", async () => {
    expect(
      await lint([
        DUE,
        "const due = and(lt(t.leaseExpiresAt, now), other);",
        "readCursorPage(tx.select().from(t).where(due), { limit: 50 });",
        "withSkipLockedBatch({ limit: 5, select: () => q.where(lt(t.lockedUntil, now)) });",
        "// due-rows: later",
        DUE,
        "// due-rows: todo fix this later",
        DUE,
      ]),
    ).toEqual([1, 3, 4, 6, 8]);
  });

  test("reports a passed time however the comparison is written", async () => {
    const read = (condition: string) =>
      `db.select().from(t).where(${condition}).limit(50);`;
    expect(
      await lint([
        `const before = (column, cutoff) => sql\`\${column} < \${cutoff}::timestamptz\`;`,
        "function ended(column) { return lte(column, now); }",
        "const over = ended(t.expiresAt);",
        "const due = and(over, eq(t.status, status));",
        read("before(t.expiresAt, now)"),
        read("ended(t.expiresAt)"),
        read("due"),
        read("gte(now, t.expiresAt)"),
        read(`sql\`\${t.expiresAt} <= now()\``),
        read(`sql\`now() > \${t.expiresAt}\``),
      ]),
    ).toEqual([5, 6, 7, 8, 9, 10]);
  });

  test("accepts an attempt time, a reason, one row and an undated read", async () => {
    expect(
      await lint([
        "db.select().from(t).where(lte(t.nextAttemptAt, now)).limit(50);",
        "// due-rows: the same transaction deletes every row",
        DUE,
        "db.select().from(t).where(lte(t.expiresAt, now)).limit(1);",
        "db.select().from(t).where(eq(t.id, id)).limit(50);",
        "db.select().from(t).where(lte(t.expiresAt, now));",
        "db.select().from(t).where(gte(t.expiresAt, now)).limit(50);",
        `db.select().from(t).where(sql\`\${t.expiresAt} <> now()\`).limit(50);`,
        `db.select().from(t).where(sql\`\${t.data} ->> \${t.expiresAt}\`).limit(50);`,
      ]),
    ).toEqual([]);
  });

  test("accepts the page a walk reads and no other read of its file", async () => {
    expect(
      await lint([
        "const readDue = (after) => db.select().from(t).where(lte(t.expiresAt, after)).limit(50);",
        "walkDueRows({ context, readPage: async (after) => await readDue(after), work });",
        "walkDueRows({ context, readPage: () => db.select().from(t).where(lte(t.expiresAt, now)).limit(50), work });",
        DUE,
        "walkDueRows({ context, readPage, work: () => db.select().from(t).where(lte(t.expiresAt, now)).limit(5) });",
      ]),
    ).toEqual([4, 5]);
  });

  test("a rollout leaves the reads a change did not touch alone", async () => {
    const lines = [DUE, "const id = 1;", DUE];

    expect(await lintChange(lines, [])).toEqual([]);
    expect(await lintChange(lines, [2])).toEqual([]);
    expect(await lintChange(lines, [3])).toEqual([3]);
  });
});
