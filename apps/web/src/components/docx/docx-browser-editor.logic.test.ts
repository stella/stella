import { describe, expect, test } from "bun:test";

import { keysOf } from "@/lib/arrays";

import {
  getDocxEditAccess,
  getDocxEditBlockReason,
  getDocxLeaveAction,
  selectDocxBrowserEditorBuffer,
  selectEditorBuffer,
  selectPreviewFile,
  shouldBlockDocxEdit,
  shouldFinalizeEditSession,
  shouldPromptReadonlyUnlock,
  shouldRequestEditFromMouseDown,
  shouldReuseCollaborationPublication,
  shouldUseDocxBrowserEditor,
} from "./docx-browser-editor.logic";
import type {
  DocxDocumentLoad,
  DocxEditAccess,
  DocxPreviewFile,
} from "./docx-browser-editor.logic";
import type { EditSessionState } from "./use-edit-session.logic";

const bufferFrom = (values: number[]) => new Uint8Array(values).buffer;

const previewFile = (buffer: ArrayBuffer): DocxPreviewFile => ({
  buffer,
  fileId: "file-1",
  fileName: "Contract.docx",
  mimeType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  originalMimeType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
});

describe("DOCX browser editor preview selection", () => {
  test("reuses the optimistic saved buffer when the server preview bytes match", () => {
    const optimisticBuffer = bufferFrom([1, 2, 3]);
    const serverFile = previewFile(bufferFrom([1, 2, 3]));

    const selected = selectPreviewFile({
      file: serverFile,
      fieldId: "field-1",
      optimisticPreview: {
        fieldId: "field-1",
        file: previewFile(optimisticBuffer),
      },
    });

    expect(selected.buffer).toBe(optimisticBuffer);
  });

  test("ignores optimistic previews from another field", () => {
    const serverBuffer = bufferFrom([1, 2, 3]);
    const serverFile = previewFile(serverBuffer);

    const selected = selectPreviewFile({
      file: serverFile,
      fieldId: "field-1",
      optimisticPreview: {
        fieldId: "field-2",
        file: previewFile(bufferFrom([1, 2, 3])),
      },
    });

    expect(selected.buffer).toBe(serverBuffer);
  });
});

describe("DOCX browser editor buffer selection", () => {
  test("uses the edit-session buffer when unlocking", () => {
    const editingBuffer = bufferFrom([1]);
    const previewBuffer = bufferFrom([4]);

    expect(
      selectEditorBuffer({
        status: "editing",
        editingBuffer,
        lastEditingBuffer: bufferFrom([2]),
        preservedLoadedBuffer: null,
        previewBuffer,
      }),
    ).toBe(editingBuffer);
  });

  test("uses the edit-session buffer when no preview is mounted", () => {
    const editingBuffer = bufferFrom([1]);

    expect(
      selectEditorBuffer({
        status: "editing",
        editingBuffer,
        lastEditingBuffer: null,
        preservedLoadedBuffer: null,
        previewBuffer: undefined,
      }),
    ).toBe(editingBuffer);
  });

  test("keeps the last editing buffer mounted during finalize", () => {
    const lastEditingBuffer = bufferFrom([2]);

    expect(
      selectEditorBuffer({
        status: "saving",
        lastEditingBuffer,
        preservedLoadedBuffer: bufferFrom([3]),
        previewBuffer: bufferFrom([4]),
      }),
    ).toBe(lastEditingBuffer);
  });

  test("keeps the already-loaded document mounted after save returns to readonly", () => {
    const preservedLoadedBuffer = bufferFrom([3]);

    expect(
      selectEditorBuffer({
        status: "idle",
        lastEditingBuffer: bufferFrom([2]),
        preservedLoadedBuffer,
        previewBuffer: bufferFrom([4]),
      }),
    ).toBe(preservedLoadedBuffer);
  });

  test("keeps the taken-over document mounted with its unsaved changes", () => {
    const lastEditingBuffer = bufferFrom([2]);

    expect(
      selectDocxBrowserEditorBuffer({
        collaborationSeedBuffer: null,
        lastEditingBuffer,
        preservedLoadedBuffer: bufferFrom([3]),
        previewBuffer: bufferFrom([4]),
        state: {
          status: "released",
          reason: "takenOver",
          hasUnsavedChanges: true,
        },
      }),
    ).toBe(lastEditingBuffer);
  });

  test("shows the preview when the take-over arrived before any edit", () => {
    const previewBuffer = bufferFrom([4]);

    expect(
      selectDocxBrowserEditorBuffer({
        collaborationSeedBuffer: null,
        lastEditingBuffer: null,
        preservedLoadedBuffer: null,
        previewBuffer,
        state: {
          status: "released",
          reason: "takenOver",
          hasUnsavedChanges: false,
        },
      }),
    ).toBe(previewBuffer);
  });

  test("falls back to the preview buffer for ordinary readonly loads", () => {
    const previewBuffer = bufferFrom([4]);

    expect(
      selectEditorBuffer({
        status: "idle",
        lastEditingBuffer: null,
        preservedLoadedBuffer: null,
        previewBuffer,
      }),
    ).toBe(previewBuffer);
  });

  test("always uses the original source while collaborating", () => {
    const seedBuffer = bufferFrom([7]);
    const selected = selectDocxBrowserEditorBuffer({
      collaborationSeedBuffer: seedBuffer,
      lastEditingBuffer: bufferFrom([5]),
      preservedLoadedBuffer: bufferFrom([6]),
      previewBuffer: bufferFrom([4]),
      state: { status: "idle" },
    });

    expect(selected).toBe(seedBuffer);
  });

  test("uses normal session selection without a collaboration source", () => {
    const previewBuffer = bufferFrom([4]);

    expect(
      selectDocxBrowserEditorBuffer({
        collaborationSeedBuffer: null,
        lastEditingBuffer: null,
        preservedLoadedBuffer: null,
        previewBuffer,
        state: { status: "idle" },
      }),
    ).toBe(previewBuffer);
  });
});

describe("DOCX readonly unlock prompt", () => {
  test("prompts only when readonly editing is available", () => {
    expect(
      shouldPromptReadonlyUnlock({ canUnlock: true, isEditing: false }),
    ).toBe(true);
    expect(
      shouldPromptReadonlyUnlock({ canUnlock: false, isEditing: false }),
    ).toBe(false);
    expect(
      shouldPromptReadonlyUnlock({ canUnlock: true, isEditing: true }),
    ).toBe(false);
  });

  test("toolbar commands never unlock a readonly document", () => {
    expect(
      shouldRequestEditFromMouseDown({
        canUnlock: true,
        isEditing: false,
        isToolbarTarget: true,
      }),
    ).toBe(false);
    expect(
      shouldRequestEditFromMouseDown({
        canUnlock: true,
        isEditing: false,
        isToolbarTarget: false,
      }),
    ).toBe(true);
  });
});

const OPEN_SESSION = {
  status: "editing",
  draft: { sessionId: "session-1", entityId: "document" },
  sessionToken: "token-1",
  buffer: bufferFrom([1]),
  fileName: "Contract.docx",
} as const satisfies EditSessionState;

const NO_ROOM = {
  canEditCollaboratively: false,
  isCollaborativeEditing: false,
};
const ROOM = { canEditCollaboratively: true, isCollaborativeEditing: true };

describe("DOCX edit access", () => {
  const BY_LOAD = {
    loading: { type: "loading" },
    shown: { type: "editing" },
    unreadable: { type: "blocked", reason: "unreadable" },
  } as const satisfies Record<DocxDocumentLoad, DocxEditAccess>;

  for (const documentLoad of keysOf(BY_LOAD)) {
    test(`a session of this tab and a shared one answer alike while the document is ${documentLoad}`, () => {
      expect(
        getDocxEditAccess({
          collaboration: NO_ROOM,
          documentLoad,
          state: OPEN_SESSION,
        }),
      ).toEqual(BY_LOAD[documentLoad]);
      expect(
        getDocxEditAccess({
          collaboration: ROOM,
          documentLoad,
          state: { status: "idle" },
        }),
      ).toEqual(BY_LOAD[documentLoad]);
    });

    test(`without a session that takes edits none are taken while the document is ${documentLoad}`, () => {
      expect(
        getDocxEditAccess({
          collaboration: NO_ROOM,
          documentLoad,
          state: { status: "idle" },
        }),
      ).toEqual({ type: "closed" });
      expect(
        getDocxEditAccess({
          collaboration: NO_ROOM,
          documentLoad,
          state: {
            status: "released",
            reason: "takenOver",
            hasUnsavedChanges: true,
          },
        }),
      ).toEqual({ type: "blocked", reason: "released" });
      expect(
        getDocxEditAccess({
          collaboration: { ...ROOM, canEditCollaboratively: false },
          documentLoad,
          state: { status: "idle" },
        }),
      ).toEqual({ type: "blocked", reason: "readOnly" });
    });
  }
});

describe("DOCX edit finalization", () => {
  test("finalizes if the live editor has pending changes before dirty state catches up", () => {
    expect(
      shouldFinalizeEditSession({
        isDirty: false,
        hasSessionChanges: false,
        hasPendingEditorChanges: true,
      }),
    ).toBe(true);
  });

  test("finalizes previously checkpointed session changes even after dirty resets", () => {
    expect(
      shouldFinalizeEditSession({
        isDirty: false,
        hasSessionChanges: true,
        hasPendingEditorChanges: false,
      }),
    ).toBe(true);
  });

  test("cancels when there were no edit-session changes", () => {
    expect(
      shouldFinalizeEditSession({
        isDirty: false,
        hasSessionChanges: false,
        hasPendingEditorChanges: false,
      }),
    ).toBe(false);
  });
});

describe("DOCX route leave policy", () => {
  test("retries a failed finalization and blocks other in-flight or failed saves", () => {
    expect(
      getDocxLeaveAction({
        status: "error",
        reason: "unknown",
        source: "finalize",
      }),
    ).toBe("retryFinalize");
    expect(getDocxLeaveAction({ status: "saving" })).toBe("block");
  });

  test("lets the reader leave a session another tab took over", () => {
    expect(
      getDocxLeaveAction({
        status: "released",
        reason: "takenOver",
        hasUnsavedChanges: true,
      }),
    ).toBe("allow");
  });

  test("finalizes active edits and allows sessions without an acquired lock", () => {
    expect(
      getDocxLeaveAction({
        status: "editing",
        draft: { sessionId: "session-1", entityId: "document" },
        sessionToken: "token-1",
        buffer: bufferFrom([1]),
        fileName: "Contract.docx",
      }),
    ).toBe("finalize");
    expect(getDocxLeaveAction({ status: "idle" })).toBe("allow");
    expect(getDocxLeaveAction({ status: "opening" })).toBe("allow");
  });
});

describe("collaboration publication retry", () => {
  const current = {
    documentMutationRevision: 8,
    generation: 2,
    roomId: "room-current",
  };

  test("reuses idempotency only for the same room generation and mutation cut", () => {
    expect(
      shouldReuseCollaborationPublication({ current, pending: current }),
    ).toBe(true);
    expect(
      shouldReuseCollaborationPublication({
        current,
        pending: { ...current, documentMutationRevision: 7 },
      }),
    ).toBe(false);
    expect(
      shouldReuseCollaborationPublication({
        current,
        pending: { ...current, generation: 1 },
      }),
    ).toBe(false);
    expect(
      shouldReuseCollaborationPublication({
        current,
        pending: { ...current, roomId: "room-previous" },
      }),
    ).toBe(false);
  });
});

describe("DOCX unsupported edit guard", () => {
  test("blocks until compatibility inspection explicitly allows editing", () => {
    expect(shouldBlockDocxEdit({ canSafelyEdit: false })).toBe(true);
    expect(shouldBlockDocxEdit({ canSafelyEdit: true })).toBe(false);
    expect(shouldBlockDocxEdit({ canSafelyEdit: undefined })).toBe(true);
  });

  test("reports why editing is blocked", () => {
    expect(getDocxEditBlockReason({ canSafelyEdit: undefined })).toBe(
      "pendingCompatibility",
    );
    expect(getDocxEditBlockReason({ canSafelyEdit: false })).toBe("unsafe");
    expect(getDocxEditBlockReason({ canSafelyEdit: true })).toBeNull();
  });
});

describe("DOCX browser editor route selection", () => {
  test("uses the DOCX browser editor for any DOCX with a file property", () => {
    expect(
      shouldUseDocxBrowserEditor({
        isDocxFile: true,
        hasFilePropertyId: true,
      }),
    ).toBe(true);
  });

  test("falls back for non-DOCX or files without a file property", () => {
    expect(
      shouldUseDocxBrowserEditor({
        isDocxFile: false,
        hasFilePropertyId: true,
      }),
    ).toBe(false);
    expect(
      shouldUseDocxBrowserEditor({
        isDocxFile: true,
        hasFilePropertyId: false,
      }),
    ).toBe(false);
  });
});
