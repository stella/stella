import { describe, expect, test } from "bun:test";

import { collectAnnotationPages } from "@/components/legal-reader/annotations/reader-annotations-query";

describe("collectAnnotationPages", () => {
  test("returns every cursor page before the reader receives annotations", async () => {
    const requestedCursors: (string | undefined)[] = [];

    const items = await collectAnnotationPages(async (cursor) => {
      requestedCursors.push(cursor);

      switch (cursor) {
        case undefined:
          return { items: ["first"], nextCursor: "empty-page" };
        case "empty-page":
          // A whole page of historical marks can be unplaceable.
          return { items: [], nextCursor: "second-page" };
        case "second-page":
          return { items: ["second"], nextCursor: "third-page" };
        case "third-page":
          return { items: ["third"], nextCursor: null };
        default:
          return { items: [], nextCursor: null };
      }
    });

    expect(items).toEqual(["first", "second", "third"]);
    expect(requestedCursors).toEqual([
      undefined,
      "empty-page",
      "second-page",
      "third-page",
    ]);
  });
});
