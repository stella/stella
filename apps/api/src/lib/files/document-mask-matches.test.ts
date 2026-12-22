import { expect, test } from "bun:test";

import { documentMaskMatches } from "./document-mask-matches";

const terms = [
  {
    canonical: "North Pier Holdings",
    variants: ["North Pier Ltd", "North Pier Group"],
    label: "organization",
  },
  { canonical: "South Quay", variants: [], label: "organization" },
];

test("alias matches return only the spellings present in the document", () => {
  expect(
    documentMaskMatches(
      "😀 NORTH PIER\nLtd and North Pier Ltd and North Pier Ltd",
      terms,
    ),
  ).toEqual([
    { surface: "NORTH PIER\nLtd", label: "organization" },
    { surface: "North Pier Ltd", label: "organization" },
  ]);
  expect(documentMaskMatches("Unrelated text", terms)).toEqual([]);
});
