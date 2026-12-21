import { expect, test } from "bun:test";

import { documentMaskMatches } from "./document-mask-matches";

const terms = [
  {
    canonical: "Example Holdings",
    variants: ["Example Ltd", "Example Group"],
    label: "organization",
  },
  { canonical: "Other Company", variants: [], label: "organization" },
];

test("alias matches return only the spellings present in the document", () => {
  expect(
    documentMaskMatches(
      "😀 EXAMPLE\nLtd and Example Ltd and Example Ltd",
      terms,
    ),
  ).toEqual([
    { surface: "EXAMPLE\nLtd", label: "organization" },
    { surface: "Example Ltd", label: "organization" },
  ]);
  expect(documentMaskMatches("Unrelated text", terms)).toEqual([]);
});
