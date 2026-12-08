import { describe, expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";

import {
  decodeStatuteQueryCursor,
  encodeStatuteQueryCursor,
  searchStatuteProvisions,
} from "@/api/mcp/statute-provision-search";
import { BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS } from "@/api/tests/fixtures/business-corporations-act-excerpt";

const search = (
  query: string,
  options: { after?: number; blocks?: readonly Block[]; limit?: number } = {},
) =>
  searchStatuteProvisions({
    after: options.after ?? 0,
    blocks: options.blocks ?? BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS,
    language: "cs",
    limit: options.limit ?? 25,
    query,
    snippetChars: 120,
  });

describe("searchStatuteProvisions", () => {
  test("an inflected phrase finds the general rule and each company form's own rule, with the title each sits in", () => {
    const found = search("finanční asistenci");
    expect(found.provisions.map(({ anchor }) => anchor)).toEqual([
      "par_41",
      "par_190",
      "par_200",
      "par_311",
    ]);
    expect(found.hitCount).toBe(4);
    expect(found.nextAfter).toBeNull();
    const titleOf = (anchor: string) =>
      found.provisions
        .find((provision) => provision.anchor === anchor)
        ?.headingPath.at(1);
    expect(titleOf("par_200")).toBe("HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM");
    expect(titleOf("par_311")).toBe("HLAVA V\nAKCIOVÁ SPOLEČNOST");
    expect(titleOf("par_41")).toBe("HLAVA I\nZÁKLADNÍ USTANOVENÍ");
  });

  test("a provision reports its heading, how often the phrase occurs, and wording around the first occurrence", () => {
    const section311 = search("finanční asistence").provisions.find(
      ({ anchor }) => anchor === "par_311",
    );
    expect(section311).toMatchObject({
      heading: "Finanční asistence\n§ 311",
      headingPath: [
        "ČÁST PRVNÍ\nOBCHODNÍ KORPORACE",
        "HLAVA V\nAKCIOVÁ SPOLEČNOST",
        "Díl 2\nAkcie a základní kapitál",
      ],
      hitCount: 3,
    });
    // The wording under the heading, not the heading itself.
    expect(section311?.snippet).toBe(
      "Finanční asistenci může společnost poskytnout, určí-li tak stanovy a za splnění alespoň těchto podmínek",
    );
  });

  test("a snippet of long wording is cut on whitespace around the occurrence", () => {
    const section41 = search("finanční asistence").provisions.at(0);
    expect(section41?.anchor).toBe("par_41");
    const snippet = section41?.snippet ?? "";
    // The occurrence sits near the end, so the snippet keeps the end.
    expect(snippet).toStartWith("… ");
    expect(snippet).toEndWith("za zvýhodněných podmínek.");
    expect(snippet).toContain("„finanční asistence“");
    expect(snippet.length).toBeLessThanOrEqual(120 + 4);
  });

  test("the words must stand together: a phrase is not every word anywhere", () => {
    const blocks: Block[] = [
      {
        id: "h1",
        anchorId: "par_1",
        type: "heading",
        level: 4,
        inlines: [],
        plainText: "§ 1",
      },
      {
        id: "p1",
        anchorId: "par_1-odst_1",
        type: "paragraph",
        inlines: [],
        plainText: "Asistence při finanční kontrole.",
      },
    ];
    expect(search("finanční asistence", { blocks }).hitCount).toBe(0);
    expect(search("asistence", { blocks }).hitCount).toBe(1);
  });

  test("a title's own heading wording finds that provision", () => {
    expect(
      search("působnost valné hromady").provisions.map(
        ({ anchor, headingPath }) => [anchor, headingPath.at(1)],
      ),
    ).toEqual([
      ["par_190", "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM"],
      ["par_421", "HLAVA V\nAKCIOVÁ SPOLEČNOST"],
    ]);
  });

  test("pages resume after the last provision returned and end with no position", () => {
    const first = search("finanční asistence", { limit: 3 });
    expect(first.provisions.map(({ anchor }) => anchor)).toEqual([
      "par_41",
      "par_190",
      "par_200",
    ]);
    expect(first.nextAfter).not.toBeNull();
    const second = search("finanční asistence", {
      after: first.nextAfter ?? 0,
      limit: 3,
    });
    expect(second.provisions.map(({ anchor }) => anchor)).toEqual(["par_311"]);
    expect(second.hitCount).toBe(4);
    expect(second.nextAfter).toBeNull();
  });
});

describe("statute query cursor", () => {
  const scope = { documentId: "doc-1", query: "finanční asistence" };

  test("round-trips for the same consolidation and query", () => {
    const cursor = encodeStatuteQueryCursor({ ...scope, after: 7 });
    expect(decodeStatuteQueryCursor({ ...scope, cursor })).toBe(7);
  });

  test("is refused for another query, another consolidation, or garbage", () => {
    const cursor = encodeStatuteQueryCursor({ ...scope, after: 7 });
    expect(
      decodeStatuteQueryCursor({ ...scope, query: "valná hromada", cursor }),
    ).toBeNull();
    expect(
      decodeStatuteQueryCursor({ ...scope, documentId: "doc-2", cursor }),
    ).toBeNull();
    expect(
      decodeStatuteQueryCursor({ ...scope, cursor: "bm90LWpzb24" }),
    ).toBeNull();
  });
});
