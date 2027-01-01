import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import { raisedDigits } from "@stll/legal-ast/provision-numbering";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { assertProperty } from "@stll/property-testing";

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
  test("printed numeric indices remain searchable as printed and with a caret", async () => {
    await assertProperty(
      "printed numeric indices remain searchable as printed and with a caret",
      fc.property(
        fc.oneof(fc.constant(10), fc.constant(505), fc.nat(9999)),
        fc.constantFrom("", "-", "+"),
        fc.integer({ min: 0, max: 999 }),
        (base, sign, power) => {
          const printed = `${base}${sign.replace("-", "⁻").replace("+", "⁺")}${raisedDigits(String(power))}`;
          const plainText = `Limit ${printed} Bq`;
          const blocks: Block[] = [
            {
              type: "paragraph",
              id: "p1",
              anchorId: "p1",
              plainText,
              inlines: [{ type: "text", text: plainText }],
            },
          ];
          for (const query of [printed, `${base}^${sign}${power}`]) {
            const found = search(query, { blocks });
            expect(found.hitCount).toBe(1);
            expect(found.provisions.at(0)?.snippet).toBe(plainText);
          }
        },
      ),
    );
  });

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

  test("words on the two sides of missing words are no phrase, and the page says where words are missing", () => {
    const marked = (
      anchorId: string,
      before: string,
      after: string,
    ): Block => ({
      id: anchorId,
      anchorId,
      type: "paragraph",
      inlines: [
        { type: "text", text: before },
        textGapInline({ kind: "picture" }),
        { type: "text", text: after },
      ],
      plainText: `${before}${OBJECT_SIGN}${after}`,
    });
    const section = (anchorId: string, text: string): Block => ({
      id: anchorId,
      anchorId,
      type: "heading",
      level: 4,
      inlines: [{ type: "text", text }],
      plainText: text,
    });
    const blocks: Block[] = [
      section("par_1", "§ 1"),
      marked("par_1-odst_1", "Vzor uvádí finanční ", " asistence se nekoná."),
      section("par_2", "§ 2"),
      marked("par_2-odst_1", "Finanční asistence podle ", " je možná."),
    ];

    const found = search("finanční asistence", { blocks });

    expect(found.provisions.map(({ anchor }) => anchor)).toEqual(["par_2"]);
    expect(found.provisions.at(0)?.snippet).toBe(
      "Finanční asistence podle [stella: text missing here (picture), see source_url] je možná.",
    );
    expect(found.gaps.here.map(({ anchorId }) => anchorId)).toEqual([
      "par_2-odst_1",
    ]);
    expect(found.gaps.elsewhere.map(({ anchorId }) => anchorId)).toEqual([
      "par_1-odst_1",
    ]);
  });

  test("counts gaps shown in a matched provision's heading and headingPath as here", () => {
    const partHeading: Block = {
      id: "h-part-1",
      anchorId: "part_1",
      type: "heading",
      level: 1,
      inlines: [
        { type: "text", text: "Part I " },
        textGapInline({ kind: "characters" }),
      ],
      plainText: `Part I ${OBJECT_SIGN}`,
    };
    const sectionHeading: Block = {
      id: "h-par-1",
      anchorId: "par_1",
      type: "heading",
      level: 2,
      inlines: [
        { type: "text", text: "§ 1 " },
        textGapInline({ kind: "table" }),
      ],
      plainText: `§ 1 ${OBJECT_SIGN}`,
    };
    const body: Block = {
      id: "p-par-1-odst-1",
      anchorId: "par_1-odst_1",
      type: "paragraph",
      inlines: [{ type: "text", text: "Finanční asistence je možná." }],
      plainText: "Finanční asistence je možná.",
    };
    const found = search("finanční asistence", {
      blocks: [partHeading, sectionHeading, body],
    });

    expect(found.provisions.at(0)?.heading).toContain(
      "[stella: text missing here (table), see source_url]",
    );
    expect(found.provisions.at(0)?.headingPath.at(0)).toContain(
      "[stella: text missing here (characters), see source_url]",
    );
    expect(found.gaps.here.map(({ anchorId }) => anchorId)).toEqual([
      "part_1",
      "par_1",
    ]);
    expect(found.gaps.elsewhere).toEqual([]);
  });

  test("tracks shown headings by block identity and marks only known gaps in headings", () => {
    const literalHeading: Block = {
      id: "h-par-1",
      anchorId: "par_1",
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: `§ 1 ${OBJECT_SIGN}` }],
      plainText: `§ 1 ${OBJECT_SIGN}`,
    };
    const duplicateAnchorBody: Block = {
      id: "p-dup",
      anchorId: "par_1",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Unshown body " },
        textGapInline({ kind: "picture" }),
      ],
      plainText: `Unshown body ${OBJECT_SIGN}`,
    };
    const matchedBody: Block = {
      id: "p-par-1-odst-2",
      anchorId: "par_1-odst_2",
      type: "paragraph",
      inlines: [{ type: "text", text: "Finanční asistence je možná." }],
      plainText: "Finanční asistence je možná.",
    };
    const found = search("finanční asistence", {
      blocks: [literalHeading, duplicateAnchorBody, matchedBody],
    });

    expect(found.provisions.at(0)?.heading).toBe(`§ 1 ${OBJECT_SIGN}`);
    expect(found.gaps.here).toEqual([]);
    expect(found.gaps.elsewhere.map(({ anchorId }) => anchorId)).toEqual([
      "par_1",
    ]);
  });

  test("matches a phrase across a non-gap sign (image inline or literal sign)", () => {
    const withImage: Block = {
      id: "p-img",
      anchorId: "par_1-odst_1",
      type: "paragraph",
      inlines: [
        { type: "text", text: "fee " },
        IMAGE_PLACEHOLDER,
        { type: "text", text: " day" },
      ],
      plainText: `fee ${OBJECT_SIGN} day`,
    };
    const withLiteral: Block = {
      id: "p-lit",
      anchorId: "par_2-odst_1",
      type: "paragraph",
      inlines: [{ type: "text", text: `fee ${OBJECT_SIGN} day` }],
      plainText: `fee ${OBJECT_SIGN} day`,
    };
    const found = search("fee day", {
      blocks: [
        {
          id: "h1",
          anchorId: "par_1",
          type: "heading",
          level: 2,
          inlines: [{ type: "text", text: "§ 1" }],
          plainText: "§ 1",
        },
        withImage,
        {
          id: "h2",
          anchorId: "par_2",
          type: "heading",
          level: 2,
          inlines: [{ type: "text", text: "§ 2" }],
          plainText: "§ 2",
        },
        withLiteral,
      ],
    });

    expect(found.provisions.map(({ anchor }) => anchor)).toEqual([
      "par_1",
      "par_2",
    ]);
    expect(found.provisions.map(({ snippet }) => snippet)).toEqual([
      `fee ${OBJECT_SIGN} day`,
      `fee ${OBJECT_SIGN} day`,
    ]);
    expect(found.gaps).toEqual({ here: [], elsewhere: [] });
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
