import { Glob } from "bun";
import { expect, test } from "bun:test";
import path from "node:path";

import { CATALOGS } from "./catalog-messages";

const ROOT = path.join(import.meta.dirname, "..");

/** The product name as no window, menu or message writes it. */
const CAPITALIZED = /(?<![\p{L}\p{N}_-])Stella(?!\p{L}*[/\\.])/u;

const matches = async (pattern: string, find: RegExp) => {
  const found: { file: string; text: string }[] = [];
  for await (const file of new Glob(pattern).scan(ROOT)) {
    const source = await Bun.file(path.join(ROOT, file)).text();
    for (const match of source.matchAll(find)) {
      found.push({ file, text: match[1] ?? "" });
    }
  }
  return found;
};

test("every native window title writes the product name in lowercase", async () => {
  const titles = [
    ...(await matches("src-tauri/src/**/*.rs", /\.title\(\s*"([^"]*)"/gu)),
    ...(await matches(
      "src-tauri/tauri*.conf.json",
      /"(?:productName|title|tooltip|signCommand)":\s*"((?:[^"\\]|\\.)*)"/gu,
    )),
  ];
  expect(titles.map(({ text }) => text)).toContain("stella clipboard");
  expect(titles.filter(({ text }) => CAPITALIZED.test(text))).toEqual([]);
});

test("every window writes the product name in lowercase", async () => {
  const words = await matches(
    "src/**/*.{html,ts,tsx}",
    /["'`>]([^"'`<>\n]*\bStella\b[^"'`<>\n]*)["'`<]/gu,
  );
  expect(words.filter(({ text }) => CAPITALIZED.test(text))).toEqual([]);
});

test("every message writes the product name in lowercase", () => {
  const messages = [...CATALOGS].flatMap(([locale, catalog]) =>
    [...catalog].map(([key, text]) => ({ key, locale, text })),
  );
  expect(messages.filter(({ text }) => CAPITALIZED.test(text))).toEqual([]);
});
