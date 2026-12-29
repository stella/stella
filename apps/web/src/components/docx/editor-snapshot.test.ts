import { expect, test } from "bun:test";

import { checkpointBeforeLeave } from "./checkpoint-protocol";
import { createDocumentRecord } from "./editor-snapshot";
import { createTypingEditor } from "./editor-snapshot.test-fixtures";

/** Types into an editor and takes it off the page. */
const typeAndLeave = (record: ReturnType<typeof createDocumentRecord>) => {
  const { editor, setOnPage, type } = createTypingEditor();
  const detach = record.attachEditor(editor);
  type("Typed.");
  detach?.();
  setOnPage(false);
};

test("the record keeps what a leaving editor held only while a session is open", () => {
  const changes: boolean[] = [];
  const record = createDocumentRecord((isUnsaved) => {
    changes.push(isUnsaved);
  });

  typeAndLeave(record);
  expect(record.holdsUnsavedWork()).toBe(false);
  expect(changes).toEqual([]);

  record.begin();
  typeAndLeave(record);
  expect(record.holdsUnsavedWork()).toBe(true);
  // An upload that ends now cannot speak for what the editor left with.
  record.markStored();
  expect(record.holdsUnsavedWork()).toBe(true);

  record.end();
  expect(record.holdsUnsavedWork()).toBe(false);
  typeAndLeave(record);
  expect(record.holdsUnsavedWork()).toBe(false);
});

test("a second outdated recovery cannot offer a stale download on leave", async () => {
  const { editor } = createTypingEditor();
  const snapshot = await checkpointBeforeLeave(
    () => async () => ({
      type: "answered",
      buffer: new ArrayBuffer(1),
      checkpoint: { type: "recover", recover: async () => true },
      unsaved: "newer",
    }),
    { current: editor },
    () => undefined,
  );
  expect(snapshot).toBeNull();
});
