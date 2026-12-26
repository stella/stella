import { expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";

import { textNamesCourt } from "./court-line.logic";

const paragraph = (plainText: string): Block => ({
  anchorId: plainText,
  id: plainText,
  inlines: [{ type: "text", text: plainText }],
  plainText,
  type: "paragraph",
});

const court = "Nejvyšší správní soud";

test.each([
  ["as the court prints it", ["ROZSUDEK", "NEJVYŠŠÍ SPRÁVNÍ SOUD"]],
  ["letter-spaced", ["N e j v y š š í  s p r á v n í  s o u d"]],
  ["in its first sentence", ["Nejvyšší správní soud rozhodl v senátě"]],
])("a text that names its court %s needs no line", (_case, texts) => {
  expect(
    textNamesCourt({ blocks: texts.map(paragraph), court, fulltext: null }),
  ).toBe(true);
});

test.each([
  ["nowhere", ["10 As 124/2025 – 45", "USNESENÍ"]],
  ["only far below", ["a".repeat(700), "Nejvyšší správní soud"]],
  ["as another court", ["Nejvyšší soud rozhodl v senátě"]],
])("a text that names its court %s needs one", (_case, texts) => {
  expect(
    textNamesCourt({ blocks: texts.map(paragraph), court, fulltext: null }),
  ).toBe(false);
});

test("a decision stored as plain text is judged by that text", () => {
  const judged = (fulltext: string | null) =>
    textNamesCourt({ blocks: [], court, fulltext });
  expect(judged("Nejvyšší správní soud rozhodl v senátě")).toBe(true);
  expect(judged("Soud rozhodl v senátě")).toBe(false);
  expect(judged(null)).toBe(false);
});

test("a state the name abbreviates may stand in full", () => {
  const judged = (name: string, text: string) =>
    textNamesCourt({
      blocks: [paragraph(text)],
      court: name,
      fulltext: null,
    });
  const printed = "Ústavný súd Slovenskej republiky v senáte";
  expect(judged("Ústavný súd SR", printed)).toBe(true);
  expect(judged("Najvyšší súd SR", printed)).toBe(false);
  expect(judged("OGH", "Der Oberste Gerichtshof hat")).toBe(false);
});
