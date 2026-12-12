import type { ReactNode } from "react";

import { describe, expect, test } from "bun:test";

import type { TextAnchor } from "@stll/decision-reader/document-ast-text";

import { mergeNonOverlappingTextAnchors } from "./library-citation-anchors";

const makeAnchor = (start: number, end: number, key: string): TextAnchor => ({
  start,
  end,
  key,
  render: (children): ReactNode => children,
});

describe("mergeNonOverlappingTextAnchors", () => {
  test("preserves disjoint citations and annotations in sorted order", () => {
    const citations = [makeAnchor(10, 20, "cite:1")];
    const annotations = [makeAnchor(30, 50, "ann:1")];
    const merged = mergeNonOverlappingTextAnchors(citations, annotations);
    expect(merged.map(({ start, end }) => [start, end])).toEqual([
      [10, 20],
      [30, 50],
    ]);
  });

  test("splits partially overlapping citation and highlight spans into non-overlapping segments", () => {
    const citations = [makeAnchor(15, 35, "cite:1")];
    const annotations = [makeAnchor(0, 25, "ann:1")];
    const merged = mergeNonOverlappingTextAnchors(citations, annotations);
    expect(merged.map(({ start, end }) => [start, end])).toEqual([
      [0, 15],
      [15, 25],
      [25, 35],
    ]);
    // Every segment is strictly non-overlapping and sorted.
    for (let i = 1; i < merged.length; i += 1) {
      expect(merged[i]?.start).toBeGreaterThanOrEqual(merged[i - 1]?.end ?? 0);
    }
  });

  test("handles citation fully nested inside a highlight", () => {
    const citations = [makeAnchor(20, 40, "cite:1")];
    const annotations = [makeAnchor(10, 60, "ann:1")];
    const merged = mergeNonOverlappingTextAnchors(citations, annotations);
    expect(merged.map(({ start, end }) => [start, end])).toEqual([
      [10, 20],
      [20, 40],
      [40, 60],
    ]);
    expect(merged[1]?.key).toContain("cite:1+ann:1");
  });
});
