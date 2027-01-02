import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const PREAMBLE = [
  'import { folioCollabRooms, workspaces } from "@/api/db/schema";',
  "declare const tx: { update: (table: unknown) => { set: (values: object) => unknown } };",
  "declare const at: Date;",
].join("\n");

const lint = async (
  statement: string,
  sourcePath = "apps/api/src/handlers/entities/example.ts",
) =>
  lintSingleRule(
    "no-direct-matter-activity-write",
    `${PREAMBLE}\n${statement}`,
    { sourcePath },
  );

const WRITE =
  "export const write = tx.update(workspaces).set({ lastActivityAt: at });";

test("rejects matter activity written outside its owner", async () => {
  expect(await lint(WRITE)).toEqual([4]);
  expect(
    await lint(
      'export const write = tx.update(workspaces).set({ name: "A", lastActivityAt: at });',
    ),
  ).toEqual([4]);
});

test("allows the owner, tests, other columns and other tables", async () => {
  expect(
    await lint(WRITE, "apps/api/src/lib/workspaces/matter-activity.ts"),
  ).toEqual([]);
  expect(
    await lint(WRITE, "apps/api/src/handlers/entities/example.test.ts"),
  ).toEqual([]);
  expect(
    await lint(
      'export const write = tx.update(workspaces).set({ name: "A" });',
    ),
  ).toEqual([]);
  expect(
    await lint(
      "export const write = tx.update(folioCollabRooms).set({ lastActivityAt: at });",
    ),
  ).toEqual([]);
});
