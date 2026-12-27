import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "detached-work-durable-source";
const CALL = `detached(async () => work(), "tasks.notify");`;

const lint = async (lines: readonly string[]) =>
  await lintSingleRule(RULE_NAME, [...lines, ""].join("\n"), {
    sourcePath: "handler.ts",
  });

const ROOT = path.resolve(import.meta.dir, "../..");

/** The rule as a change that touched only `changedLines` meets it. */
const lintChange = async (
  lines: readonly string[],
  changedLines: readonly number[],
) => {
  const directory = await mkdtemp(path.join(ROOT, ".detached-work-rollout-"));
  const pluginPath = path.join(directory, "plugin.ts");
  const from = (file: string) => JSON.stringify(path.join(ROOT, file));
  await writeFile(
    pluginPath,
    `
import { createDetachedWorkPlugin } from ${from(".oxlint-plugins/detached-work-durable-source.ts")};
import { guardEnforcesLine } from ${from("scripts/guard-rollouts.ts")};
import { repoRelativePath } from ${from("packages/portable-path/src/index.ts")};
import path from "node:path";
export default createDetachedWorkPlugin((options) => guardEnforcesLine({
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
      sourcePath: "handler.ts",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

describe.serial(RULE_NAME, () => {
  test("a rollout leaves the calls a change did not touch alone", async () => {
    const lines = [CALL, "// loss-ok: todo", CALL, "const id = 1;"];

    expect(await lintChange(lines, [])).toEqual([]);
    expect(await lintChange(lines, [4])).toEqual([]);
    expect(await lintChange(lines, [1])).toEqual([1]);
    expect(await lintChange(lines, [2])).toEqual([3]);
  });

  test("a stock phrase with other punctuation is no reason", async () => {
    expect(
      await lint([
        "// loss-ok: best effort?",
        CALL,
        "// loss-ok: a...........",
        CALL,
        "// loss-ok: best-effort cleanup\u{2026}",
        CALL,
      ]),
    ).toEqual([2, 4, 6]);
  });

  test("reports detached work without a usable source directly above it", async () => {
    expect(
      await lint([
        CALL,
        "// recovered-by: tasks.unknownTask",
        CALL,
        "// loss-ok: todo",
        CALL,
        "// loss-ok: the next page load warms the same cache",
        "",
        CALL,
        "// This only says what the work does.",
        CALL,
        `const id = 1; // loss-ok: the next page load warms the same cache`,
        CALL,
      ]),
    ).toEqual([1, 3, 5, 8, 10, 12]);
  });

  test("outside the handlers only work behind a commit is held to it", async () => {
    const source = [
      CALL,
      "afterCommit(() => {",
      `  ${CALL}`,
      "});",
      "afterCommit(() => {",
      "  if (changed) {",
      "    // recovered-by: search.repairProjections",
      `    ${CALL}`,
      `    other(() => ${CALL.slice(0, -1)});`,
      "  }",
      "});",
      `beforeCommit(() => { ${CALL} });`,
      "",
    ].join("\n");

    expect(
      await lintSingleRule(RULE_NAME, source, {
        ruleOptions: { calls: "after-commit" },
        sourcePath: "module.ts",
      }),
    ).toEqual([3, 9]);
  });

  test("accepts a scheduler task or a specific reason", async () => {
    expect(
      await lint([
        "// recovered-by: search.repairProjections",
        CALL,
        "// loss-ok: the next page load warms the same cache",
        "// and a second line that explains more",
        CALL,
        "afterCommit(() => {",
        "  // recovered-by: files.repairDerivatives",
        `  ${CALL}`,
        "});",
        "other(async () => work());",
      ]),
    ).toEqual([]);
  });
});
