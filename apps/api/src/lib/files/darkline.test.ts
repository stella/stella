import { describe, expect, test } from "bun:test";

import {
  ocrRenderEdge,
  parseDarklineInfo,
  parseDarklinePages,
} from "./darkline";

const record = (page: number, text: string) =>
  JSON.stringify({ schema: "reader.text/1", file: "-", page, text });
const parse = (input: string) =>
  parseDarklinePages(new TextEncoder().encode(input));

describe("native PDF text protocol", () => {
  test("preserves a scan between two text pages and Unicode line offsets", () => {
    const pages = ["Příloha\n§ 3", "", "výrok"];
    expect(
      parse(
        [...pages.map((text, index) => record(index + 1, text)), ""].join("\n"),
      ).unwrap(),
    ).toEqual(pages);
  });
  test.each([
    "",
    "{",
    record(2, "late"),
    [record(1, "a"), record(1, "b")].join("\n"),
    JSON.stringify({ page: 1, text: "missing schema" }),
  ])("rejects incomplete or reordered data %s", (input) => {
    expect(parse(input).isErr()).toBe(true);
  });
});

describe("PDF render dimensions", () => {
  const page = { page: 1, width: 612, height: 792, has_text: false };
  const info = (pages: unknown[]) =>
    parseDarklineInfo(
      new TextEncoder().encode(
        JSON.stringify({
          schema: "reader.info/1",
          page_count: 1,
          encrypted: false,
          pages,
        }),
      ),
    );
  test("preserves empty pages, rejects partial reports and invalid dimensions", () => {
    expect(info([page]).unwrap().pages).toEqual([page]);
    expect(info([]).isErr()).toBe(true);
    expect(info([{ ...page, page: 2 }]).isErr()).toBe(true);
    expect(info([{ ...page, width: 0 }]).isErr()).toBe(true);
  });
  test("renders at 300 dpi and caps the displayed long edge", () => {
    expect(ocrRenderEdge(page)).toBe(3300);
    expect(ocrRenderEdge({ width: 2000, height: 100 })).toBe(3599);
    expect(ocrRenderEdge({ width: 100, height: 2000 })).toBe(3599);
  });
});
