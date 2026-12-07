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

// A library write that does not name its editor.
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
const _unstamped = tx.update(templates).set({ name: "x", updatedAt: new Date() });
// oxlint-disable-next-line require-library-last-editor/require-library-last-editor
const _anonymous = tx.insert(clauses).values({ title: "x" });

// Writes that name the editor, a justified system write, and other tables.
// expect-clean: require-library-last-editor/require-library-last-editor
const _stamped = tx.update(templates).set({ name: "x", ...libraryEdit(editorId) });
// expect-clean: require-library-last-editor/require-library-last-editor
const _created = tx.insert(clauses).values({ title: "x", updatedBy: editorId });
// last-editor: none - a usage counter, not a change to the item
const _counter = tx.update(templates).set({ useCount: 1 });
// expect-clean: require-library-last-editor/require-library-last-editor
const _other = tx.update(entities).set({ name: "x" });

export const __requireLibraryLastEditorFixture = {
  _unstamped,
  _anonymous,
  _stamped,
  _created,
  _counter,
  _other,
};
