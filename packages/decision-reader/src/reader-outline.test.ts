import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import type { Block, HeadingBlock } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { Inline } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { READER_BREADCRUMB_CLEARANCE } from "./reader-landing";
import type { AnchorScrollContainer } from "./reader-outline";
import {
  decisionOutlineFromBlocks,
  headingCase,
  jumpToAnchor,
  outlineFromHeadings,
  parseProvisionDesignation,
  provisionHeadingLine,
  resolveAnchorPct,
  statuteOutlineFromHeadings,
  withProvisionRanges,
} from "./reader-outline";

const inlineText = (text: string) => [{ type: "text" as const, text }];

const heading = ({
  anchorId,
  level,
  lines,
}: {
  anchorId: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  lines: string[];
}): HeadingBlock => ({
  type: "heading",
  id: anchorId,
  anchorId,
  level,
  inlines: lines.flatMap((line, index) =>
    index === 0
      ? inlineText(line)
      : [{ type: "line-break" as const }, ...inlineText(line)],
  ),
  plainText: lines.join("\n"),
});

const paragraph = (anchorId: string): Block => ({
  type: "paragraph",
  id: anchorId,
  anchorId,
  inlines: inlineText("Body text."),
  plainText: "Body text.",
});

// The AST skips levels 3 and 5 on purpose: a real act uses whichever
// containers it has, and the outline has to read as the tiers it actually
// states, not as the six the schema allows.
const blocks: Block[] = [
  heading({
    anchorId: "cast-prvni",
    level: 1,
    lines: ["ČÁST PRVNÍ", "OBECNÁ ČÁST"],
  }),
  heading({ anchorId: "hlava-i", level: 2, lines: ["HLAVA I"] }),
  heading({
    anchorId: "zastoupeni",
    level: 4,
    lines: ["Zastoupení členem domácnosti"],
  }),
  heading({ anchorId: "paragraf-47", level: 6, lines: ["§ 47"] }),
  paragraph("p-1"),
  heading({ anchorId: "paragraf-48", level: 6, lines: ["§ 48"] }),
  heading({ anchorId: "hlava-ii", level: 2, lines: ["HLAVA II"] }),
];

describe("outlineFromHeadings", () => {
  test("includes headings only, keyed by the anchor a jump uses", () => {
    const outline = outlineFromHeadings(blocks);

    expect(outline.map((item) => item.id)).toEqual([
      "cast-prvni",
      "hlava-i",
      "zastoupeni",
      "paragraf-47",
      "paragraf-48",
      "hlava-ii",
    ]);
  });

  test("nests by the tiers the document states, not by the schema's levels", () => {
    const outline = outlineFromHeadings(blocks);

    // Four levels are used (1, 2, 4, 6), so the outline has four tiers and
    // the deepest sits three indents in — not five.
    expect(outline.map((item) => item.level)).toEqual([0, 1, 2, 3, 3, 1]);
  });

  test("leads with the designation and annotates with the title, in sentence case", () => {
    const [part] = outlineFromHeadings(blocks);

    expect(part?.label).toBe("Část první");
    expect(part?.title).toBe("Obecná část");
  });

  test("a single-line heading carries no title", () => {
    const section = outlineFromHeadings(blocks).find(
      (item) => item.id === "paragraf-47",
    );

    expect(section?.label).toBe("§ 47");
    expect(section?.title).toBeUndefined();
  });

  test("sentence case keeps Roman numerals and mixed-case headings", () => {
    expect(headingCase("HLAVA II")).toBe("Hlava II");
    expect(headingCase("OBECNÁ ČÁST")).toBe("Obecná část");
    expect(headingCase("Díl 4")).toBe("Díl 4");
    expect(headingCase("§ 47")).toBe("§ 47");
  });

  test("a document with no headings yields no outline", () => {
    expect(outlineFromHeadings([paragraph("p-1")])).toEqual([]);
  });
});

describe("provisionHeadingLine", () => {
  test("finds the designation whichever line the publisher states it on", () => {
    // The three orders a section is published in. It is the same citable
    // unit in each, so the designation has to be read out of each.
    for (const lines of [
      ["§ 55"],
      ["§ 55", "Omezení svéprávnosti"],
      ["Omezení svéprávnosti", "§ 55"],
    ]) {
      const found = provisionHeadingLine(
        heading({ anchorId: "par-55", level: 5, lines }),
      );

      expect(found?.text).toBe("§ 55");
      expect(found?.index).toBe(lines.indexOf("§ 55"));
    }
  });

  test("a container heading opens no provision", () => {
    expect(
      provisionHeadingLine(
        heading({ anchorId: "hlava-i", level: 2, lines: ["HLAVA I", "OSOBY"] }),
      ),
    ).toBeNull();
  });
});

describe("statuteOutlineFromHeadings", () => {
  test("lists a section under its designation, title-first or not", () => {
    const outline = statuteOutlineFromHeadings(
      [
        heading({ anchorId: "hlava-i", level: 2, lines: ["HLAVA I", "OSOBY"] }),
        heading({
          anchorId: "par-55",
          level: 5,
          lines: ["Omezení svéprávnosti", "§ 55"],
        }),
      ],
      "plain",
    );
    const section = outline.find((item) => item.id === "par-55");

    expect(section?.label).toBe("§ 55");
    expect(section?.title).toBe("Omezení svéprávnosti");
  });

  test("omits preamble prose misclassified as headings", () => {
    const statuteBlocks: Block[] = [
      heading({
        anchorId: "frag-title",
        level: 1,
        lines: ["LISTINA ZÁKLADNÍCH PRÁV A SVOBOD"],
      }),
      heading({
        anchorId: "frag-preamble-1",
        level: 1,
        lines: ["Federální shromáždění na základě návrhů..."],
      }),
      heading({
        anchorId: "frag-preamble-2",
        level: 1,
        lines: ["uznávajíc neporušitelnost přirozených práv..."],
      }),
      heading({
        anchorId: "prilohy-hlava_1",
        level: 1,
        lines: ["HLAVA PRVNÍ", "OBECNÁ USTANOVENÍ"],
      }),
      heading({
        anchorId: "prilohy-cl_1",
        level: 2,
        lines: ["Čl. 1"],
      }),
      paragraph("prilohy-cl_1-p-1"),
      heading({
        anchorId: "prilohy-cl_2",
        level: 2,
        lines: ["Čl. 2"],
      }),
    ];

    expect(
      statuteOutlineFromHeadings(statuteBlocks, "plain").map(({ id }) => id),
    ).toEqual(["prilohy-hlava_1", "prilohy-cl_1", "prilohy-cl_2"]);
  });
});

const rect = (top: number) => ({ top });

const createContainer = (
  tops: Record<string, number>,
): AnchorScrollContainer & { scrolledTo: number | null } => ({
  scrolledTo: null,
  scrollTop: 100,
  scrollHeight: 2000,
  getBoundingClientRect: () => rect(50),
  querySelector: (selector: string) => {
    const top = tops[selector];
    return top === undefined
      ? null
      : { getBoundingClientRect: () => rect(top) };
  },
  scrollTo({ top }) {
    this.scrolledTo = top;
  },
});

describe("anchor jump", () => {
  const stubbed: { name: "window" | "CSS"; descriptor?: PropertyDescriptor }[] =
    [];

  const stub = (name: "window" | "CSS", value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    stubbed.push({ name, ...(descriptor === undefined ? {} : { descriptor }) });
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value,
      writable: true,
    });
  };

  beforeEach(() => {
    stub("window", { location: { hash: "" } });
    // Ids in this fixture need no escaping; the identity stub stands in for
    // the browser's `CSS.escape`, which the test runtime does not provide.
    stub("CSS", { escape: (value: string) => value });
  });

  afterEach(() => {
    for (const { name, descriptor } of stubbed.splice(0).toReversed()) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, name);
        continue;
      }
      Object.defineProperty(globalThis, name, descriptor);
    }
  });

  test("puts the anchor in the URL so the jump is a citable address", () => {
    const container = createContainer({ "#paragraf-47": 450 });

    jumpToAnchor("paragraf-47", container);

    expect(window.location.hash).toBe("paragraf-47");
  });

  test("scrolls the container to the block, below the reader's controls bar", () => {
    const container = createContainer({ "#paragraf-47": 450 });

    jumpToAnchor("paragraf-47", container);

    // 450 (block) - 50 (container) + 100 (already scrolled).
    expect(container.scrolledTo).toBe(500 - READER_BREADCRUMB_CLEARANCE);
  });

  test("a followed address lands a block on the line a jump does", async () => {
    const css = await Bun.file(
      fileURLToPath(new URL("reader.css", import.meta.url)),
    ).text();

    expect(css).toContain(
      `--reader-anchor-offset: ${READER_BREADCRUMB_CLEARANCE}px;`,
    );
  });

  test("rounds toward the block, so the trail reads it as current", () => {
    const container = createContainer({ "#paragraf-47": 450.25 });

    jumpToAnchor("paragraf-47", container);

    expect(container.scrolledTo).toBe(501 - READER_BREADCRUMB_CLEARANCE);
  });

  test("does nothing when the anchor is not on the page", () => {
    const container = createContainer({});

    jumpToAnchor("paragraf-99", container);

    expect(container.scrolledTo).toBeNull();
    expect(window.location.hash).toBe("");
  });

  test("places a tick at the block's share of the scroll height", () => {
    const container = createContainer({ "#paragraf-47": 450 });

    expect(resolveAnchorPct("paragraf-47", container)).toBe(25);
  });

  test("keeps a tick inside the rail at both ends", () => {
    const container = createContainer({ "#top": -80, "#bottom": 4000 });

    expect(resolveAnchorPct("top", container)).toBe(1);
    expect(resolveAnchorPct("bottom", container)).toBe(99);
  });
});

const outlineItem = ({
  id,
  label,
  level,
  meta,
  title,
}: {
  id: string;
  label: string;
  level: number;
  meta?: string;
  title?: string;
}) => ({
  id,
  label,
  level,
  ...(meta === undefined ? {} : { meta }),
  ...(title === undefined ? {} : { title }),
});

describe("parseProvisionDesignation", () => {
  test("a raised digit is a footnote mark where the act numbers plainly", () => {
    expect(parseProvisionDesignation("§ 10¹", "plain")).toEqual({
      marker: "§",
      number: "10",
      unit: "section",
    });
    expect(parseProvisionDesignation("Čl. 5²", "plain")?.number).toBe("5");
    expect(parseProvisionDesignation("§ 10^1", "plain")?.number).toBe("10");
  });

  test("a raised index is part of the number where it numbers a provision", () => {
    for (const label of [
      "Art. 385¹ § 1",
      "Art. 385^1 § 1",
      "Art. 385[1] § 1",
    ]) {
      expect(parseProvisionDesignation(label, "raised")).toEqual({
        marker: "Art.",
        number: "385¹",
        unit: "article",
      });
    }
    expect(parseProvisionDesignation("Art. 22¹a", "raised")?.number).toBe(
      "22¹a",
    );
  });

  test("a raised footnote call is no part of the number it follows", () => {
    for (const [label, number] of [
      ["Art. 54²⁾", "54"],
      ["Art. 54²", "54²"],
      ["Art. 22¹ ²⁾", "22¹"],
      ["Art. 7*⁾", "7"],
    ] as const) {
      expect({
        label,
        number: parseProvisionDesignation(label, "raised")?.number,
      }).toEqual({ label, number });
    }
  });

  test("reads the designation a publisher prints, spacing and all", () => {
    expect(parseProvisionDesignation("§ 265b", "plain")).toEqual({
      marker: "§",
      number: "265b",
      unit: "section",
    });
    expect(parseProvisionDesignation("§265", "plain")).toEqual({
      marker: "§",
      number: "265",
      unit: "section",
    });
  });

  test("an article is its own unit, however it is spelled", () => {
    expect(parseProvisionDesignation("Čl. 10", "plain")?.unit).toBe("article");
    expect(parseProvisionDesignation("cl. 10", "plain")?.unit).toBe("article");
    expect(parseProvisionDesignation("Art. 5a", "plain")?.unit).toBe("article");
  });

  test("`par.` is the section sign spelled out, not an article", () => {
    expect(parseProvisionDesignation("par. 3", "plain")?.unit).toBe("section");
  });

  test("keeps the marker as printed, so a range reads back in its own act", () => {
    expect(parseProvisionDesignation("Čl. 10", "plain")?.marker).toBe("Čl.");
  });

  test("a container heading is not a provision", () => {
    expect(parseProvisionDesignation("ČÁST PRVNÍ", "plain")).toBeNull();
    expect(parseProvisionDesignation("HLAVA I", "plain")).toBeNull();
    expect(
      parseProvisionDesignation("Zastoupení členem domácnosti", "plain"),
    ).toBeNull();
    // A designation with no number addresses nothing.
    expect(parseProvisionDesignation("§", "plain")).toBeNull();
  });
});

describe("withProvisionRanges", () => {
  const items = [
    outlineItem({ id: "cast-1", label: "ČÁST PRVNÍ", level: 0 }),
    outlineItem({ id: "hlava-1", label: "HLAVA I", level: 1 }),
    outlineItem({ id: "p-976", label: "§ 976", level: 2 }),
    outlineItem({ id: "p-977", label: "§ 977", level: 2 }),
    outlineItem({ id: "p-978", label: "§ 978", level: 2 }),
    outlineItem({ id: "hlava-2", label: "HLAVA II", level: 1 }),
    outlineItem({ id: "p-979", label: "§ 979", level: 2 }),
  ];

  test("states the span of provisions a container holds", () => {
    const [, hlava] = withProvisionRanges(items, "plain");

    expect(hlava?.label).toBe("HLAVA I");
    expect(hlava?.meta).toBe("§ 976–978");
  });

  test("a container reaches past its own children to the last provision under it", () => {
    const [cast] = withProvisionRanges(items, "plain");

    expect(cast?.label).toBe("ČÁST PRVNÍ");
    expect(cast?.meta).toBe("§ 976–979");
  });

  test("a container holding one provision states it once, not as a range", () => {
    expect(withProvisionRanges(items, "plain").at(-2)?.meta).toBe("§ 979");
  });

  test("orders by the act, not by the number, so a suffix stays in place", () => {
    const suffixed = withProvisionRanges(
      [
        outlineItem({ id: "hlava", label: "HLAVA I", level: 0 }),
        outlineItem({ id: "a", label: "§ 265", level: 1 }),
        outlineItem({ id: "b", label: "§ 265a", level: 1 }),
        outlineItem({ id: "c", label: "§ 265b", level: 1 }),
      ],
      "plain",
    );

    expect(suffixed.at(0)?.meta).toBe("§ 265–265b");
  });

  test("a provision is not a range of itself", () => {
    expect(withProvisionRanges(items, "plain").at(2)?.label).toBe("§ 976");
  });

  test("a container numbering both units states the marker at both ends", () => {
    const mixed = withProvisionRanges(
      [
        outlineItem({ id: "hlava", label: "HLAVA I", level: 0 }),
        outlineItem({ id: "p-1", label: "§ 1", level: 1 }),
        outlineItem({ id: "cl-2", label: "Čl. 2", level: 1 }),
      ],
      "plain",
    );

    // `§ 1–2` would state the article as a section, which it is not.
    expect(mixed.at(0)?.meta).toBe("§ 1–Čl. 2");
  });

  test("a container with no provisions under it is left as the act states it", () => {
    const ranged = withProvisionRanges(
      [
        outlineItem({ id: "cast", label: "ČÁST PRVNÍ", level: 0 }),
        outlineItem({ id: "hlava", label: "HLAVA I", level: 1 }),
      ],
      "plain",
    );

    expect(ranged.map((item) => item.label)).toEqual(["ČÁST PRVNÍ", "HLAVA I"]);
  });

  test("carries the title through and states the range beside it", () => {
    const [cast] = withProvisionRanges(
      [
        outlineItem({
          id: "cast",
          label: "Část první",
          level: 0,
          title: "Obecná část",
        }),
        outlineItem({ id: "p", label: "§ 1", level: 1 }),
      ],
      "plain",
    );

    expect(cast?.title).toBe("Obecná část");
    expect(cast?.meta).toBe("§ 1");
  });
});

test("statute labels and ranges keep the raised letter while decision headings stay rendered", () => {
  const block: HeadingBlock = {
    ...heading({ anchorId: "par-5a", level: 2, lines: ["§ 5a"] }),
    inlines: [
      ...inlineText("§ 5"),
      { type: "superscript", children: inlineText("a") },
    ],
  };
  expect(provisionHeadingLine(block)).toEqual({ index: 0, text: "§ 5^a" });
  for (const numbering of ["plain", "raised"] as const) {
    const outline = statuteOutlineFromHeadings(
      [heading({ anchorId: "part", level: 1, lines: ["Part I"] }), block],
      numbering,
    );
    expect(outline.at(1)?.label).toBe("§ 5^a");
    expect(outline.at(0)?.meta).toBe("§ 5^a");
  }
  expect(decisionOutlineFromBlocks([block]).at(0)?.label).toBe("§ 5a");
});

test("an outline keeps a raised article number apart from the number it follows", () => {
  const block: HeadingBlock = {
    type: "heading",
    id: "arti_385_1",
    anchorId: "arti_385_1",
    level: 3,
    inlines: [
      { type: "text", text: "Art. 385" },
      { type: "superscript", children: [{ type: "text", text: "1" }] },
    ],
    plainText: "Art. 385^1",
  };

  expect(
    statuteOutlineFromHeadings([block], "raised").map(({ label }) => label),
  ).toEqual(["Art. 385¹"]);
});

test.each([
  ["Art. 22¹ ²⁾", "Art. 22¹"],
  ["Art. 54²⁾", "Art. 54"],
  ["Art. 54²", "Art. 54²"],
])("an outline shows the heading %s as %s, without its call", (text, label) => {
  const block: HeadingBlock = {
    type: "heading",
    id: "arti",
    anchorId: "arti",
    level: 3,
    inlines: [{ type: "text", text }],
    plainText: text,
  };

  expect(
    statuteOutlineFromHeadings([block], "raised").map((entry) => entry.label),
  ).toEqual([label]);
});

test("outline marks only known gaps with an ellipsis and leaves other signs intact", () => {
  const gapHeading: HeadingBlock = {
    type: "heading",
    id: "h-gap",
    anchorId: "par_1",
    level: 3,
    inlines: [{ type: "text", text: "§ 1 " }, textGapInline({ kind: "table" })],
    plainText: `§ 1 ${OBJECT_SIGN}`,
  };
  const imageHeading: HeadingBlock = {
    type: "heading",
    id: "h-img",
    anchorId: "par_2",
    level: 3,
    inlines: [{ type: "text", text: "§ 2 " }, IMAGE_PLACEHOLDER],
    plainText: `§ 2 ${OBJECT_SIGN}`,
  };

  expect(
    outlineFromHeadings([gapHeading, imageHeading]).map(({ label }) => label),
  ).toEqual(["§ 1 […]", `§ 2 ${OBJECT_SIGN}`]);
});

describe("the titles a decision prints as paragraphs", () => {
  const bold = (text: string): Inline => ({
    type: "bold",
    children: inlineText(text),
  });
  const italic = (text: string): Inline => ({
    type: "italic",
    children: inlineText(text),
  });
  const printed = (
    anchorId: string,
    inlines: Inline[],
    number?: number,
  ): Block => ({
    type: "paragraph",
    id: anchorId,
    anchorId,
    inlines,
    plainText: "",
    ...(number === undefined ? {} : { number }),
  });
  const reasons = heading({
    anchorId: "reasons",
    level: 2,
    lines: ["Reasons"],
  });
  const labels = (printedBlocks: Block[]) =>
    decisionOutlineFromBlocks(printedBlocks).map(({ label, level }) => [
      label,
      level,
    ]);

  test("an enumerated title nests under the heading it stands below", () => {
    expect(
      labels([
        heading({ anchorId: "title", level: 1, lines: ["Judgment"] }),
        reasons,
        printed("one", [bold("I. Course of the proceedings")]),
        printed("two", [
          bold("II. Merits"),
          ...inlineText(" "),
          ...inlineText("a) "),
          italic("Applicable law"),
        ]),
        printed("sub", [...inlineText("2.1"), italic(" The applicant")]),
      ]),
    ).toEqual([
      ["Judgment", 0],
      ["Reasons", 1],
      ["I. Course of the proceedings", 2],
      ["II. Merits", 2],
      ["2.1 The applicant", 3],
    ]);
  });

  test("a verdict, a numbered paragraph, a case number and a dated line are not titles", () => {
    expect(
      labels([
        reasons,
        printed("verdict", [bold("I. The judgment is set aside.")]),
        printed("plain", inlineText("II. The appeal in its remaining part")),
        printed("numbered", [bold("3. The applicant")], 3),
        printed("case-number", [bold("99 Cdo 1/2025-10")]),
        printed("dated", [bold("V Košiciach 23. apríla 2026")]),
        printed("date", [bold("23. April 2026")]),
        printed("long", [bold(`I. ${"Long title ".repeat(20)}end`)]),
      ]),
    ).toEqual([["Reasons", 0]]);
  });
});
