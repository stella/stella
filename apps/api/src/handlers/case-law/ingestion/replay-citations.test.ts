import { expect, test } from "bun:test";

import { citationComparisonKey } from "@/api/handlers/case-law/ingestion/replay-citations";

test("a reference keeps its key whether its year is printed in full or in two digits", () => {
  expect(citationComparisonKey("C-283/1981", null)).toBe(
    citationComparisonKey("C-283/81", null),
  );
});

test("the normalized identifier is the key, and the citation key stands in when it is missing", () => {
  expect(citationComparisonKey("ECLI:EU:C:1982:335", "C-283/81")).toBe(
    "ECLI:EU:C:1982:335",
  );
  expect(citationComparisonKey(null, "C-283/81")).toBe("C-283/81");
  // An empty identifier is none: the reference still meets a stored row
  // that has the citation key alone.
  expect(citationComparisonKey("", "C-283/81")).toBe(
    citationComparisonKey(null, "C-283/81"),
  );
});

test("a reference with neither has no stable key", () => {
  expect(citationComparisonKey(null, null)).toBeNull();
  expect(citationComparisonKey("", "")).toBeNull();
});
