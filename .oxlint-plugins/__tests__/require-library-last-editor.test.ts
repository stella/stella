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
  'import { agentSkills as skillRows, playbookDefinitions } from "@/api/db/schema";',
  'import { libraryEdit } from "@/api/lib/library/last-editor";',
  "type Builder = {",
  "  set: (value: unknown) => Builder;",
  "  values: (value: unknown) => Builder;",
  "  where: (value: unknown) => Builder;",
  "  onConflictDoUpdate: (value: unknown) => Builder;",
  "  onConflictDoNothing: () => Builder;",
  "  returning: (value?: unknown) => Builder;",
  "};",
  "type Handle = {",
  "  insert: (table: unknown) => Builder;",
  "  update: (table: unknown) => Builder;",
  "};",
  "declare const tx: Handle;",
  "declare const editorId: string;",
  "declare const rows: { title: string }[];",
  "declare const updates: Record<string, unknown>;",
  "declare const approvedAt: Date;",
  "declare const user: { id: string };",
  "declare const prepared: { clause: { title: string } }[];",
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
        "  tx.insert(clauses).values({ title: 'x', updatedBy: null }),",
        "  tx.update(templates).set({ name: 'x', updatedAt: new Date(), updatedBy: undefined }),",
        "  tx.insert(clauses).values({ title: 'x', updatedBy: rows.length > 0 ? editorId : null }),",
        "  tx.update(templates).set({ name: 'x', updatedBy: editorId }),",
        "  tx.update(skillRows).set({ name: 'x' }),",
        "  tx.insert(templates).values({ name: 'x', updatedBy: editorId }).onConflictDoUpdate({ set: { name: 'x', updatedBy: editorId } }),",
        "];",
      ]),
    ).toEqual(
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(lineAfterPreamble),
    );
  });

  test("follows an insert builder held in a variable", async () => {
    expect(
      await lint([
        ...preamble,
        "export const e = async (replay: boolean) => {",
        "  const insert = tx.insert(skillRows).values({ name: 'x', updatedBy: editorId });",
        "  const rows = replay ? await insert.onConflictDoNothing() : await insert.returning();",
        "  const upsert = tx.insert(skillRows).values({ name: 'x', updatedBy: editorId });",
        "  await upsert.onConflictDoUpdate({ set: { name: 'y' } });",
        "  const handed = tx.insert(templates).values({ name: 'x', updatedBy: editorId });",
        "  return [rows, handed];",
        "};",
      ]),
    ).toEqual([4, 6].map(lineAfterPreamble));
  });

  test("reports a write whose table it cannot trace to the schema", async () => {
    expect(
      await lint([
        ...preamble,
        "export const f = (table: typeof templates) => {",
        "  const local = table;",
        "  return [",
        "    tx.update(table).set({ name: 'x' }),",
        "    tx.insert(local).values({ name: 'x' }),",
        "    tx.update(playbookDefinitions).set({ name: 'x', ...libraryEdit(editorId) }),",
        "  ];",
        "};",
      ]),
    ).toEqual([4, 5].map(lineAfterPreamble));
  });

  // Writers as they stood before they recorded an editor, taken from the
  // handlers they came from: each one is a real hit.
  test("fires on sampled writers from before the editor column", async () => {
    expect(
      await lint([
        ...preamble,
        "export const g = async () => {",
        "  // handlers/templates/update.ts",
        "  await tx.update(templates).set(updates);",
        "  // handlers/clauses/import.ts",
        "  await tx.insert(clauses).values(prepared.map(({ clause }) => clause));",
        "  // handlers/skills/update.ts",
        "  await tx.update(skillRows).set(updates);",
        "  // handlers/playbooks/approve.ts",
        "  await tx.update(playbookDefinitions).set({",
        "    status: 'approved',",
        "    approvedAt,",
        "    approvedBy: user.id,",
        "    updatedAt: approvedAt,",
        "  });",
        "  // lib/skills/install.ts",
        "  const insert = tx.insert(skillRows).values({ name: 'x', userId: user.id });",
        "  return await insert.onConflictDoNothing();",
        "};",
      ]),
    ).toEqual([3, 5, 7, 9, 16].map(lineAfterPreamble));
  });

  test("accepts writes that name the editor however the payload is built", async () => {
    expect(
      await lint([
        ...preamble,
        "const stamped = { name: 'x', ...libraryEdit(editorId) };",
        "export const b = [",
        "  tx.update(templates).set({ name: 'x', ...libraryEdit(editorId) }),",
        "  tx.update(schema.clauses).set({ title: 'x', updatedAt: new Date(), updatedBy: editorId }),",
        "  tx.update(skillRows).set({ name: 'x', updatedBy: editorId }),",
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
        "  // last-editor: none - a usage counter, not a change to the item",
        "  tx.update(templates).set({ useCount: 4, updatedAt: new Date() });",
        "  // last-editor: none - a usage counter, not a change to the item",
        "  tx.update(templates).set(updates);",
        "  // last-editor: none - starter rows no person wrote",
        "  tx.insert(skillRows).values(rows.map((row) => ({ name: row.title, enabled: true })));",
        "  // last-editor: none - starter rows no person wrote",
        "  tx.insert(skillRows).values(rows.map((row) => ({ ...row, enabled: true })));",
        "};",
      ]),
    ).toEqual([5, 6, 12, 14, 16, 20].map(lineAfterPreamble));
  });

  test("reads only the real stamp, the last spread and a sure editor", async () => {
    expect(
      await lint([
        ...preamble,
        'import { libraryEdit as stamp } from "@/api/lib/library/last-editor";',
        "declare const member: { id: string } | null;",
        "declare const maybeId: string | null;",
        "declare const fallbackId: string;",
        "export const f = (optionalId?: string) => {",
        "  const libraryEdit = (id: string) => ({ updatedBy: id, updatedAt: new Date() });",
        "  return [",
        "    tx.update(templates).set({ name: 'x', ...libraryEdit(editorId) }),",
        "    tx.update(templates).set({ ...stamp(editorId), name: 'x' }),",
        "    tx.update(templates).set({ ...stamp(editorId), ...updates }),",
        "    tx.update(templates).set({ ...updates, ...stamp(editorId) }),",
        "    tx.insert(clauses).values({ title: 'x', updatedBy: member?.id }),",
        "    tx.insert(clauses).values({ title: 'x', updatedBy: maybeId }),",
        "    tx.insert(clauses).values({ title: 'x', updatedBy: optionalId }),",
        "    tx.insert(clauses).values({ title: 'x', updatedBy: rows.length > 0 && editorId }),",
        "    tx.insert(clauses).values({ title: 'x', updatedBy: maybeId ?? fallbackId }),",
        "    tx.update(templates).set({ ...stamp(editorId), [maybeId ?? 'k']: 'x' }),",
        "  ];",
        "};",
      ]),
    ).toEqual(
      [8, 10, 12, 13, 14, 15, 17].map((line) => lineAfterPreamble(line)),
    );
  });

  test("reads raw SQL writes to the library tables", async () => {
    expect(
      await lint([
        ...preamble,
        'import { sql } from "drizzle-orm";',
        "declare const db: { execute: (query: unknown) => Promise<unknown> };",
        "const renameAll = sql`UPDATE public.clauses SET title = 'x'`;",
        "export const g = async () => {",
        "  await db.execute(sql`UPDATE templates SET name = 'x'`);",
        "  await db.execute(sql`INSERT INTO \"agent_skills\" (name) VALUES ('x')`);",
        `  await db.execute(sql\`UPDATE \${playbookDefinitions} SET name = 'x'\`);`,
        "  await db.execute(renameAll);",
        `  await db.execute(sql\`UPDATE \${entities} SET name = 'x'\`);`,
        `  await db.execute(sql\`DELETE FROM templates WHERE id = \${editorId}\`);`,
        "  // last-editor: none - a usage counter, not a change to the item",
        "  await db.execute(sql`UPDATE templates SET use_count = use_count + 1`);",
        "  // last-editor: none - a usage counter, not a change to the item",
        "  await db.execute(sql`UPDATE templates SET use_count = 1, updated_at = now()`);",
        `  await db.execute(sql\`UPDATE \${updates} SET name = 'x'\`);`,
        "};",
      ]),
    ).toEqual([5, 6, 7, 8, 14, 15].map((line) => lineAfterPreamble(line)));
  });

  test("reads plain statements a connection queries", async () => {
    expect(
      await lint([
        ...preamble,
        'import { sql } from "drizzle-orm";',
        'import { nonLibraryTableSql } from "@/api/lib/library/last-editor";',
        "declare const connection: {",
        "  query: (text: string, params?: unknown[]) => Promise<unknown[]>;",
        "  unsafe: (text: string) => Promise<unknown[]>;",
        "  execute: (query: unknown) => Promise<unknown>;",
        "};",
        "declare const tableName: string;",
        "declare const stateTable: never;",
        "const LIBRARY = 'style_sets';",
        "const LEDGER = 'invoices';",
        "export const h = async () => {",
        "  await connection.query('UPDATE public.templates SET name = $1', ['x']);",
        "  await connection.unsafe(\"INSERT INTO clauses (title) VALUES ('x')\");",
        `  await connection.query(\`UPDATE public.\${tableName} SET name = $1\`, ['x']);`,
        `  await connection.query(\`UPDATE public.\${LIBRARY} SET name = $1\`, ['x']);`,
        `  await connection.query(\`UPDATE public.\${LEDGER} SET status = $1\`, ['x']);`,
        "  await connection.query('SELECT 1 FROM public.templates WHERE updated_by IS NULL');",
        "  await connection.query('UPDATE public.database_backfill_states SET cursor = NULL');",
        `  await connection.execute(sql\`UPDATE \${nonLibraryTableSql(stateTable)} SET status = 'x'\`);`,
        "  // last-editor: none - history names the editor; a repair, not an edit",
        `  await connection.query(\`UPDATE public.\${tableName} SET updated_by = $1\`, ['x']);`,
        "  // last-editor: none - history names the editor; a repair, not an edit",
        `  await connection.query(\`UPDATE public.\${tableName} SET updated_by = $1, updated_at = now()\`, ['x']);`,
        "};",
      ]),
    ).toEqual([13, 14, 15, 16, 24].map((line) => lineAfterPreamble(line)));
  });

  test("reads both statements a conditional may run", async () => {
    expect(
      await lint([
        ...preamble,
        'import { sql } from "drizzle-orm";',
        'import { nonLibraryTableSql } from "@/api/lib/library/last-editor";',
        "declare const db: { execute: (query: unknown) => Promise<unknown> };",
        "declare const source: unknown;",
        "declare const stateTable: never;",
        "declare const tableName: string;",
        "export const c = async () => {",
        "  await db.execute(source === null ? sql`UPDATE invoices SET status = 'x'` : sql`UPDATE templates SET name = 'x'`);",
        "  await db.execute(source === null ? sql`UPDATE invoices SET status = 'x'` : sql`UPDATE contacts SET name = 'x'`);",
        `  await db.execute(source === null ? sql\`UPDATE \${nonLibraryTableSql(stateTable)} SET status = 'x'\` : sql\`WITH s AS (\${source}) UPDATE \${nonLibraryTableSql(stateTable)} SET status = 'x'\`);`,
        `  await db.execute(source === null ? sql\`UPDATE invoices SET status = 'x'\` : sql\`UPDATE \${tableName} SET status = 'x'\`);`,
        "};",
      ]),
    ).toEqual([8, 11].map((line) => lineAfterPreamble(line)));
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
