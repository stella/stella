import { useLayoutEffect } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useShownDocument } = await import("./use-shown-document");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const PREVIEW = new ArrayBuffer(1);
const DRAFT = new ArrayBuffer(2);

test("the document given last is on screen once its own load ended", () => {
  assertProperty(
    "docx-shown-document-follows-loads",
    fc.property(
      fc.array(fc.constantFrom("preview", "draft", "loaded"), {
        minLength: 1,
        maxLength: 12,
      }),
      (steps) => {
        const { result, rerender, unmount } = renderHook(useShownDocument, {
          initialProps: PREVIEW,
        });
        let given = PREVIEW;
        let isLoaded = false;
        for (const step of steps) {
          if (step === "loaded") {
            // The editor reports only the load it started last.
            act(() => result.current.noteDocumentLoaded());
            isLoaded = true;
          } else {
            const next = step === "preview" ? PREVIEW : DRAFT;
            // Every document the editor is given anew loads, also one that
            // was on screen before.
            isLoaded &&= next === given;
            given = next;
            rerender(given);
          }
          expect(result.current.isDocumentShown).toBe(isLoaded);
        }
        unmount();
      },
    ),
  );
});

test("a load that ends as the next one starts does not stand for it", () => {
  const { result, rerender } = renderHook(
    (given: ArrayBuffer) => {
      const document = useShownDocument(given);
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
  expect(result.current.isDocumentShown).toBe(false);
  act(() => result.current.noteDocumentLoaded());
  expect(result.current.isDocumentShown).toBe(true);
});
