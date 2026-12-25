// expect-error-fixture
export const fixture = String.raw`
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSource } from "@stll/scripts/src/syntax-tree";

const readHandler = (name: string) =>
  readFileSync(new URL(name + ".ts", import.meta.url), "utf-8");

test("a named source file is searched", () => {
  // expect-error: no-source-text-assertion/no-source-text-assertion
  const source = readFileSync(path.join(import.meta.dir, "delete.ts"), "utf-8");
  expect(source).toContain("softDelete(");
});

test("a helper names the file at its call", () => {
  // expect-error: no-source-text-assertion/no-source-text-assertion
  const source = readHandler("delete");
  expect(source.indexOf("lock(")).toBeLessThan(source.indexOf("remove("));
});

test("source text handed to a parser is that parser's input", () => {
  // expect-clean: no-source-text-assertion/no-source-text-assertion
  const parsed = parseSource("delete.ts", readFileSync(path.join(import.meta.dir, "delete.ts"), "utf-8"));
  expect(parsed.errors).toEqual([]);
});
`;
