import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import type { EditSession } from "./use-edit-session";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { APIError } = await import("@/lib/errors/api");
const { resetSessionExpiredNoticeForTests, setSessionMemberSeen } =
  await import("@/lib/errors/session-expired");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { noopAnalytics } = await import("@/lib/analytics/noop");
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

const wrapper = ({ children }: { children: ReactNode }) =>
  React.createElement(
    IntlProvider,
    { locale: "en", messages: englishMessages },
    children,
  );

// A desktop session the person unlocked and left unchanged: finishing it
// releases the lock instead of saving a version.
const renderUnchangedDesktopSession = (
  releaseFailure: InstanceType<typeof APIError>,
) => {
  const onClose = mock(() => {});
  const editSession = {
    cancel: async () => Result.err(releaseFailure),
    finalize: async () => true,
    isDirty: false,
    saveCheckpoint: async () => ({ type: "saved" }),
  } as unknown as EditSession;
  const collaboration = {
    cancelCollaboration: () => {},
    collaborationSession: null,
    collaborationState: { status: "idle" },
    isCollaborativeEditing: false,
    publishCollaborationVersion: async () => true,
  } as unknown as DocxBrowserCollaboration;
  const { result } = renderHook(
    () =>
      useDocxSessionFinish({
        clearQueuedChangeCheckpoint: () => {},
        collaboration,
        editSession,
        editorRef: { current: null },
        entityId: "entity-1",
        fieldId: "field-1",
        finalizedBufferRef: { current: null },
        hasSessionChangesRef: { current: false },
        lastEditingBufferRef: { current: null },
        onClose,
        optimisticPreviewRef: { current: null },
        preservedLoadedBufferRef: { current: null },
        previewFile: null,
        setAutosaveStatus: () => {},
      }),
    { wrapper },
  );
  return { onClose, result };
};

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
