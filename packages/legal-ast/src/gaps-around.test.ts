import { describe, expect, test } from "bun:test";

import { plainTextOf } from "./document-ast.js";
import type { Block, HeadingBlock } from "./document-ast.js";
import { TEXT_GAP_KINDS } from "./inline.js";
import type { TextGapKind } from "./inline.js";
import { gapsAround, provisionAbsence } from "./provision-preview.js";
import { E_SBIRKA_ANCHORS } from "./statute-anchor-scheme.js";
import { isActMark, officialTextLacks, textGapInline } from "./text-gap.js";

type BlockInput = { anchorId: string; text?: string; gap?: TextGapKind };

const inlinesOf = ({ gap, text }: BlockInput) => [
  ...(text === undefined ? [] : [{ type: "text" as const, text }]),
  ...(gap === undefined ? [] : [textGapInline({ kind: gap })]),
];

const paragraph = (input: BlockInput): Block => {
  const inlines = inlinesOf(input);
  return {
    type: "paragraph",
    id: `block-${input.anchorId}`,
    anchorId: input.anchorId,
    inlines,
    plainText: plainTextOf(inlines),
  };
};

const heading = ({
  level,
  ...input
}: BlockInput & Pick<HeadingBlock, "level">): Block => {
  const inlines = inlinesOf(input);
  return {
    type: "heading",
    id: `block-${input.anchorId}`,
    anchorId: input.anchorId,
    inlines,
    level,
    plainText: plainTextOf(inlines),
  };
};

const PART = "missing-in-source-part";

/** What a reader of the block `anchorId` alone has to be told. */
const aroundOf = (blocks: readonly Block[], anchorId: string) =>
  gapsAround(
    { blocks, scheme: E_SBIRKA_ANCHORS },
    blocks.filter((block) => block.anchorId === anchorId),
  );

describe("gapsAround", () => {
  test.each([
    [
      "in the heading",
      [heading({ anchorId: "par_1", text: "§ 1", level: 2, gap: PART })],
      "par_1",
    ],
    [
      "alone below the heading",
      [
        heading({ anchorId: "par_1", text: "§ 1", level: 2 }),
        paragraph({ anchorId: "par_1-gap", gap: PART }),
      ],
      "par_1-gap",
    ],
  ])(
    "a mark %s speaks for every later paragraph, and no further",
    (_place, opening, marked) => {
      const blocks = [
        ...opening,
        paragraph({ anchorId: "par_1-odst_1", text: "(1) One." }),
        paragraph({ anchorId: "par_1-odst_2", text: "(2) Two." }),
        heading({ anchorId: "par_2", text: "§ 2", level: 2 }),
        paragraph({ anchorId: "par_2-odst_1", text: "(1) Other." }),
      ];
      expect(aroundOf(blocks, "par_1-odst_2")).toEqual([
        { kind: PART, anchorId: marked },
      ]);
      expect(aroundOf(blocks, "par_2-odst_1")).toEqual([]);
    },
  );

  test("an annex speaks for the headings below it", () => {
    const blocks = [
      heading({ anchorId: "prilohy", text: "Annex", level: 1, gap: PART }),
      heading({ anchorId: "prilohy-cl_1", text: "Part A", level: 2 }),
      paragraph({ anchorId: "prilohy-cl_1-odst_1", text: "(1) One." }),
    ];
    expect(aroundOf(blocks, "prilohy-cl_1-odst_1")).toEqual([
      { kind: PART, anchorId: "prilohy" },
    ]);
  });

  test("a mark beside words speaks for its paragraph and its letters only", () => {
    const blocks = [
      heading({ anchorId: "par_1", text: "§ 1", level: 2 }),
      paragraph({ anchorId: "par_1-odst_1", text: "(1) One", gap: PART }),
      paragraph({ anchorId: "par_1-odst_1-pism_a", text: "a) letter" }),
      paragraph({ anchorId: "par_1-odst_2", text: "(2) Two." }),
    ];
    expect(aroundOf(blocks, "par_1-odst_1-pism_a")).toEqual([
      { kind: PART, anchorId: "par_1-odst_1" },
    ]);
    expect(aroundOf(blocks, "par_1-odst_2")).toEqual([]);
  });

  test("a mark of the act speaks for all of it, an exact one for its place", () => {
    const top = paragraph({ anchorId: "act-gap", gap: "most-of-act" });
    const blocks = [
      top,
      heading({ anchorId: "par_1", text: "§ 1", level: 2 }),
      paragraph({ anchorId: "par_1-odst_1", gap: "missing-in-source" }),
      paragraph({ anchorId: "par_1-odst_2", text: "(2) Two." }),
    ];
    expect(aroundOf(blocks, "par_1-odst_2")).toEqual([
      { kind: "most-of-act", anchorId: "act-gap" },
    ]);
    expect(blocks.filter(isActMark)).toEqual([top]);
  });
});

test("an act is walked for its marks once, however many provisions are read from it", () => {
  let walks = 0;
  const last = paragraph({ anchorId: "par_60-odst_1", text: "(1) Last." });
  const counted = Object.defineProperty({ ...last }, "inlines", {
    get: () => {
      walks += 1;
      return "inlines" in last ? last.inlines : [];
    },
  });
  const blocks = [
    ...Array.from({ length: 50 }, (_, index) =>
      paragraph({ anchorId: `par_${String(index + 1)}`, text: "One." }),
    ),
    counted,
  ];
  for (const served of blocks.slice(0, 50)) {
    expect(gapsAround({ blocks, scheme: E_SBIRKA_ANCHORS }, [served])).toEqual(
      [],
    );
  }
  expect(walks).toBe(1);
});

test.each([
  ["at a heading", "par_9", "unknown"],
  ["beside words", "par_1-odst_1-pism_b", "unknown"],
  ["beside words", "par_9", "absent"],
  ["nowhere", "par_9", "absent"],
] as const)(
  "under a mark %s the act says of %s that it is %s",
  (place, anchorId, type) => {
    const blocks = [
      heading({
        anchorId: "par_1",
        text: "§ 1",
        level: 2,
        ...(place === "at a heading" ? { gap: PART } : {}),
      }),
      paragraph({
        anchorId: "par_1-odst_1",
        text: "(1) One",
        ...(place === "beside words" ? { gap: PART } : {}),
      }),
    ];
    expect(
      provisionAbsence({ blocks, scheme: E_SBIRKA_ANCHORS }, anchorId),
    ).toEqual({
      type,
      gaps:
        place === "nowhere"
          ? []
          : [
              {
                kind: PART,
                anchorId: place === "at a heading" ? "par_1" : "par_1-odst_1",
              },
            ],
    });
  },
);

test.each([
  ["most-of-act", "unknown"],
  ["title-page-only", "unknown"],
  ["picture", "absent"],
] as const)("under %s the act says a provision is %s", (gap, type) => {
  const blocks = [paragraph({ anchorId: "mark", gap })];
  expect(
    provisionAbsence({ blocks, scheme: E_SBIRKA_ANCHORS }, "par_9").type,
  ).toBe(type);
});

test("only a mark that says so blames the official text", () => {
  expect(TEXT_GAP_KINDS.filter((kind) => officialTextLacks({ kind }))).toEqual([
    "missing-in-source",
    "missing-in-source-part",
    "most-of-act",
  ]);
});
