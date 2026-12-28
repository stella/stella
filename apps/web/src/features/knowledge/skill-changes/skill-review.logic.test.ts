import { expect, test } from "bun:test";

import { changedSinceSeen, type SeenReview } from "./skill-review.logic";

const review = (versions: Record<string, string>): SeenReview =>
  new Map(
    Object.entries(versions).map(([path, version]) => [
      path,
      { path, version },
    ]),
  );

test("only what differs from the seen review has to be looked at again", () => {
  const seen = review({ details: "1", "a.md": "1", "b.md": "1" });
  expect(changedSinceSeen(seen, seen)).toBeNull();
  expect(
    changedSinceSeen(seen, review({ details: "2", "a.md": "2", "c.md": "1" })),
  ).toEqual({ details: true, paths: ["a.md", "b.md", "c.md"] });
});
