import { useLayoutEffect, useState } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { DocxDocumentLoad } from "./docx-browser-editor.logic";

registerDomEnvironment({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useOpeningScrollTop, useShownDocument } =
  await import("./use-shown-document");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const PREVIEW = new ArrayBuffer(1);
const DRAFT = new ArrayBuffer(2);

const shownIn = (editorBuffer: ArrayBuffer, roomId?: string) => ({
  collaborationSession: roomId === undefined ? null : { roomId },
  editorBuffer,
  previewFile: { fileId: "preview" },
});

test("the document given last is on screen once its own load ended", async () => {
  await assertProperty(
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
        const error = new Error("Cannot read document");
        let rooms = 0;
        let load: DocxDocumentLoad = "loading";
        for (const step of steps) {
          switch (step) {
            case "loaded":
              // The editor reports only the load it started last.
              act(() => {
                result.current.noteDocumentLoaded();
              });
              load = "shown";
              break;
            case "error":
              act(() => result.current.noteEditorError(error));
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
          expect(result.current.loadError).toBe(
            load === "unreadable" ? error : undefined,
          );
        }
        unmount();
      },
    ),
  );
});

test("the old editor cannot fail or finish a later load of the same file", () => {
  const { result, rerender } = renderHook(useShownDocument, {
    initialProps: shownIn(PREVIEW),
  });
  const old = result.current;
  rerender(shownIn(DRAFT));
  rerender(shownIn(PREVIEW));
  act(() => old.noteEditorError(new Error("Earlier editor")));
  expect(result.current.loadError).toBeUndefined();
  expect(result.current.documentLoad).toBe("loading");
  act(() => {
    old.noteDocumentLoaded();
  });
  expect(result.current.documentLoad).toBe("loading");
});

test("retry starts a fresh load and only that editor may report compatibility", () => {
  const { result, rerender } = renderHook(useShownDocument, {
    initialProps: shownIn(PREVIEW),
  });
  const old = result.current;
  act(() => old.noteEditorError(new Error("Cannot read document")));
  expect(result.current.documentLoad).toBe("unreadable");
  act(() => result.current.retryDocument());
  expect(result.current.editorKey).not.toBe(old.editorKey);
  expect(result.current.reviewUnavailable).toBeTrue();
  expect(result.current.loadError).toBeUndefined();
  act(() => {
    expect(old.noteDocumentLoaded()).toBeFalse();
  });
  const firstAttempt = result.current;
  rerender(shownIn(PREVIEW.slice(0)));
  expect(result.current.reviewUnavailable).toBeTrue();
  act(() => {
    expect(firstAttempt.noteDocumentLoaded()).toBeFalse();
  });
  expect(result.current.documentLoad).toBe("loading");
  act(() => {
    expect(result.current.noteDocumentLoaded()).toBeTrue();
  });
  expect(result.current.documentLoad).toBe("shown");
  expect(result.current.reviewUnavailable).toBeFalse();
});

test("a retry after a failed read holds review and approvals through fetch and parsing", () => {
  const { result, rerender } = renderHook(
    (available: boolean) =>
      useShownDocument({
        ...shownIn(PREVIEW),
        editorBuffer: available ? PREVIEW : undefined,
        retryingRead: true,
      }),
    { initialProps: false },
  );
  const before = result.current;
  expect(before.reviewUnavailable).toBeTrue();
  rerender(true);
  act(() => {
    expect(before.noteDocumentLoaded()).toBeFalse();
  });
  expect(result.current.reviewUnavailable).toBeTrue();
  act(() => {
    expect(result.current.noteDocumentLoaded()).toBeTrue();
  });
  expect(result.current.reviewUnavailable).toBeFalse();
});

test.each([true, false])(
  "a successful retry releases Review for the next document buffer (read retry: %s)",
  (retryRead) => {
    const { result, rerender } = renderHook(
      (bytes: ArrayBuffer) => {
        const [retryingRead, setRetryingRead] = useState(false);
        const viewer = useShownDocument({
          ...shownIn(bytes),
          retryingRead,
          onReadSuccess: () => setRetryingRead(false),
        });
        return {
          ...viewer,
          retry: () =>
            retryRead ? setRetryingRead(true) : viewer.retryDocument(),
        };
      },
      { initialProps: PREVIEW },
    );
    const failed = result.current;
    act(() => failed.noteEditorError(new Error("Cannot read document")));
    act(() => result.current.retry());
    const second = PREVIEW.slice(0);
    rerender(second);
    expect(result.current.reviewUnavailable).toBeTrue();
    act(() => result.current.noteEditorError(new Error("Still unreadable")));
    expect(result.current.reviewUnavailable).toBeTrue();
    act(() => result.current.retry());
    rerender(PREVIEW);
    act(() => {
      failed.noteDocumentLoaded();
    });
    expect(result.current.reviewUnavailable).toBeTrue();
    const key = result.current.editorKey;
    act(() => {
      result.current.noteDocumentLoaded();
    });
    expect(result.current.editorKey).toBe(key);
    expect(result.current.documentLoad).toBe("shown");
    rerender(DRAFT);
    expect(result.current.documentLoad).toBe("loading");
    expect(result.current.reviewUnavailable).toBeFalse();
  },
);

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
  act(() => {
    result.current.noteDocumentLoaded();
  });
  expect(result.current.documentLoad).toBe("shown");
});

test("a citation scroll only supplies a starting position for a later load", () => {
  const { result, rerender, unmount } = renderHook(
    (saved: number | undefined) => useOpeningScrollTop(saved),
  );
  act(() => result.current.noteDocumentLoaded());
  rerender(633);
  expect(result.current.initialScrollTop).toBeUndefined();
  rerender(1083);
  expect(result.current.initialScrollTop).toBeUndefined();

  act(() => result.current.noteDocumentLoaded());
  expect(result.current.initialScrollTop).toBe(1083);
  rerender(0);
  expect(result.current.initialScrollTop).toBe(1083);
  unmount();

  const reopened = renderHook(() => useOpeningScrollTop(0));
  expect(reopened.result.current.initialScrollTop).toBe(0);
});

test("the outgoing document can still scroll while its replacement loads", () => {
  const { result } = renderHook(() => {
    const [saved, setSaved] = useState(420);
    return useOpeningScrollTop(saved, setSaved);
  });
  act(() => result.current.noteDocumentLoaded());
  act(() => {
    result.current.onScrollTopChange?.(815);
    // Parsing can finish before the inspector has relayed the new position.
    result.current.noteDocumentLoaded();
  });
  expect(result.current.initialScrollTop).toBe(815);
});

test("a full-view load does not restore a position from the inspector", () => {
  const { result, rerender } = renderHook(
    (docked: boolean) =>
      useOpeningScrollTop(
        docked ? 420 : undefined,
        docked ? () => undefined : undefined,
      ),
    { initialProps: true },
  );
  act(() => result.current.noteDocumentLoaded());
  act(() => result.current.onScrollTopChange?.(815));
  rerender(false);
  expect(result.current.initialScrollTop).toBe(420);
  act(() => result.current.noteDocumentLoaded());
  expect(result.current.initialScrollTop).toBeUndefined();
});
