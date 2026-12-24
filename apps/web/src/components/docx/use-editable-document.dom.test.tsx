import { afterAll, afterEach, expect, test } from "bun:test";

import type { EditorReadOnlyReason } from "@stll/folio-core/managers/EditorModeManager";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { keysOf } from "@/lib/arrays";

import type { DocxEditAccess } from "./docx-browser-editor.logic";

registerDomEnvironment({ url: "http://localhost:3000/workspaces" });

const { cleanup, renderHook } = await import("@testing-library/react");
const { useEditableDocument } = await import("./use-editable-document");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

type Shown = Omit<Parameters<typeof useEditableDocument>[0], "editorRef">;

const LOADING_DRAFT: Shown = {
  access: { type: "loading" },
  fieldId: "field-1",
};

const CLOSED: Shown = { ...LOADING_DRAFT, access: { type: "closed" } };

/**
 * An editor whose document never comes; the session goes on around it. With
 * `open` the session is asked for first.
 */
const waitForDocument = (
  readOnlyReason: EditorReadOnlyReason,
  open?: () => Promise<boolean>,
) => {
  const editorRef = {
    current: {
      ensureEditorView: () => undefined,
      getEditor: () => null,
      getReadOnlyReason: () => readOnlyReason,
    },
  };
  const { result, rerender } = renderHook(
    (shown: Shown) => useEditableDocument({ ...shown, editorRef }),
    { initialProps: open ? CLOSED : LOADING_DRAFT },
  );
  return { outcome: result.current(open), show: rerender };
};

const NEVER_TAKES_EDITS = {
  readOnly: "the shared session turns read-only",
  released: "another tab takes the session",
  unreadable: "the document cannot be read",
} as const satisfies Record<
  Extract<DocxEditAccess, { type: "blocked" }>["reason"],
  string
>;
for (const reason of keysOf(NEVER_TAKES_EDITS)) {
  test(`the wait ends with a reason of its own when ${NEVER_TAKES_EDITS[reason]}`, async () => {
    const { outcome, show } = waitForDocument("viewing-mode");
    show({ ...LOADING_DRAFT, access: { type: "blocked", reason } });
    expect(await outcome).toEqual({ type: "blocked", reason });
  });
}

test("the wait ends when the session ends", async () => {
  const { outcome, show } = waitForDocument("viewing-mode");
  show(CLOSED);
  expect(await outcome).toEqual({ type: "blocked", reason: "opening" });
});

test("the wait ends when the person moves to another document", async () => {
  const { outcome, show } = waitForDocument("viewing-mode");
  show({ ...LOADING_DRAFT, fieldId: "field-2" });
  expect(await outcome).toEqual({ type: "blocked", reason: "opening" });
});

test("a view that takes no edits is not told as editing", async () => {
  const { outcome, show } = waitForDocument("review-display-mode");
  show({ ...LOADING_DRAFT, access: { type: "editing" } });
  expect(await outcome).toEqual({ type: "blocked", reason: "reviewView" });
});

test("the wait ends when the session ended while it was opened", async () => {
  const opening = Promise.withResolvers<boolean>();
  const { outcome, show } = waitForDocument(
    "viewing-mode",
    async () => await opening.promise,
  );
  show(LOADING_DRAFT);
  show(CLOSED);
  opening.resolve(true);
  expect(await outcome).toEqual({ type: "blocked", reason: "opening" });
});

test("the wait ends when the person moved on while the session was opened", async () => {
  const opening = Promise.withResolvers<boolean>();
  const { outcome, show } = waitForDocument(
    "viewing-mode",
    async () => await opening.promise,
  );
  show({ ...LOADING_DRAFT, fieldId: "field-2" });
  opening.resolve(true);
  expect(await outcome).toEqual({ type: "blocked", reason: "opening" });
});

test("a session that does not open is not waited for", async () => {
  const { outcome } = waitForDocument("viewing-mode", async () => false);
  expect(await outcome).toEqual({ type: "blocked", reason: "opening" });
});
