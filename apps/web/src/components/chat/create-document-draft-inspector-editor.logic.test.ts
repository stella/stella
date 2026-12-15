import { afterEach, expect, test } from "bun:test";

import { attachCreateDocumentDraftEditor } from "@/components/chat/create-document-draft-inspector-editor.logic";
import {
  __resetCreateDocumentDraftRuntimeForTests,
  saveCreateDocumentDraft,
} from "@/components/chat/create-document-draft-runtime";

afterEach(() => {
  __resetCreateDocumentDraftRuntimeForTests();
});

test("captures draft bytes before clearing the attached editor ref", async () => {
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  let wasAttachedAtExport = false;
  const editor = {
    getEditor: () => ({
      getDocx: async (options?: { mode?: string }) => {
        expect(options?.mode).toBe("full");
        wasAttachedAtExport = editorRef.current !== null;
        return bytes;
      },
    }),
  };
  const editorRef: { current: typeof editor | null } = { current: null };

  const detachEditor = attachCreateDocumentDraftEditor({
    editor,
    editorRef,
    toolCallId: "tool-1",
  });
  detachEditor();

  expect(await saveCreateDocumentDraft("tool-1")).toEqual({
    status: "saved",
    buffer: bytes,
  });
  expect(wasAttachedAtExport).toBe(true);
  expect(editorRef.current).toBeNull();
});
