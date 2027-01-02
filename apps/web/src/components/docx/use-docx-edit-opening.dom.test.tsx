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
const { useLockedEditAttemptStore } =
  await import("@/components/inspector/locked-edit-attempt");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

type OpeningOptions = Parameters<typeof useDocxEditOpening>[0];

type Shown = Pick<OpeningOptions, "documentLoad"> & {
  room: "none" | "readOnly" | "writable";
  state: OpeningOptions["editSession"]["state"];
  version?: "current" | "older";
  /** The page opened with its edit asked for, outside a room. */
  isAskedFor?: boolean;
  /** A navigation that takes the editor down is under way. */
  isBeingLeft?: boolean;
  /** The document is shared, and a click asks for its room. */
  isShared?: boolean;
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
  const sessions: string[] = [];
  const { result, rerender } = renderHook(
    ({
      documentLoad,
      room,
      state,
      version = "current",
      isAskedFor = false,
      isBeingLeft = false,
      isShared = !isAskedFor,
    }: Shown) =>
      useDocxEditOpening({
        canUnlock: version === "current",
        collaboration: {
          canEditCollaboratively: room === "writable",
          collaborationEnabled: isShared,
          isCollaborativeEditing: room !== "none",
          requestCollaboration: () => panic("Unexpected request for a room"),
        },
        compatibility: { canSafelyEdit: true },
        documentLoad,
        editorRef,
        editSession: {
          open: async () => {
            sessions.push("open");
            return await Promise.resolve(false);
          },
          resetError: () => undefined,
          state,
        },
        fieldId: "field-1",
        isBeingLeft,
        isEditing: isAskedFor,
        isOlderVersion: version === "older",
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
    sessions,
    isUnlocked: () => result.current.isUnlocked,
    /** A click into the text, a key or a paste while it is locked. */
    attempt: () => act(() => result.current.handleLockedEditAttempt()),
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

test("an older version opens no edit, whoever asks", async () => {
  // The bench panics when a room is asked for.
  const opened = openDocument({
    documentLoad: "shown",
    room: "none",
    state: { status: "idle" },
    version: "older",
  });
  opened.attempt();
  // The line above the document answers it.
  expect(useLockedEditAttemptStore.getState().attempts).toEqual({
    "field-1": 1,
  });
  expect(opened.isUnlocked()).toBe(false);
  expect(await opened.request()).toEqual({
    type: "blocked",
    reason: "olderVersion",
  });
  expect(opened.sessions).toEqual([]);
});

const LOCKED = {
  documentLoad: "shown",
  room: "none",
  state: { status: "idle" },
  isShared: false,
} as const satisfies Shown;

test("a document being left opens no edit, and opens again once it stays", async () => {
  const opened = openDocument({ ...LOCKED, isBeingLeft: true });
  opened.attempt();
  expect(await opened.request()).toEqual({
    type: "blocked",
    reason: "opening",
  });
  expect(opened.sessions).toEqual([]);

  opened.show(LOCKED);
  // The refused click is not carried out afterwards; the next one is.
  expect(opened.sessions).toEqual([]);
  opened.attempt();
  expect(opened.sessions).toEqual(["open"]);
});

test("a shared document being left asks for no room", async () => {
  // The bench panics when a room is asked for.
  const opened = openDocument({
    ...LOCKED,
    isShared: true,
    isBeingLeft: true,
  });
  opened.attempt();
  expect(await opened.request()).toEqual({
    type: "blocked",
    reason: "opening",
  });
});

test("an edit asked for by the address waits until the document stays", () => {
  const asked = { ...LOCKED, isAskedFor: true };
  const opened = openDocument({ ...asked, isBeingLeft: true });
  expect(opened.sessions).toEqual([]);
  opened.show(asked);
  expect(opened.sessions).toEqual(["open"]);
});

test("a link that asks for an edit of an older version starts none", () => {
  const { sessions } = openDocument({
    documentLoad: "shown",
    room: "none",
    state: { status: "idle" },
    version: "older",
    isAskedFor: true,
  });
  expect(sessions).toEqual([]);
});
