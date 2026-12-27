import { useLayoutEffect } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { DocxDocumentLoad } from "./docx-browser-editor.logic";

registerDomEnvironment({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useShownDocument } = await import("./use-shown-document");

const { useInspectorCommandStore } =
  await import("../inspector/inspector-command-store");

afterEach(() => {
  cleanup();
  useInspectorCommandStore.setState(useInspectorCommandStore.getInitialState());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const PREVIEW = new ArrayBuffer(1);
const DRAFT = new ArrayBuffer(2);

const shownIn = (editorBuffer: ArrayBuffer, roomId?: string) => ({
  collaborationSession: roomId === undefined ? null : { roomId },
  fieldId: "field",
  editorBuffer,
  previewFile: { fileId: "preview" },
});

test("the document given last is on screen once its own load ended", () => {
  assertProperty(
    "the document given last is on screen once its own load ended",
    fc.property(
      fc.array(
        fc.constantFrom("preview", "draft", "other room", "loaded", "error"),
        { minLength: 1, maxLength: 12 },
      ),
      (steps) => {
        const { result, rerender, unmount } = renderHook(useShownDocument, {
          initialProps: shownIn(PREVIEW),
        });
        let given = PREVIEW;
        let rooms = 0;
        let load: DocxDocumentLoad = "loading";
        for (const step of steps) {
          switch (step) {
            case "loaded":
              // The editor reports only the load it started last.
              act(() => result.current.noteDocumentLoaded());
              load = "shown";
              break;
            case "error":
              act(() => result.current.noteEditorError());
              load = load === "loading" ? "unreadable" : load;
              break;
            case "draft":
            case "other room":
            case "preview": {
              const next = { preview: PREVIEW, draft: DRAFT }[
                step === "other room" ? "preview" : step
              ];
              // Every document the editor is given anew loads, also one that
              // was on screen before, and a room has an editor of its own.
              if (step === "other room") {
                rooms += 1;
                load = "loading";
              } else if (next !== given) {
                load = "loading";
              }
              given = next;
              rerender(
                shownIn(given, rooms === 0 ? undefined : `room-${rooms}`),
              );
            }
          }
          expect(result.current.documentLoad).toBe(load);
        }
        unmount();
      },
    ),
  );
});

test("a load that ends as the next one starts does not stand for it", () => {
  const { result, rerender } = renderHook(
    (given: ArrayBuffer) => {
      const document = useShownDocument(shownIn(given));
      const { noteDocumentLoaded } = document;
      // Before the effect that starts the load of the draft.
      useLayoutEffect(() => {
        if (given === DRAFT) {
          noteDocumentLoaded();
        }
      }, [given, noteDocumentLoaded]);
      return document;
    },
    { initialProps: PREVIEW },
  );
  rerender(DRAFT);
  expect(result.current.documentLoad).toBe("loading");
  act(() => result.current.noteDocumentLoaded());
  expect(result.current.documentLoad).toBe("shown");
});

test("a citation scroll only supplies a starting position for a later load", () => {
  const given = (buffer: ArrayBuffer, savedScrollTop?: number) => ({
    ...shownIn(buffer),
    savedScrollTop,
  });
  const { result, rerender } = renderHook(useShownDocument, {
    initialProps: given(PREVIEW),
  });
  act(() => result.current.noteDocumentLoaded());
  rerender(given(PREVIEW, 633));
  expect(result.current.initialScrollTop).toBeUndefined();
  rerender(given(PREVIEW, 1083));
  expect(result.current.initialScrollTop).toBeUndefined();

  rerender(given(DRAFT, 1083));
  expect(result.current.initialScrollTop).toBe(1083);
  rerender(given(DRAFT, 0));
  expect(result.current.initialScrollTop).toBe(1083);
  rerender(given(PREVIEW, 0));
  expect(result.current.initialScrollTop).toBe(0);
});

test("consuming a passage request cannot re-enable a saved position", () => {
  const { result } = renderHook(useShownDocument, {
    initialProps: { ...shownIn(PREVIEW), savedScrollTop: 420 },
  });
  const commands = useInspectorCommandStore.getState();
  act(() => commands.requestBlockScroll({ tabId: "other", blockId: "quote" }));
  expect(result.current.initialScrollTop).toBe(420);
  act(() => commands.requestBlockScroll({ tabId: "field", blockId: "quote" }));
  expect(result.current.initialScrollTop).toBeUndefined();
  const { blockScrollSeq } = useInspectorCommandStore.getState();
  act(() => commands.clearPendingBlockScroll(blockScrollSeq));
  expect(result.current.initialScrollTop).toBeUndefined();
});
