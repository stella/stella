import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  shouldRouteDocumentFilePaste,
  shouldStopTurnOnComposerEscape,
} from "@/components/chat-input-surface.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("shouldStopTurnOnComposerEscape", () => {
  const base = {
    key: "Escape",
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
    editorComposing: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    isGenerating: true,
    stopping: false,
    hasOnStop: true,
  } as const;

  test("returns true for an unhandled Escape while a turn is generating", () => {
    expect(shouldStopTurnOnComposerEscape(base)).toBe(true);
  });

  test.each([
    { isComposing: false, editorComposing: true },
    { isComposing: true, editorComposing: false },
    { isComposing: true, editorComposing: true },
  ])(
    "Escape stays with the input method (browser $isComposing, editor $editorComposing)",
    (composition) => {
      expect(shouldStopTurnOnComposerEscape({ ...base, ...composition })).toBe(
        false,
      );
    },
  );

  test("returns false when repeated, already handled, modified, idle, or stopping", () => {
    expect(shouldStopTurnOnComposerEscape({ ...base, repeat: true })).toBe(
      false,
    );
    expect(
      shouldStopTurnOnComposerEscape({ ...base, defaultPrevented: true }),
    ).toBe(false);
    expect(shouldStopTurnOnComposerEscape({ ...base, metaKey: true })).toBe(
      false,
    );
    expect(
      shouldStopTurnOnComposerEscape({ ...base, isGenerating: false }),
    ).toBe(false);
    expect(shouldStopTurnOnComposerEscape({ ...base, stopping: true })).toBe(
      false,
    );
    expect(shouldStopTurnOnComposerEscape({ ...base, hasOnStop: false })).toBe(
      false,
    );
    expect(shouldStopTurnOnComposerEscape({ ...base, key: "Enter" })).toBe(
      false,
    );
  });
});

describe("shouldRouteDocumentFilePaste", () => {
  const makeVisibleRoot = () => {
    const root = document.createElement("div");
    Object.defineProperty(root, "offsetParent", {
      value: document.body,
      configurable: true,
    });
    document.body.append(root);
    return root;
  };

  const fileItems = [{ kind: "file" }];
  const textItems = [{ kind: "string" }];

  test("routes file pastes when target is non-editable outside the composer", () => {
    const root = makeVisibleRoot();
    const messageArea = document.createElement("div");
    document.body.append(messageArea);
    try {
      expect(
        shouldRouteDocumentFilePaste(
          {
            defaultPrevented: false,
            target: messageArea,
            clipboardData: { items: fileItems },
          },
          root,
        ),
      ).toBe(true);
      expect(
        shouldRouteDocumentFilePaste(
          {
            defaultPrevented: false,
            target: messageArea,
            clipboardData: { items: textItems },
          },
          root,
        ),
      ).toBe(false);
    } finally {
      root.remove();
      messageArea.remove();
    }
  });

  test("ignores pastes inside the composer, other inputs, contenteditable, or dialogs", () => {
    const root = makeVisibleRoot();
    const inside = document.createElement("span");
    root.append(inside);
    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const dialogChild = document.createElement("p");
    dialog.append(dialogChild);
    document.body.append(input, editable, dialog);

    try {
      for (const target of [inside, input, editable, dialogChild]) {
        expect(
          shouldRouteDocumentFilePaste(
            {
              defaultPrevented: false,
              target,
              clipboardData: { items: fileItems },
            },
            root,
          ),
        ).toBe(false);
      }
    } finally {
      root.remove();
      input.remove();
      editable.remove();
      dialog.remove();
    }
  });
});
