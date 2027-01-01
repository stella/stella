import { Result } from "better-result";
import { expect, test } from "bun:test";

import { createTypingEditor } from "./editor-snapshot.test-fixtures";
import { writeShownDocument } from "./use-docx-download-source";

const shownWith = (
  editor: ReturnType<typeof createTypingEditor>["editor"] | null,
) => ({
  isShared: true,
  copySource: { buffer: new ArrayBuffer(4), shapesAllowed: undefined },
  editSession: { isDirty: false },
  editorRef: { current: editor },
  hasSessionChangesRef: { current: false },
});

test("a shared document is written from the screen and its edit stays as it is", async () => {
  const { editor, type } = createTypingEditor();
  type("Typed by two people.");
  const shown = shownWith(editor);
  const written = await writeShownDocument(shown);
  expect(Result.isOk(written) && new TextDecoder().decode(written.value)).toBe(
    "Typed by two people.",
  );
  expect(shown.hasSessionChangesRef.current).toBe(false);
  expect(editor.hasPendingChanges()).toBe(true);
});

test.each(["no editor", "an editor that cannot write"])(
  "%s gives a failure, not an empty file",
  async (kind) => {
    const { editor, type } = createTypingEditor({
      writing: async () => false,
    });
    type("Typed.");
    const written = await writeShownDocument(
      shownWith(kind === "no editor" ? null : editor),
    );
    expect(Result.isError(written)).toBe(true);
  },
);
