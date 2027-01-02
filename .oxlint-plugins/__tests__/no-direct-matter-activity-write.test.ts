import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const PREAMBLE = [
  'import { folioCollabRooms, workspaces } from "@/api/db/schema";',
  "declare const tx: { update: (table: unknown) => { set: (values: object) => unknown }; insert: (table: unknown) => any };",
  "declare const at: Date;",
  "declare const named: boolean;",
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
  expect(await lint(WRITE)).toEqual([5]);
  expect(
    await lint(
      'export const write = tx.update(workspaces).set({ name: "A", lastActivityAt: at });',
    ),
  ).toEqual([5]);
});

test.each([
  "tx.update(workspaces).set({ ...(named && { lastActivityAt: at }) })",
  "tx.update(workspaces).set({ ...(named ? { lastActivityAt: at } : {}) })",
  'tx.update(workspaces).set(named ? { name: "A" } : { lastActivityAt: at })',
  "tx.insert(workspaces).values({}).onConflictDoUpdate({ target: [], set: { lastActivityAt: at } })",
  "tx.insert(workspaces).values({}).onConflictDoUpdate({ target: [], set: { ...(named && { lastActivityAt: at }) } })",
])("rejects a conditional or upserted write: %s", async (write) => {
  expect(await lint(`export const write = ${write};`)).toEqual([5]);
});

test("allows a new matter's first activity and other upserted columns", async () => {
  expect(
    await Promise.all(
      [
        "tx.insert(workspaces).values({ lastActivityAt: at })",
        'tx.insert(workspaces).values({ lastActivityAt: at }).onConflictDoUpdate({ target: [], set: { name: "A" } })',
        "tx.insert(folioCollabRooms).values({}).onConflictDoUpdate({ target: [], set: { lastActivityAt: at } })",
        'tx.update(workspaces).set({ ...(named && { name: "A" }) })',
      ].map(async (write) => await lint(`export const write = ${write};`)),
    ),
  ).toEqual([[], [], [], []]);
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
