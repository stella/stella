import { expect, test } from "bun:test";

import {
  documentFailureKey,
  readableTextState,
} from "./document-unavailable.logic";

test("only readable text of the exact open version enables a question", () => {
  const ready = { fieldId: "current", status: "ready" };
  const pending = { fieldId: "current", status: "pending" };
  expect(readableTextState(ready, "current")).toBe("ready");
  expect(readableTextState(ready, "old")).toBeNull();
  expect(readableTextState(pending, "current")).toBe("pending");
  expect(readableTextState(pending, "old")).toBeNull();
  const partial = {
    fieldId: "current",
    status: "partial",
    unreadPages: [2, 4],
  };
  expect(readableTextState(partial, "current")).toBe("partial");
  expect(readableTextState(partial, "old")).toBeNull();
  for (const signal of [
    { ...partial, unreadPages: [] },
    { ...partial, unreadPages: [1, 0] },
    { ...partial, unreadPages: [1.5] },
    null,
    undefined,
    { fieldId: "current", status: "future" },
    { fieldId: "current", status: "partial" },
  ]) {
    expect(readableTextState(signal, "current")).toBeNull();
  }
});
test("distinguishes confirmed Word cases without inferring protection from an ambiguous parser error", () => {
  const ambiguous =
    "Password-protected documents are unavailable in the experimental canonical session.";
  expect(documentFailureKey(ambiguous, false)).toBe(
    "fileDetail.displayUnavailable",
  );
  expect(documentFailureKey(ambiguous, true)).toBe(
    "fileDetail.displayProtected",
  );
  expect(
    documentFailureKey("DOCX file exceeds the maximum allowed size", false),
  ).toBe("fileDetail.displayTooLarge");
  expect(documentFailureKey("resource-limit", false)).toBe(
    "fileDetail.displayUnavailable",
  );
});

test("opening a Word file keeps specific guidance ahead of the general notice", () => {
  expect(documentFailureKey("Invalid ZIP header", false, true)).toBe(
    "fileDetail.wordOpenFailed",
  );
  expect(documentFailureKey("Invalid ZIP header", true, true)).toBe(
    "fileDetail.displayProtected",
  );
  expect(
    documentFailureKey(
      "DOCX file expands beyond the maximum allowed size",
      false,
      true,
    ),
  ).toBe("fileDetail.displayTooLarge");
});
