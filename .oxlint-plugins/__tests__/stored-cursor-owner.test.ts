import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "stored-cursor-owner";
const ROOT = path.resolve(import.meta.dir, "../..");
/** A read of its own; the source is one scope, so each read has its name. */
const ownReader = (name: string) => `const ${name} = job.payload?.["cursor"];`;

/** The lines reported when a change touched exactly `changedLines`. */
const lintChange = async (
  lines: readonly string[],
  changedLines: readonly number[],
) => {
  const directory = await mkdtemp(path.join(ROOT, ".stored-cursor-rollout-"));
  const pluginPath = path.join(directory, "plugin.ts");
  const from = (file: string) => JSON.stringify(path.join(ROOT, file));
  await writeFile(
    pluginPath,
    `
import { createStoredCursorPlugin } from ${from(".oxlint-plugins/stored-cursor-owner.ts")};
import { guardEnforcesLine } from ${from("scripts/guard-rollouts.ts")};
import { repoRelativePath } from ${from("packages/portable-path/src/index.ts")};
import path from "node:path";
export default createStoredCursorPlugin((options) => guardEnforcesLine({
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
      sourcePath: "task.ts",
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
  test("reports a cursor read from the payload by any other reader", async () => {
    expect(
      await lint([
        ownReader("first"),
        "read(context.payload.walkCursor);",
        'read(payload?.["startAfter"] ?? null);',
        "const { cursor: after, paused } = job.payload ?? {};",
        "v.parse(progressSchema, job.payload ?? {});",
        "// stored-cursor: later",
        ownReader("last"),
      ]),
    ).toEqual([1, 2, 3, 4, 5, 7]);
  });

  test("accepts the owner, a reason, a setting and a write", async () => {
    expect(
      await lint([
        'readStoredCursor(owner, { stored: job.payload?.["cursor"], decode });',
        "// stored-cursor: a new lap would send every message twice",
        ownReader("reasoned"),
        'const paused = payload?.["paused"] ?? false;',
        "tx.update(jobs).set({ payload: { cursor: last.id } });",
        "const { cursor } = page;",
        "v.parse(schema, body);",
      ]),
    ).toEqual([]);
  });

  test("a rollout leaves the reads a change did not touch alone", async () => {
    const lines = [
      ownReader("first"),
      "const id = 1;",
      "read(payload.cursor);",
    ];

    expect(await lintChange(lines, [])).toEqual([]);
    expect(await lintChange(lines, [2])).toEqual([]);
    expect(await lintChange(lines, [3])).toEqual([3]);
  });
});
