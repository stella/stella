import { expect, test } from "bun:test";
import { ok } from "node:assert";

import {
  anchorCitations,
  citationRows,
  publishCitationReview,
  publishedCitations,
  recheckCitations,
  stageCitationReview,
} from "./citation-review";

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
      { ...check, citation: "clause 9", state: "checked" },
    ],
    [{ path, content: `${sentence} ${sentence}` }],
    "basis",
    "author",
  );
  expect(review).toMatchObject({ unresolved: 2, stella: 1, anchors: [] });
});

test("one complete citation has one stable audit identity and a changing confirmation key", () => {
  for (const extra of ["0", ".1", "(a)", "a"]) {
    const review = anchorCitations(
      [check],
      [{ path, content: sentence.replace(citation, () => citation + extra) }],
      "basis",
      "author",
    );
    expect(review.anchors).toHaveLength(0);
  }
  const review = anchorCitations(
    [{ ...check, state: "checked" }, check, check],
    files,
    "basis",
    "author",
  );
  expect(review.stella).toBe(0);
  expect(review.anchors).toHaveLength(1);
  const row = citationRows(review, files).at(0);
  const anchor = review.anchors.at(0);
  ok(row && anchor);
  anchor.revision++;
  anchor.checkedAt = "2026-12-27T09:00:00Z";
  const updated = citationRows(review, files).at(0);
  expect(updated?.auditKey).toBe(row.auditKey);
  expect(updated?.key).not.toBe(row.key);
});

test("a suffix or prefix of a longer reference stays open", () => {
  for (const number of ["7.8.2", "7/8.2", "8.2.7", "8.2/7"]) {
    expect(
      anchorCitations(
        [{ ...check, citation: "8.2" }],
        [{ path, content: `See clause ${number} for details.` }],
        "basis",
        "author",
      ),
    ).toMatchObject({ unresolved: 1, anchors: [] });
  }
});

test("a removed citation returns open with a fresh decision key", () => {
  const initial = anchorCitations([check], files, "basis", "author");
  const original = citationRows(initial, files).at(0);
  ok(original);
  const mark = initial.anchors.at(0);
  ok(mark);
  mark.revision = 2;
  const removed = recheckCitations(initial, [], "basis");
  const restored = recheckCitations(removed, [check], "basis");
  const published = publishedCitations(
    restored,
    anchorCitations([check], files, "basis", "author"),
  );
  const row = citationRows(published, files).at(0);
  ok(row);
  expect(row.key).not.toBe(original.key);
  expect(row.checkedAt).toBeNull();
});

test("rechecking a draft makes its new citations available on publication", () => {
  const initial = anchorCitations([check], files, "before", "author");
  const mark = initial.anchors.at(0);
  ok(mark);
  mark.checkedAt = "2026-12-27T09:00:00Z";
  const checks = [check, { ...check, citation: "clause 9" }];
  const pending = recheckCitations(initial, checks, "after");
  expect(pending.unresolved).toBe(1);
  const text = [{ path, content: `${sentence} See clause 9 for rent.` }];
  const published = publishedCitations(
    pending,
    anchorCitations(checks, text, "after", "author"),
  );
  expect(citationRows(published, text)).toMatchObject([
    { citation, checkedAt: mark.checkedAt },
    { citation: "clause 9", checkedAt: null },
  ]);
  expect(published.unresolved).toBe(0);
});

test("a draft recheck changes the visible decisions only on matching publication", () => {
  const prior = anchorCitations([check], files, "before", "author");
  const mark = prior.anchors.at(0);
  ok(mark);
  mark.checkedAt = "2026-12-27T09:00:00Z";
  const change = sentence.replace("six", "nine");
  const changed = [{ path, content: change }];
  const draft = anchorCitations([check], changed, "new", "author");
  const staged = stageCitationReview(prior, draft, "draft");
  expect(citationRows(staged, files).at(0)?.checkedAt).toBe(mark.checkedAt);
  expect(publishCitationReview(staged, "other")).toBe(staged);
  const applied = publishCitationReview(staged, "draft");
  expect(applied.pending).toBeUndefined();
  expect(citationRows(applied, changed).at(0)?.checkedAt).toBeNull();
  expect(
    citationRows(applied, [{ path, content: `Other text. ${change}` }]),
  ).toHaveLength(1);
});
