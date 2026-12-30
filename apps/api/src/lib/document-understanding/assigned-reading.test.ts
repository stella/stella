import { expect, test } from "bun:test";

import { parseAssignedReading } from "@/api/lib/document-understanding/assigned-reading";

const context = { claim: "claim", generation: "generation", runId: "run" };
const native = { ...context, kind: "native-extraction" } as const;
const reading = { kind: native.kind, text: "A lease for the office" };

test("a native reading retains the difference between empty and absent text", () => {
  for (const text of [null, "", reading.text]) {
    expect(
      parseAssignedReading(
        { ...context, reading: { ...reading, text } },
        native,
      ),
    ).toEqual({ ...reading, text, unreadPages: null });
  }
});

test.each(["runId", "generation", "claim"] as const)(
  "a reading belongs to the original %s",
  (field) => {
    expect(() =>
      parseAssignedReading({ ...context, [field]: "changed", reading }, native),
    ).toThrow("Document reading does not match the assignment");
  },
);

test("OCR text comes from validated lines of the expected run kind", () => {
  const line = {
    box: [10, 10, 90, 30],
    confidence: 0.98,
    text: "Rent for April",
  };
  const page = { width: 100, height: 100, lines: [line] };
  const ocr = { ...context, kind: "ocr" } as const;
  const value = { ...context, reading: { kind: "ocr", pages: [page] } };
  expect(parseAssignedReading(value, ocr)).toMatchObject({
    kind: "ocr",
    result: { text: line.text, pageCount: 1 },
  });
  expect(() => parseAssignedReading(value, native)).toThrow(
    "Document reading does not match the assignment",
  );
  expect(() => parseAssignedReading({ ...context, reading }, ocr)).toThrow(
    "Document reading does not match the assignment",
  );
  expect(() =>
    parseAssignedReading(
      { ...context, reading: { kind: "ocr", pages: [{ ...page, width: -1 }] } },
      ocr,
    ),
  ).toThrow("Invalid assigned page");
});

test("a malformed reading reports only a fixed diagnostic", () => {
  expect(() =>
    parseAssignedReading(
      { ...context, reading: { kind: "unexpected" } },
      native,
    ),
  ).toThrow("Invalid assigned reading");
});
