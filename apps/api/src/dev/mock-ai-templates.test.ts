import { expect, test } from "bun:test";

import {
  mockFieldSuggestions,
  mockVersionSummary,
} from "@/api/dev/mock-ai-templates";
import { buildLineDiffSegments, diffSegmentsToText } from "@/api/lib/text-diff";

test("the selected words become one field and other requests get none", () => {
  expect(
    mockFieldSuggestions(
      'The user selected this exact text: "Monday". Propose exactly ONE field.',
    ).map(({ literalText, label }) => ({ literalText, label })),
  ).toEqual([{ literalText: "Monday", label: "Instead of Monday" }]);
  expect(mockFieldSuggestions("Document:\nMonday")).toEqual([]);
});

test("a version summary names the lines that left the text", () => {
  const diff = diffSegmentsToText(
    buildLineDiffSegments("Payment day\nMonday", "Payment day\n{{ day }}"),
  );

  expect(
    mockVersionSummary(
      `Diff between the previous and the new version ("+ " added):\n\n${diff}`,
    ),
  ).toEqual({ summary: "No longer there: Monday" });
  expect(mockVersionSummary("Summarise this contract.")).toBeNull();
});
