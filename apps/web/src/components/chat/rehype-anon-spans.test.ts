import { describe, expect, test } from "bun:test";
import type { Element, Root, Text } from "hast";

import {
  carriesRestoredValue,
  rehypeAnonSpans,
  restoredLinkText,
} from "@/components/chat/rehype-anon-spans";

const pairs = [{ placeholder: "[PERSON_1]", original: "Jan Novak" }];

describe("rehype anonymization spans", () => {
  test("wraps restored text in prose", () => {
    const tree: Root = {
      type: "root",
      children: [{ type: "text", value: "Jan Novak signed." }],
    };

    rehypeAnonSpans(pairs)(tree);

    expect(tree.children).toEqual([
      {
        type: "element",
        tagName: "stll-anon",
        properties: { ph: "[PERSON_1]" },
        children: [{ type: "text", value: "Jan Novak" }],
      },
      { type: "text", value: " signed." },
    ]);
  });

  test("does not inject interactive pills inside links", () => {
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "a",
          properties: { href: "#stella-entity=123" },
          children: [{ type: "text", value: "Jan Novak" }],
        },
      ],
    };

    rehypeAnonSpans(pairs)(tree);

    expect(tree.children).toEqual([
      {
        type: "element",
        tagName: "a",
        properties: { href: "#stella-entity=123" },
        children: [{ type: "text", value: "Jan Novak" }],
      },
    ]);
  });
});

test("a restored value the marking missed is found, however it is spaced", () => {
  const withheld = [{ original: "Nova\u00a0Holding", placeholder: "[ORG_1]" }];
  for (const text of ["Nova Holding owes.", "Nova\nHolding", "Nova  Holding"]) {
    expect(carriesRestoredValue(text, withheld)).toBe(true);
  }
  expect(carriesRestoredValue("[ORG_1] owes.", withheld)).toBe(false);
  expect(carriesRestoredValue("Nova Holding owes.", [])).toBe(false);
});

test("a value Markdown may break over blocks is found by any piece", () => {
  const withheld = [{ original: "Nova\n\n1. Trade", placeholder: "[ORG_1]" }];
  expect(carriesRestoredValue("Owed by Nova", withheld)).toBe(true);
  expect(carriesRestoredValue("Trade pays.", withheld)).toBe(true);
  expect(carriesRestoredValue("[ORG_1] pays.", withheld)).toBe(false);
  // A leading number becomes the list's, not the item's text.
  expect(
    carriesRestoredValue("Trade pays.", [
      { original: "1. Trade", placeholder: "[ORG_1]" },
    ]),
  ).toBe(true);
  // One line stays in one block, so only the whole value counts.
  expect(
    carriesRestoredValue("Trade pays.", [
      { original: "Nova Trade", placeholder: "[ORG_1]" },
    ]),
  ).toBe(false);
});

test("a value inside a link is marked without changing the link's text", () => {
  const linkText: Text = { type: "text", value: "Jan Novak lost" };
  const link: Element = {
    type: "element",
    tagName: "a",
    properties: { href: "https://example.test" },
    children: [linkText],
  };
  rehypeAnonSpans(pairs)({ type: "root", children: [link] });
  expect(link.children).toEqual([{ type: "text", value: "Jan Novak lost" }]);
  expect(restoredLinkText(linkText)).toMatchObject([
    { tagName: "stll-anon", properties: { ph: "[PERSON_1]" } },
    { type: "text", value: " lost" },
  ]);
});
