import type { ReactNode } from "react";

import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { EditorReadOnlyReason } from "@stll/folio-core/managers/EditorModeManager";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

registerDomEnvironment({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { useDocxEditOpening } = await import("./use-docx-edit-opening");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

type OpeningOptions = Parameters<typeof useDocxEditOpening>[0];

type Shown = Pick<OpeningOptions, "documentLoad"> & {
  room: "none" | "readOnly" | "writable";
  state: OpeningOptions["editSession"]["state"];
};

/** A document shared in a room, whose own document is on screen. */
const SHARED: Shown = {
  documentLoad: "shown",
  room: "writable",
  state: { status: "idle" },
};

type EditorView = {
  isJoined: boolean;
  readOnlyReason: EditorReadOnlyReason | null;
};

const openDocument = (
  initial: Shown,
  initialView: Partial<EditorView> = {},
) => {
  const view: EditorView = {
    isJoined: true,
    readOnlyReason: null,
    ...initialView,
  };
  const editor: OpeningOptions["editorRef"]["current"] = {
    ensureEditorView: () => undefined,
    getEditor: () => ({
      getCanonicalCommittedVersion: () => "1:0",
      getView: () => ({ editable: view.isJoined }),
    }),
    getReadOnlyReason: () => view.readOnlyReason,
  };
  let looks = 0;
  const editorRef: OpeningOptions["editorRef"] = {
    get current() {
      looks += 1;
      return editor;
    },
  };
  const pendingEditRequestRef = { current: false };
  const { result, rerender } = renderHook(
    ({ documentLoad, room, state }: Shown) =>
      useDocxEditOpening({
        canUnlock: true,
        collaboration: {
          canEditCollaboratively: room === "writable",
          collaborationEnabled: true,
          isCollaborativeEditing: room !== "none",
          requestCollaboration: () => panic("Unexpected request for a room"),
        },
        compatibility: { canSafelyEdit: true },
        documentLoad,
        editorRef,
        editSession: {
          open: () => panic("Unexpected session of this tab"),
          resetError: () => undefined,
          state,
        },
        fieldId: "field-1",
        isEditing: false,
        onBlockedUnlock: undefined,
        onClose: () => undefined,
        pendingEditRequestRef,
        previewFile: {
          buffer: new ArrayBuffer(4),
          fileId: "preview",
          fileName: "Engagement letter.docx",
          mimeType: DOCX_MIME_TYPE,
          originalMimeType: DOCX_MIME_TYPE,
        },
      }),
    {
      initialProps: initial,
      wrapper: ({ children }: { children: ReactNode }) => (
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </IntlProvider>
      ),
    },
  );
  return {
    isUnlocked: () => result.current.isUnlocked,
    request: async () => await result.current.requestEditMode(),
    /** Asks, and lets the wait look at the editor more than once. */
    requestAndWait: async () => {
      let isAnswered = false;
      const request = async () => {
        const answer = await result.current.requestEditMode();
        isAnswered = true;
        return answer;
      };
      const before = looks;
      const answer = request();
      await waitFor(() => expect(looks).toBeGreaterThan(before + 2));
      expect(isAnswered).toBe(false);
      return { answer };
    },
    show: (next: Shown) => act(() => rerender(next)),
    view,
  };
};

describe("a request to edit a shared document", () => {
  test("waits for the room's document", async () => {
    const opened = openDocument({ ...SHARED, documentLoad: "loading" });
    expect(opened.isUnlocked()).toBe(false);
    const asked = await opened.requestAndWait();

    opened.show(SHARED);
    expect(await asked.answer).toEqual({ type: "editing" });
    expect(opened.isUnlocked()).toBe(true);
  });

  test("waits until the room takes this person's edits", async () => {
    const opened = openDocument(SHARED, { isJoined: false });
    const asked = await opened.requestAndWait();

    opened.view.isJoined = true;
    expect(await asked.answer).toEqual({ type: "editing" });
  });

  test("says when the view shown takes no edits", async () => {
    const opened = openDocument(SHARED, {
      readOnlyReason: "review-display-mode",
    });
    expect(await opened.request()).toEqual({
      type: "blocked",
      reason: "reviewView",
    });
  });

  test("says when the room's document cannot be read", async () => {
    const opened = openDocument({ ...SHARED, documentLoad: "loading" });
    const asked = opened.request();
    opened.show({ ...SHARED, documentLoad: "unreadable" });
    expect(await asked).toEqual({ type: "blocked", reason: "unreadable" });
  });

  test("ends when the person leaves the room", async () => {
    const opened = openDocument({ ...SHARED, documentLoad: "loading" });
    const asked = opened.request();
    opened.show({ ...SHARED, room: "none" });
    expect(await asked).toEqual({ type: "blocked", reason: "opening" });
  });

  test("says when the room takes no edits of this person", async () => {
    const opened = openDocument({ ...SHARED, room: "readOnly" });
    expect(await opened.request()).toEqual({
      type: "blocked",
      reason: "readOnly",
    });
  });
});

test("a request to edit says that another tab took the session", async () => {
  const opened = openDocument({
    documentLoad: "shown",
    room: "none",
    state: {
      status: "released",
      reason: "takenOver",
      hasUnsavedChanges: false,
    },
  });
  expect(await opened.request()).toEqual({
    type: "blocked",
    reason: "released",
  });
});
