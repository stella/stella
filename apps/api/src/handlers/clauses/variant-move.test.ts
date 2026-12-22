import { expect, test } from "bun:test";

import { createSafeId } from "@/api/lib/branded-types";

import { moveVariant } from "./variants";

const [first, second, third] = [0, 0, 0].map((sortOrder) => ({
  id: createSafeId<"clauseVariant">(),
  sortOrder,
}));

test("moving a variant numbers all of them by place and keeps the others in order", () => {
  if (!first || !second || !third) {
    throw new TypeError("expected three variants");
  }
  const listed = [first, second, third];
  const order = (variantId: typeof first.id, place: number) =>
    moveVariant({ listed, variantId, place }).map((row) => [row.id, row.new]);

  expect(order(third.id, 1)).toEqual([
    [first.id, 0],
    [third.id, 1],
    [second.id, 2],
  ]);
  expect(order(first.id, 1)).toEqual([
    [second.id, 0],
    [first.id, 1],
    [third.id, 2],
  ]);
  // A place past the end is the last one.
  expect(order(first.id, 9)).toEqual([
    [second.id, 0],
    [third.id, 1],
    [first.id, 2],
  ]);
});
