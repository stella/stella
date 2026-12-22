import { Result } from "better-result";
import { expect, expectTypeOf, test } from "bun:test";

import {
  HtmlAllocationBudgetExceeded,
  type HtmlLoadOptions,
  HtmlNodeLimitExceeded,
  loadWithAllocationBudget,
  loadWithNodeLimit,
} from "./bounded";
import type { CheerioOptions, htmlTreeAdapter } from "./load";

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

test("a node limit counts the nodes built, not their attributes", () => {
  const html = '<p class="x" id="y">a</p>';
  // The document, its html, head and body, the paragraph and its text.
  const { $, nodes } = loadWithNodeLimit({
    html,
    isDocument: true,
    maxNodes: 6,
  }).unwrap();
  expect(nodes).toBe(6);
  $("p").replaceWith(PARAGRAPHS);
  expect($("p")).toHaveLength(100);
  const refused = loadWithNodeLimit({ html, isDocument: true, maxNodes: 5 });
  expect(
    Result.isError(refused) && HtmlNodeLimitExceeded.is(refused.error),
  ).toBe(true);
});

test("no option chooses a parser or a tree that is not counted", () => {
  expectTypeOf<{ sourceCodeLocationInfo: true }>().toExtend<HtmlLoadOptions>();
  expectTypeOf<{ xml: true }>().not.toExtend<HtmlLoadOptions>();
  expectTypeOf<{ xml: { xmlMode: false } }>().not.toExtend<HtmlLoadOptions>();
  expectTypeOf<{ xmlMode: boolean }>().not.toExtend<HtmlLoadOptions>();
  expectTypeOf<CheerioOptions>().not.toExtend<HtmlLoadOptions>();
  expectTypeOf<{
    treeAdapter: typeof htmlTreeAdapter;
  }>().not.toExtend<HtmlLoadOptions>();
});

test("nodes that repair adds count, however little the markup prints", () => {
  // Every paragraph opens each of the unclosed elements again.
  const html = `<p>${Array.from({ length: 100 }, (_, at) => `<b id="${at}">`).join("")}</p>${"<p>x</p>".repeat(100)}`;
  const { $, nodes } = loadWithNodeLimit({
    html,
    isDocument: false,
    maxNodes: 100_000,
  }).unwrap();
  expect($("b").length).toBeGreaterThan(html.length);
  expect(nodes).toBeGreaterThan($("b").length);
  expect(
    Result.isError(
      loadWithNodeLimit({ html, isDocument: false, maxNodes: 500 }),
    ),
  ).toBe(true);
});
