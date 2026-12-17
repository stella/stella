import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { UseDocxSessionFinishOptions } from "./use-docx-session-finish";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { APIError } = await import("@/lib/errors/api");
const { resetSessionExpiredNoticeForTests, setSessionMemberSeen } =
  await import("@/lib/errors/session-expired");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { useDocxCheckpointAutosave } =
  await import("./use-docx-checkpoint-autosave");
const { useDocxSessionFinish } = await import("./use-docx-session-finish");
const englishMessages = await loadLocaleMessages("en");

// Nothing in this test loads the SDK, so every report goes to the default.
const captureError = jest.spyOn(noopAnalytics, "captureError");

afterEach(() => {
  cleanup();
  captureError.mockClear();
  resetSessionExpiredNoticeForTests();
  resetUserErrorReportDedupeForTests();
});
afterAll(unregisterDomEnvironment);

const wrapper = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={englishMessages}>
    {children}
  </IntlProvider>
);

const renderDesktopSession = (
  editSession: UseDocxSessionFinishOptions["editSession"],
  editorRef: UseDocxSessionFinishOptions["editorRef"],
) => {
  const onClose = mock(() => {});
  const hasSessionChangesRef = { current: editSession.isDirty };
  const collaboration: UseDocxSessionFinishOptions["collaboration"] = {
    cancelCollaboration: () => {},
    collaborationSession: null,
    collaborationState: { status: "unavailable", room: null, message: null },
    isCollaborativeEditing: false,
    publishCollaborationVersion: async () => true,
  };
  const { result } = renderHook(
    () => {
      const { finishAfterCheckpoints, flushPendingChanges, isClosing } =
        useDocxCheckpointAutosave({
          editorRef,
          hasSessionChangesRef,
          isCollaborativeEditing: false,
          isUnlocked: true,
          markDirty: () => {},
          saveCheckpoint: editSession.saveCheckpoint,
          setAutosaveStatus: () => {},
          timingSurface: "full-view",
        });
      const finish = useDocxSessionFinish({
        finishAfterCheckpoints,
        collaboration,
        editSession,
        editorRef,
        entityId: "entity-1",
        fieldId: "field-1",
        finalizedBufferRef: { current: null },
        hasSessionChangesRef,
        lastEditingBufferRef: { current: null },
        onClose,
        optimisticPreviewRef: { current: null },
        preservedLoadedBufferRef: { current: null },
        previewFile: null,
        setAutosaveStatus: () => {},
      });
      return { ...finish, flushPendingChanges, isClosing };
    },
    { wrapper },
  );
  return { onClose, result };
};

// Leaving an unchanged session releases the lock without saving a version.
const renderUnchangedDesktopSession = (
  releaseFailure: InstanceType<typeof APIError>,
) =>
  renderDesktopSession(
    {
      cancel: async () => Result.err(releaseFailure),
      finalize: async () => true,
      isDirty: false,
      saveCheckpoint: async () => ({ type: "saved" }),
    },
    { current: null },
  );

test("a release the expired session refused asks to sign in and reports nothing", async () => {
  setSessionMemberSeen(true);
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
  expect(addToast.mock.calls.map(([toast]) => toast.id)).toEqual([
    "session-expired",
  ]);
  expect(captureError).not.toHaveBeenCalled();
  addToast.mockRestore();
});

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

// A co-editing room publishes its version, and pushes it to SharePoint,
// itself; the edit session's finalize, which pushes the versions it saves,
// must not run beside it.
test("a co-editing publish saves through the room only, so its version is pushed once", async () => {
  const publishCollaborationVersion = mock(async () => true);
  const finalize = mock(async () => true);
  const saveCheckpoint = mock(async () => ({ type: "saved" }) as const);
  const { result } = renderHook(
    () =>
      useDocxSessionFinish({
        finishAfterCheckpoints: async (finish) => await finish(),
        collaboration: {
          cancelCollaboration: () => {},
          collaborationSession: null,
          collaborationState: {
            status: "unavailable",
            room: null,
            message: null,
          },
          isCollaborativeEditing: true,
          publishCollaborationVersion,
        },
        editSession: {
          cancel: async () => Result.ok(),
          finalize,
          isDirty: true,
          saveCheckpoint,
        },
        editorRef: { current: null },
        entityId: "entity-1",
        fieldId: "field-1",
        finalizedBufferRef: { current: null },
        hasSessionChangesRef: { current: true },
        lastEditingBufferRef: { current: null },
        onClose: () => {},
        optimisticPreviewRef: { current: null },
        preservedLoadedBufferRef: { current: null },
        previewFile: null,
        setAutosaveStatus: () => {},
      }),
    { wrapper },
  );

  await act(async () => {
    await result.current.handleFinalize();
  });

  expect(publishCollaborationVersion).toHaveBeenCalledTimes(1);
  expect(finalize).not.toHaveBeenCalled();
  expect(saveCheckpoint).not.toHaveBeenCalled();
});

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
      cancel: async () => Result.ok(),
      saveCheckpoint: async (buffer) => {
        writes.push(buffer);
        return { type: "saved" };
      },
      finalize: async () => {
        sent.resolve(undefined);
        return await finalizing.promise;
      },
    },
    { current: { save, hasPendingChanges: () => true } },
  );

  await act(async () => {
    const autosave = result.current.flushPendingChanges();
    expect(save).toHaveBeenCalledTimes(1);
    const leaving = result.current.handleFinalize();
    expect(await result.current.handleCancel()).toBe(false);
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
    await Promise.all([autosave, handoff]);
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([original, latest]);
});

test("cancel waits for the trailing checkpoint before releasing the session", async () => {
  const serializing = Promise.withResolvers<ArrayBuffer>();
  const events: string[] = [];
  const save = mock(async () => new ArrayBuffer(2)).mockImplementationOnce(
    async () => await serializing.promise,
  );
  const { result } = renderDesktopSession(
    {
      isDirty: true,
      cancel: async () => {
        events.push("release");
        return Result.ok();
      },
      saveCheckpoint: async (buffer) => {
        events.push(`checkpoint-${buffer.byteLength}`);
        return { type: "saved" };
      },
      finalize: async () => true,
    },
    { current: { save, hasPendingChanges: () => true } },
  );

  await act(async () => {
    const first = result.current.flushPendingChanges();
    const trailing = result.current.flushPendingChanges();
    expect(save).toHaveBeenCalledTimes(1);
    const cancel = result.current.handleCancel();
    serializing.resolve(new ArrayBuffer(1));
    expect(await cancel).toBe(true);
    await Promise.all([first, trailing]);
  });
  expect(events).toEqual(["checkpoint-1", "checkpoint-2", "release"]);
});

test("a handoff waiting on an unsuccessful close still saves its checkpoint", async () => {
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<boolean>();
  const save = mock(async () => new ArrayBuffer(1));
  const { result } = renderDesktopSession(
    {
      isDirty: true,
      cancel: async () => Result.ok(),
      saveCheckpoint: async () => ({ type: "saved" }),
      finalize: async () => {
        started.resolve(undefined);
        return await release.promise;
      },
    },
    { current: { save, hasPendingChanges: () => true } },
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
