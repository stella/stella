import { Result } from "better-result";
import { expect, test } from "bun:test";

import {
  HtmlAllocationBudgetExceeded,
  loadWithAllocationBudget,
} from "./bounded";

const PARAGRAPHS = "<p>a</p>".repeat(100);

test("markup within the budget loads", () => {
  const $ = loadWithAllocationBudget(PARAGRAPHS, 1000).unwrap();
  expect($("p")).toHaveLength(100);
});

test("markup past the budget is an error, not a throw", () => {
  const loaded = loadWithAllocationBudget(PARAGRAPHS, 50);
  expect(
    Result.isError(loaded) && HtmlAllocationBudgetExceeded.is(loaded.error),
  ).toBe(true);
});

test("edits after the load are outside the budget", () => {
  const $ = loadWithAllocationBudget("<p>a</p>", 6).unwrap();
  $("p").replaceWith(PARAGRAPHS);
  expect($("p")).toHaveLength(100);
});
