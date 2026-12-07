import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (lines: readonly string[]) =>
  await lintSingleRule(
    "require-library-last-editor",
    [...lines, ""].join("\n"),
    { sourcePath: "apps/api/src/handlers/templates/fixture.ts" },
  );

const preamble = [
  'import { clauses, entities, templates } from "@/api/db/schema";',
  'import * as schema from "@/api/db/schema";',
  'import { libraryEdit } from "@/api/lib/library/last-editor";',
  "type Builder = {",
  "  set: (value: unknown) => Builder;",
  "  values: (value: unknown) => Builder;",
  "  where: (value: unknown) => Builder;",
  "  onConflictDoUpdate: (value: unknown) => Builder;",
  "};",
  "type Handle = {",
  "  insert: (table: unknown) => Builder;",
  "  update: (table: unknown) => Builder;",
  "};",
  "declare const tx: Handle;",
  "declare const editorId: string;",
  "declare const rows: { title: string }[];",
  "declare const updates: Record<string, unknown>;",
];
const lineAfterPreamble = (offset: number) => preamble.length + offset;

describe.serial("require-library-last-editor", () => {
  test("reports library writes that do not name their editor", async () => {
    expect(
      await lint([
        ...preamble,
        "export const a = [",
        "  tx.update(templates).set({ name: 'x', updatedAt: new Date() }),",
        "  tx.insert(clauses).values({ title: 'x' }),",
        "  tx.update(schema.templates).set(updates),",
        "  tx.insert(clauses).values(rows.map((row) => row)),",
        "  tx.insert(clauses).values([{ title: 'x', updatedBy: editorId }, { title: 'y' }]),",
        "  tx.insert(templates).values({ name: 'x', updatedBy: editorId }).onConflictDoUpdate({ set: { name: 'x' } }),",
        "  tx.update(templates),",
        "];",
      ]),
    ).toEqual([2, 3, 4, 5, 6, 7, 8].map(lineAfterPreamble));
  });

  test("accepts writes that name the editor however the payload is built", async () => {
    expect(
      await lint([
        ...preamble,
        "const stamped = { name: 'x', ...libraryEdit(editorId) };",
        "export const b = [",
        "  tx.update(templates).set({ name: 'x', ...libraryEdit(editorId) }),",
        "  tx.update(schema.clauses).set({ title: 'x', updatedBy: editorId }),",
        "  tx.update(templates).set(stamped).where(1),",
        "  tx.insert(clauses).values(rows.map((row) => ({ ...row, updatedBy: editorId }))),",
        "  tx.insert(clauses).values([{ title: 'x', updatedBy: editorId }]),",
        "  tx.insert(templates).values({ name: 'x', updatedBy: editorId }).onConflictDoUpdate({ set: { ...libraryEdit(editorId) } }),",
        "];",
      ]),
    ).toEqual([]);
  });

  test("a justified none directive in the comments above excuses one write", async () => {
    expect(
      await lint([
        ...preamble,
        "export const c = () => {",
        "  // last-editor: none - a usage counter, not a change to the item",
        "  tx.update(templates).set({ useCount: 1 });",
        "  // last-editor: none - counter",
        "  tx.update(templates).set({ useCount: 2 });",
        "  tx.update(templates).set({ useCount: 3 });",
        "  // last-editor: none - a derived search column, not an edit",
        "  // audit: skip - derived search state",
        "  tx.update(clauses).set({ searchVector: 'x' });",
        "  // last-editor: none - a derived search column, not an edit",
        "",
        "  tx.update(clauses).set({ searchVector: 'y' });",
        "};",
      ]),
    ).toEqual([5, 6, 12].map(lineAfterPreamble));
  });

  test("ignores tables outside the library", async () => {
    expect(
      await lint([
        ...preamble,
        "export const d = tx.update(entities).set({ name: 'x' });",
      ]),
    ).toEqual([]);
  });
});
