import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { anchorCitations, citationRows } from "./citation-review";

const path = "SKILL.md";
const citation = "clause 8.2";
const sentence = "The notice period in clause 8.2 is six months.";
const files = [{ path, content: `Rent.\n${sentence}` }];
const check = { state: "unverified", path, citation } as const;
test("a check follows only this sentence and this citation", () => {
  const review = anchorCitations([check], files, "basis", "author");
  const row = citationRows(review, files).at(0);
  ok(row);
  expect(row).toMatchObject({
    citation,
    sentence,
    passage: "L2:22",
    checkedAt: null,
  });
  const mark = review.anchors.at(0);
  ok(mark);
  mark.checkedAt = "2026-12-27T09:30:00Z";
  const moved = citationRows(review, [
    { path, content: `Other terms.\n${sentence}` },
  ]);
  expect(moved).toMatchObject([
    { checkedAt: mark.checkedAt, sentence, citation },
  ]);
  expect(moved.at(0)?.key).not.toBe(row.key);
  for (const content of [
    sentence.replace("six", "nine"),
    sentence.replace("8.2", "8.3"),
    `${sentence} ${sentence}`,
  ]) {
    expect(citationRows(review, [{ path, content }])).toEqual([]);
  }
  expect(
    citationRows(review, [{ path: "another.md", content: sentence }]),
  ).toEqual([]);
  expect(JSON.stringify(review)).not.toContain(citation);
});
test("no choice is inferred for an ambiguous or missing citation", () => {
  const review = anchorCitations(
    [
      check,
      { ...check, path: "references/other.md" },
      { ...check, state: "checked" },
    ],
    [{ path, content: `${sentence} ${sentence}` }],
    "basis",
    "author",
  );
  expect(review).toMatchObject({ unresolved: 2, stella: 1, anchors: [] });
});
