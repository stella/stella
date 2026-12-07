import { sql } from "drizzle-orm";

import { clauses, entities, templates } from "@/api/db/schema";
import { libraryEdit } from "@/api/lib/library/last-editor";

type Builder = {
  set: (value: unknown) => Builder;
  values: (value: unknown) => Builder;
  where: (value: unknown) => Builder;
};
declare const tx: {
  insert: (table: unknown) => Builder;
  update: (table: unknown) => Builder;
};
declare const editorId: string;
declare const member: { id: string } | null;
declare const updates: Record<string, unknown>;
declare const db: { execute: (query: unknown) => Promise<unknown> };
declare const connection: { query: (text: string) => Promise<unknown[]> };

// A library write that does not name its editor.
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _unstamped = tx.update(templates).set({ name: "x", updatedAt: new Date() });
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _anonymous = tx.insert(clauses).values({ title: "x" });
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _nobody = tx.insert(clauses).values({ title: "x", updatedBy: null });
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _overwritten = tx.update(templates).set({ ...libraryEdit(editorId), ...updates });
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _maybeNobody = tx.insert(clauses).values({ title: "x", updatedBy: member?.id });
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _raw = db.execute(sql`UPDATE templates SET name = 'x'`);
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _rawQuery = connection.query("UPDATE public.clauses SET title = 'x'");
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _rawEither = db.execute(member === null ? sql`UPDATE invoices SET status = 'x'` : sql`UPDATE templates SET name = 'x'`);
// last-editor: none - a usage counter, not a change to the item
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
export const _counterMovesTime = tx.update(templates).set({ useCount: 1, updatedAt: new Date() });

// Writes that name the editor, a justified system write, and other tables.
// Each builder is exported, not handed on, so the rule reads its whole chain.
// expect-clean: require-library-last-editor/require-library-last-editor
export const _stamped = tx.update(templates).set({ name: "x", ...libraryEdit(editorId) });
// expect-clean: require-library-last-editor/require-library-last-editor
export const _created = tx.insert(clauses).values({ title: "x", updatedBy: editorId });
// last-editor: none - a usage counter, not a change to the item
export const _counter = tx.update(templates).set({ useCount: 1 });
// last-editor: none - a usage counter, not a change to the item
export const _rawCounter = db.execute(sql`UPDATE templates SET use_count = use_count + 1`);
// expect-clean: require-library-last-editor/require-library-last-editor
export const _ledgerQuery = connection.query("UPDATE public.invoices SET status = 'x'");
// expect-clean: require-library-last-editor/require-library-last-editor
export const _ledgerEither = db.execute(member === null ? sql`UPDATE invoices SET status = 'x'` : sql`UPDATE contacts SET name = 'x'`);
// expect-clean: require-library-last-editor/require-library-last-editor
export const _other = tx.update(entities).set({ name: "x" });

