import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "detached-work-durable-source";
const CALL = `detached(async () => work(), "tasks.notify");`;

const lint = async (lines: readonly string[]) =>
  await lintSingleRule(RULE_NAME, [...lines, ""].join("\n"), {
    sourcePath: "handler.ts",
  });

describe.serial(RULE_NAME, () => {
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
