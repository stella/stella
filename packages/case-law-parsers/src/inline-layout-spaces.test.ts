import { expect, test } from "bun:test";

import type { Inline } from "@stll/legal-ast/document-ast";

import { collapseInlineLayoutSpaces } from "./inline-layout-spaces";

test("layout spaces collapse across formatting while retaining breaks and no-break spaces", () => {
  const inlines: Inline[] = [
    { type: "text", text: "Alpha  " },
    { type: "bold", children: [{ type: "text", text: "  beta  gamma" }] },
    { type: "line-break" },
    { type: "text", text: "Delta   echo" },
  ];
  expect(collapseInlineLayoutSpaces(inlines)).toEqual([
    { type: "text", text: "Alpha " },
    { type: "bold", children: [{ type: "text", text: "beta  gamma" }] },
    { type: "line-break" },
    { type: "text", text: "Delta echo" },
  ]);
});

test("space-only wrappers removed by collapsing leave no empty formatting", () => {
  const inlines: Inline[] = [
    { type: "text", text: "Prose " },
    {
      type: "bold",
      children: [{ type: "italic", children: [{ type: "text", text: "  " }] }],
    },
    { type: "page-anchor", label: "2" },
    { type: "text", text: "follows." },
  ];
  expect(collapseInlineLayoutSpaces(inlines)).toEqual([
    { type: "text", text: "Prose " },
    { type: "page-anchor", label: "2" },
    { type: "text", text: "follows." },
  ]);
});
