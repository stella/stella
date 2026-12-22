import { describe, expect, test } from "bun:test";
import type { Root } from "hast";

import {
  rehypeAnonSpans,
  withPlaceholders,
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

test("a restored value goes back to the placeholder the model saw", () => {
  const withheld = [
    { original: "Nova", placeholder: "[ORG_1]" },
    { original: "Nova Holding", placeholder: "[ORG_2]" },
  ];
  expect(withPlaceholders("Nova Holding owes Nova (a.s.).", withheld)).toBe(
    "[ORG_2] owes [ORG_1] (a.s.).",
  );
  expect(withPlaceholders("Nothing withheld.", [])).toBe("Nothing withheld.");
});
