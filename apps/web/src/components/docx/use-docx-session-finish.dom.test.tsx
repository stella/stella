import { createRef, type ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { STORAGE_FULL_CODE } from "@stll/api-contract/request-delivery";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import type { UnwrittenText } from "./editor-snapshot";
import {
  changedEditor,
  neverUnwritten,
  UNWATCHED,
} from "./editor-snapshot.test-fixtures";
import type { DocxBrowserEditorActions } from "./use-docx-browser-editor-actions";
import type { UseDocxSessionFinishOptions } from "./use-docx-session-finish";
import type { EditSession } from "./use-edit-session";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { pageNotices } = await import("@/lib/account/page-notices");
const { stellaToast } = await import("@stll/ui/toast");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { APIError } = await import("@/lib/errors/api");
const { expectSession } = await import("@/lib/errors/session-expired");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { openTestDraft } =
  await import("./docx-draft-suggestions.test-fixtures");
const { useDocxCheckpointAutosave } =
  await import("./use-docx-checkpoint-autosave");
const { useDocxBrowserEditorActions } =
  await import("./use-docx-browser-editor-actions");
const { useDocxSessionFinish } = await import("./use-docx-session-finish");
const englishMessages = await loadLocaleMessages("en");

// Nothing in this test loads the SDK, so every report goes to the default.
const captureError = jest.spyOn(noopAnalytics, "captureError");

afterEach(() => {
  cleanup();
  captureError.mockClear();
  expectSession(false);
  resetUserErrorReportDedupeForTests();
});
afterAll(unregisterDomEnvironment);

const wrapper = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={englishMessages}>
    {children}
  </IntlProvider>
);

const { draft: DRAFT } = openTestDraft({ entityId: "entity-1" });
const EDITING = {
  status: "editing",
  draft: DRAFT,
  sessionToken: "token",
  buffer: new ArrayBuffer(0),
  fileName: "Lease.docx",
} as const;

const renderDesktopSession = (
  session: Omit<
    UseDocxSessionFinishOptions["editSession"],
    "state" | "explainBlockedSave" | "finalizeStored" | "holdsStoredEdit"
  > &
    Partial<Pick<EditSession, "finalizeStored" | "holdsStoredEdit" | "state">> &
    Pick<EditSession, "saveCheckpoint">,
  editorRef: UseDocxSessionFinishOptions["editorRef"],
  keepUnwritten: () => Promise<UnwrittenText> = neverUnwritten,
) => {
  const editSession = {
    state: EDITING,
    explainBlockedSave: () => false,
    finalizeStored: () => panic("Closing finishes with a save"),
    holdsStoredEdit: () => false,
    ...session,
  };
  const onClose = mock(() => {});
  const setAutosaveStatus = mock(
    (
      _status: Parameters<UseDocxSessionFinishOptions["setAutosaveStatus"]>[0],
    ) => {},
  );
  const hasSessionChangesRef = { current: editSession.isDirty };
  const finalizedBufferRef: UseDocxSessionFinishOptions["finalizedBufferRef"] =
    {
      current: null,
    };
  const collaboration: UseDocxSessionFinishOptions["collaboration"] = {
    cancelCollaboration: () => {},
    isCollaborativeEditing: false,
    publishCollaborationVersion: async () => true,
  };
  const { result } = renderHook(
    () => {
      const {
        finishAfterCheckpoints,
        flushPendingChanges,
        handleChange,
        isClosing,
      } = useDocxCheckpointAutosave({
        editorRef,
        hasSessionChangesRef,
        isCollaborativeEditing: false,
        isUnlocked: true,
        keepUnwritten,
        record: UNWATCHED,
        saveCheckpoint: editSession.saveCheckpoint,
        draft: DRAFT,
        setAutosaveStatus,
        timingSurface: "full-view",
      });
      const finish = useDocxSessionFinish({
        finishAfterCheckpoints,
        collaboration,
        editSession,
        editorRef,
        entityId: "entity-1",
        fieldId: "field-1",
        finalizedBufferRef,
        hasSessionChangesRef,
        lastEditingBufferRef: { current: null },
        onClose,
        optimisticPreviewRef: { current: null },
        preservedLoadedBufferRef: { current: null },
        previewFile: null,
        setAutosaveStatus,
      });
      return { ...finish, flushPendingChanges, handleChange, isClosing };
    },
    { wrapper },
  );
  return { onClose, result, finalizedBufferRef, setAutosaveStatus };
};

// Leaving an unchanged session releases the lock without saving a version.
const renderUnchangedDesktopSession = (
  releaseFailure: InstanceType<typeof APIError>,
) =>
  renderDesktopSession(
    {
      finalize: async () => {
        throw releaseFailure;
      },
      isDirty: false,
      saveCheckpoint: async () => ({ type: "saved" }),
    },
    { current: null },
  );

test("a release the expired session refused asks to sign in and reports nothing", async () => {
  expectSession(true);
  const addToast = jest.spyOn(stellaToast, "add");
  const { onClose, result } = renderUnchangedDesktopSession(
    new APIError({ status: 401, message: "Unauthorized" }),
  );

  let finished: boolean | undefined;
  await act(async () => {
    finished = await result.current.handleFinalize();
  });

  expect(finished).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  expect(addToast).not.toHaveBeenCalled();
  expect(pageNotices.getState().expired).not.toBeNull();
  expect(captureError).not.toHaveBeenCalled();
  addToast.mockRestore();
});

test("a session the server ended closes without a request", async () => {
  const finalize = mock(async () => true);
  const saveCheckpoint = mock(async () => ({ type: "noSession" }) as const);
  const { onClose, result } = renderDesktopSession(
    {
      finalize,
      isDirty: true,
      saveCheckpoint,
      state: { status: "released", reason: "ended" },
    },
    { current: null },
  );
  await act(async () => {
    expect(await result.current.handleFinalize()).toBe(true);
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(finalize).not.toHaveBeenCalled();
  expect(saveCheckpoint).not.toHaveBeenCalled();
});

test.each<{ name: string; text: UnwrittenText; leaves: boolean }>([
  {
    name: "stays while the text is only in this window",
    text: { type: "onScreen", error: new TypeError("offline") },
    leaves: false,
  },
  {
    name: "stays while the person keeps the text here",
    text: { type: "recover", recover: async () => false },
    leaves: false,
  },
  {
    name: "ends once the person has downloaded the text",
    text: { type: "recover", recover: async () => true },
    leaves: true,
  },
])(
  "leaving while the storage is full says so and $name",
  async ({ text, leaves }) => {
    const addToast = jest.spyOn(stellaToast, "add");
    const finalize = mock(async () => true);
    const refusal = new APIError({
      status: 413,
      code: STORAGE_FULL_CODE,
      message: "Full.",
    });
    const { onClose, result, setAutosaveStatus } = renderDesktopSession(
      {
        finalize,
        isDirty: true,
        saveCheckpoint: async () => ({ type: "refused", error: refusal }),
      },
      {
        current: {
          hasPendingChanges: () => false,
          save: async () => new ArrayBuffer(4),
        },
      },
      async () => text,
    );
    await act(async () => {
      expect(await result.current.handleFinalize()).toBe(leaves);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(setAutosaveStatus).toHaveBeenLastCalledWith("storageFull");
    expect(addToast.mock.calls.at(-1)?.[0]).toMatchObject({
      title: messages.folio.notSavedStorageFull,
      description: messages.folio.storageFullDescription,
      type: "error",
    });
    addToast.mockRestore();
  },
);

test("a failed release is reported once, as the failure the server answered", async () => {
  const releaseFailure = new APIError({
    status: 500,
    message: "Internal error",
  });
  const { onClose, result } = renderUnchangedDesktopSession(releaseFailure);

  let finished: boolean | undefined;
  await act(async () => {
    finished = await result.current.handleFinalize();
  });

  expect(finished).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  expect(captureError).toHaveBeenCalledTimes(1);
  expect(captureError.mock.calls[0]?.[0]).toBe(releaseFailure);
});

test.each([
  { changed: false, allowed: true },
  { changed: true, allowed: true },
  { changed: true, allowed: false },
])(
  "leaving a collaboration room publishes local edits only and waits for success ($changed, $allowed)",
  async ({ changed, allowed }) => {
    const hasSessionChangesRef = { current: changed };
    const publishCollaborationVersion = mock(async () => {
      if (allowed) {
        hasSessionChangesRef.current = false;
      }
      return allowed;
    });
    const finalize = mock(async () => true);
    const actions = new Map<string, DocxBrowserEditorActions>();
    const hostActionsRef = createRef<DocxBrowserEditorActions>();
    const disconnect = mock(() => {});
    const { unmount } = renderHook(
      () => {
        const finish = useDocxSessionFinish({
          finishAfterCheckpoints: async (complete) =>
            await complete(() => panic("A room takes no checkpoint")),
          collaboration: {
            cancelCollaboration: disconnect,
            isCollaborativeEditing: true,
            publishCollaborationVersion,
          },
          editSession: {
            finalize,
            isDirty: changed,
            explainBlockedSave: () => false,
            finalizeStored: () => panic("A room has no stored edit"),
            holdsStoredEdit: () => false,
            state: { status: "idle" },
          },
          editorRef: { current: null },
          entityId: "entity-1",
          fieldId: "field-1",
          finalizedBufferRef: { current: null },
          hasSessionChangesRef,
          lastEditingBufferRef: { current: null },
          onClose: () => {},
          optimisticPreviewRef: { current: null },
          preservedLoadedBufferRef: { current: null },
          previewFile: null,
          setAutosaveStatus: () => {},
        });
        useDocxBrowserEditorActions({
          actionsKey: "field-1",
          actionsMapRef: { current: actions },
          actionsRef: undefined,
          hostActionsRef,
          editSession: {
            state: { status: "idle" },
            finalize,
            record: UNWATCHED,
          },
          editorRef: { current: null },
          flushPendingChanges: async () => {},
          ...finish,
          isCollaborativeEditing: true,
          requestEditMode: async () => ({ type: "editing" }),
        });
      },
      { wrapper },
    );

    await act(async () => {
      expect(await actions.get("field-1")?.leave()).toBe(allowed);
      expect(disconnect).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) {
        expect(await hostActionsRef.current?.leave()).toBe(true);
      }
    });

    unmount();
    expect(hostActionsRef.current).toBeNull();
    expect(actions.size).toBe(0);
    expect(publishCollaborationVersion).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(finalize).not.toHaveBeenCalled();
  },
);

test("leaving waits for an autosave still serializing, then checkpoints the latest bytes last", async () => {
  const serializing = Promise.withResolvers<ArrayBuffer>();
  const finalizing = Promise.withResolvers<boolean>();
  const sent = Promise.withResolvers<undefined>();
  const original = new ArrayBuffer(1);
  const latest = new ArrayBuffer(2);
  const save = mock(async () => latest).mockImplementationOnce(
    async () => await serializing.promise,
  );
  const writes: ArrayBuffer[] = [];
  const { result } = renderDesktopSession(
    {
      isDirty: true,
      saveCheckpoint: async (buffer) => {
        writes.push(buffer);
        return { type: "saved" };
      },
      finalize: async () => {
        sent.resolve(undefined);
        return await finalizing.promise;
      },
    },
    { current: changedEditor(save) },
  );

  await act(async () => {
    const autosave = result.current.flushPendingChanges();
    expect(save).toHaveBeenCalledTimes(1);
    const leaving = result.current.handleFinalize();
    const secondLeave = result.current.handleFinalize();
    expect(save).toHaveBeenCalledTimes(1);
    serializing.resolve(original);
    await sent.promise;
    expect(result.current.isClosing).toBe(true);
    expect(writes).toEqual([original, latest]);

    const handoff = result.current.flushPendingChanges();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", ctrlKey: true }),
    );
    finalizing.resolve(true);
    expect(await leaving).toBe(true);
    expect(await secondLeave).toBe(true);
    await Promise.all([autosave, handoff]);
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([original, latest]);
});

test.each([
  { phase: "serialization", finishes: true, uploads: 2 },
  { phase: "upload", finishes: true, uploads: 2 },
  { phase: "another change", finishes: false, uploads: 2 },
  { phase: "lost reply", finishes: false, uploads: 1 },
  { phase: "lost second reply", finishes: false, uploads: 2 },
])(
  "a delayed change during close keeps a single input lock ($phase)",
  async ({ phase, finishes, uploads }) => {
    const first = new ArrayBuffer(1);
    const latest = new ArrayBuffer(2);
    const writes: ArrayBuffer[] = [];
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const second = Promise.withResolvers<undefined>();
    const settle = Promise.withResolvers<undefined>();
    const save = mock(async () => latest).mockImplementationOnce(async () => {
      if (phase === "serialization") {
        started.resolve(undefined);
        await release.promise;
      }
      return first;
    });
    const finalize = mock(async () => true);
    const { result, finalizedBufferRef } = renderDesktopSession(
      {
        isDirty: true,
        finalize,
        saveCheckpoint: async (bytes) => {
          writes.push(bytes);
          if (writes.length === 1) {
            started.resolve(undefined);
            await release.promise;
          } else {
            second.resolve(undefined);
            await settle.promise;
          }
          if (
            phase === "lost reply" ||
            (phase === "lost second reply" && writes.length === 2)
          ) {
            return { type: "unreachable", error: new TypeError("offline") };
          }
          return { type: "saved" };
        },
      },
      { current: changedEditor(save) },
    );

    await act(async () => {
      const leaving = result.current.handleFinalize();
      await started.promise;
      expect(result.current.isClosing).toBe(true);
      result.current.handleChange();
      const duplicate = result.current.handleFinalize();
      release.resolve(undefined);
      await Promise.race([second.promise, leaving]);
      expect(writes).toEqual(uploads === 1 ? [first] : [first, latest]);
      if (uploads === 2) {
        expect(result.current.isClosing).toBe(true);
        expect(finalize).not.toHaveBeenCalled();
        if (phase === "another change") {
          result.current.handleChange();
        }
      }
      settle.resolve(undefined);
      expect(await leaving).toBe(finishes);
      expect(await duplicate).toBe(finishes);
    });
    expect(result.current.isClosing).toBe(false);
    expect(save).toHaveBeenCalledTimes(uploads);
    expect(writes).toHaveLength(uploads);
    expect(finalize).toHaveBeenCalledTimes(finishes ? 1 : 0);
    expect(finalizedBufferRef.current).toBe(finishes ? latest : null);
  },
);

test("going on after a refused finish hands the new version no earlier text", async () => {
  const earlier = new ArrayBuffer(1);
  const handedOver: (ArrayBuffer | null)[] = [];
  const edit = { isStored: false };
  const { result, finalizedBufferRef } = renderDesktopSession(
    {
      isDirty: true,
      finalize: async () => false,
      finalizeStored: async () => {
        handedOver.push(finalizedBufferRef.current);
        return "finished";
      },
      holdsStoredEdit: () => edit.isStored,
      saveCheckpoint: async () => ({ type: "saved" }),
    },
    { current: changedEditor(async () => earlier) },
  );
  await act(async () => {
    expect(await result.current.handleFinalize()).toBe(false);
  });
  expect(finalizedBufferRef.current).toBe(earlier);

  // A later save stored other text, and the person goes on.
  edit.isStored = true;
  await act(async () => {
    expect(await result.current.handleFinalize("go on")).toBe(true);
  });
  expect(handedOver).toEqual([null]);
});

test("an unchanged session waits for the trailing checkpoint before releasing the lock", async () => {
  const serializing = Promise.withResolvers<ArrayBuffer>();
  const events: string[] = [];
  const save = mock(async () => new ArrayBuffer(2)).mockImplementationOnce(
    async () => await serializing.promise,
  );
  const { result } = renderDesktopSession(
    {
      isDirty: false,
      finalize: async () => {
        events.push("finalize");
        return true;
      },
      saveCheckpoint: async (buffer) => {
        events.push(`checkpoint-${buffer.byteLength}`);
        return { type: "saved" };
      },
    },
    { current: { save, hasPendingChanges: () => false } },
  );

  await act(async () => {
    const first = result.current.flushPendingChanges();
    const trailing = result.current.flushPendingChanges();
    expect(save).toHaveBeenCalledTimes(1);
    const leaving = result.current.handleFinalize();
    serializing.resolve(new ArrayBuffer(1));
    expect(await leaving).toBe(true);
    await Promise.all([first, trailing]);
  });
  expect(events).toEqual(["checkpoint-1", "checkpoint-2", "finalize"]);
});

test.each([
  { early: true, transfer: false },
  { early: false, transfer: false },
  { early: true, transfer: true },
  { early: false, transfer: true },
])(
  "reconnect retries a failed final checkpoint without closing (early $early, handoff $transfer)",
  async ({ early, transfer }) => {
    const started = Promise.withResolvers<undefined>();
    const fail = Promise.withResolvers<undefined>();
    const finalize = mock(async () => true);
    const original = new ArrayBuffer(1);
    const latest = new ArrayBuffer(2);
    const writes: ArrayBuffer[] = [];
    const save = mock(async () => latest).mockImplementationOnce(
      async () => original,
    );
    const { result, onClose } = renderDesktopSession(
      {
        isDirty: true,
        saveCheckpoint: async (bytes) => {
          writes.push(bytes);
          if (writes.length === 1) {
            started.resolve(undefined);
            await fail.promise;
            return { type: "unreachable", error: new TypeError("offline") };
          }
          return { type: "saved" };
        },
        finalize,
      },
      { current: changedEditor(save) },
    );

    await act(async () => {
      const leaving = result.current.handleFinalize();
      await started.promise;
      result.current.handleChange();
      const handoff = transfer
        ? result.current.flushPendingChanges()
        : undefined;
      if (early) {
        window.dispatchEvent(new Event("online"));
      }
      fail.resolve(undefined);
      expect(await leaving).toBe(false);
      await handoff;
      if (!early) {
        expect(writes).toEqual(transfer ? [original, latest] : [original]);
        window.dispatchEvent(new Event("online"));
      }
    });
    expect(result.current.isClosing).toBe(false);
    expect(writes).toEqual([original, latest]);
    expect(finalize).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  },
);

test("a handoff waiting on an unsuccessful close still saves its checkpoint", async () => {
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<boolean>();
  const save = mock(async () => new ArrayBuffer(1));
  const { result } = renderDesktopSession(
    {
      isDirty: true,
      saveCheckpoint: async () => ({ type: "saved" }),
      finalize: async () => {
        started.resolve(undefined);
        return await release.promise;
      },
    },
    { current: changedEditor(save) },
  );

  await act(async () => {
    const leaving = result.current.handleFinalize();
    await started.promise;
    expect(result.current.isClosing).toBe(true);
    const handoff = result.current.flushPendingChanges();
    expect(save).toHaveBeenCalledTimes(1);
    release.resolve(false);
    expect(await leaving).toBe(false);
    await handoff;
  });
  expect(result.current.isClosing).toBe(false);
  expect(save).toHaveBeenCalledTimes(2);
});

test.each(["offline", "superseded"])(
  "a missing final buffer after a %s checkpoint reports failure and keeps recovery available",
  async (phase) => {
    const first = new ArrayBuffer(1);
    const latest = new ArrayBuffer(2);
    const writes: ArrayBuffer[] = [];
    const snapshots = [first, null, latest];
    const finalize = mock(async () => true);
    const { result, setAutosaveStatus } = renderDesktopSession(
      {
        isDirty: true,
        finalize,
        saveCheckpoint: async (bytes) => {
          writes.push(bytes);
          if (writes.length === 1) {
            if (phase === "offline") {
              return { type: "unreachable", error: new TypeError("offline") };
            }
            result.current.handleChange();
          }
          return { type: "saved" };
        },
      },
      { current: changedEditor(async () => snapshots.shift() ?? null) },
      async () => ({ type: "onScreen", error: new TypeError("offline") }),
    );
    await act(async () => {
      if (phase === "offline") {
        await result.current.flushPendingChanges();
      }
      expect(await result.current.handleFinalize()).toBe(false);
    });
    expect(setAutosaveStatus).toHaveBeenLastCalledWith("failed");
    expect(writes).toEqual([first]);
    await act(async () => {
      if (phase === "offline") {
        window.dispatchEvent(new Event("online"));
      } else {
        await result.current.flushPendingChanges();
      }
    });
    expect(writes).toEqual([first, latest]);
    expect(finalize).not.toHaveBeenCalled();
  },
);

test("a failed finish restores the private copy status after locking", async () => {
  const finalize = async () => {
    setAutosaveStatus("synced");
    return false;
  };
  const { result, setAutosaveStatus } = renderDesktopSession(
    {
      finalize,
      isDirty: true,
      saveCheckpoint: mock(async () => ({ type: "saved" }) as const),
    },
    { current: changedEditor(async () => null) },
    async () => ({ type: "kept", end: null }),
  );
  await act(async () => {
    expect(await result.current.handleFinalize()).toBe(false);
  });
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("kept");
});

/** Leaves a document the editor cannot write, whose text became `text`. */
const leaveUnwritten = async (text: UnwrittenText) => {
  const finalize = mock(async () => true);
  const saveCheckpoint = mock(async () => ({ type: "saved" }) as const);
  const toast = jest.spyOn(stellaToast, "add");
  const { result, setAutosaveStatus } = renderDesktopSession(
    { finalize, isDirty: true, saveCheckpoint },
    { current: changedEditor(async () => null) },
    async () => text,
  );
  const left = await act(async () => await result.current.handleFinalize());
  const said = toast.mock.calls.map(([{ title }]): unknown => title);
  toast.mockRestore();
  expect(saveCheckpoint).not.toHaveBeenCalled();
  return { finalize, left, said, setAutosaveStatus };
};

test("leaving with the text kept as a copy closes and says what happened", async () => {
  const left = await leaveUnwritten({ type: "kept", end: null });
  expect(left.left).toBe(true);
  expect(left.finalize).toHaveBeenCalledTimes(1);
  expect(left.setAutosaveStatus).toHaveBeenLastCalledWith("kept");
  expect(left.said).toEqual([englishMessages.folio.unsavedCopyKeptTitle]);
});

test("a kept copy ends a session the server had given up without asking it", async () => {
  const end = mock(() => {});
  const left = await leaveUnwritten({ type: "kept", end });
  expect(left.left).toBe(true);
  expect(end).toHaveBeenCalledTimes(1);
  expect(left.finalize).not.toHaveBeenCalled();
});

test("text that only this window has keeps the document open and says so", async () => {
  const left = await leaveUnwritten({
    type: "onScreen",
    error: new Error("offline"),
  });
  expect(left.left).toBe(false);
  expect(left.finalize).not.toHaveBeenCalled();
  expect(left.setAutosaveStatus).toHaveBeenLastCalledWith("failed");
  expect(left.said).toEqual([englishMessages.folio.unsavedCopyNotKeptTitle]);
});

test.each([true, false])(
  "a copy the server refuses leaves only as the person decides (%s)",
  async (decided) => {
    const recover = mock(async () => decided);
    const left = await leaveUnwritten({ type: "recover", recover });
    expect(left.left).toBe(decided);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(left.finalize).not.toHaveBeenCalled();
  },
);
