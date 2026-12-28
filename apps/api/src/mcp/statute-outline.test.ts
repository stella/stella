import { describe, expect, test } from "bun:test";

import type { Block, HeadingLevel } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { buildStatuteOutline } from "@/api/mcp/statute-outline";

const heading = (
  anchorId: string,
  level: HeadingLevel,
  text: string,
): Block => ({
  id: anchorId,
  anchorId,
  type: "heading",
  level,
  inlines: [{ type: "text", text }],
  plainText: text,
});

const body = (anchorId: string): Block => ({
  id: anchorId,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text: "(1) Text." }],
  plainText: "(1) Text.",
});

/**
 * A code shaped like e-Sbírka's: parts (level 1) holding titles (level 2)
 * holding sections (level 4), each section with one paragraph.
 */
const syntheticCode = ({
  parts,
  titlesPerPart,
  sectionsPerTitle,
}: {
  parts: number;
  titlesPerPart: number;
  sectionsPerTitle: number;
}): Block[] => {
  const blocks: Block[] = [];
  let section = 0;
  for (let part = 1; part <= parts; part += 1) {
    blocks.push(heading(`cast_${String(part)}`, 1, `ČÁST ${String(part)}`));
    for (let title = 1; title <= titlesPerPart; title += 1) {
      blocks.push(
        heading(
          `cast_${String(part)}-hlava_${String(title)}`,
          2,
          `HLAVA ${String(title)}`,
        ),
      );
      for (let index = 0; index < sectionsPerTitle; index += 1) {
        section += 1;
        blocks.push(
          heading(`par_${String(section)}`, 4, `§ ${String(section)}`),
          body(`par_${String(section)}-odst_1`),
        );
      }
    }
  }
  return blocks;
};

const anchorsOf = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) => (block.type === "heading" ? [block.anchorId] : []));

describe("buildStatuteOutline", () => {
  test("a title with a known gap says so, and a bare sign without a gap node stays unchanged", () => {
    const gapHeading: Block = {
      id: "par_1",
      anchorId: "par_1",
      type: "heading",
      level: 4,
      inlines: [
        { type: "text", text: "§ 1 Rate " },
        textGapInline({ kind: "table" }),
      ],
      plainText: `§ 1 Rate ${OBJECT_SIGN}`,
    };
    const { outline } = buildStatuteOutline(
      [gapHeading, heading("par_2", 4, `§ 2 Figure ${OBJECT_SIGN}`)],
      E_SBIRKA_ANCHORS,
      50,
    );
    expect(outline.map(({ text }) => text)).toEqual([
      "§ 1 Rate [stella: text missing here (table), see source_url]",
      `§ 2 Figure ${OBJECT_SIGN}`,
    ]);
  });

  test("an outline within the bound is every heading, nothing omitted", () => {
    const blocks = syntheticCode({
      parts: 1,
      titlesPerPart: 2,
      sectionsPerTitle: 3,
    });
    const { outline, outlineOmitted } = buildStatuteOutline(
      blocks,
      E_SBIRKA_ANCHORS,
      50,
    );
    expect(outline.map(({ anchorId }) => anchorId)).toEqual(anchorsOf(blocks));
    expect(outlineOmitted).toBeNull();
  });

  test("a long code keeps every part and title, in document order, and counts the sections it left out", () => {
    // 4 parts × 5 titles = 24 divisions; 4 × 5 × 30 = 600 sections.
    const blocks = syntheticCode({
      parts: 4,
      titlesPerPart: 5,
      sectionsPerTitle: 30,
    });
    const max = 100;
    const { outline, outlineOmitted } = buildStatuteOutline(
      blocks,
      E_SBIRKA_ANCHORS,
      max,
    );
    const anchors = outline.map(({ anchorId }) => anchorId);
    expect(anchors).toHaveLength(max);
    const divisions = anchorsOf(blocks).filter(
      (anchor) => !anchor.startsWith("par_"),
    );
    expect(divisions).toHaveLength(24);
    for (const division of divisions) {
      expect(anchors).toContain(division);
    }
    // The last part's titles survive though they sit past the 500th section.
    expect(anchors).toContain("cast_4-hlava_5");
    // Document order is kept.
    const order = anchorsOf(blocks);
    expect(anchors).toEqual(order.filter((anchor) => anchors.includes(anchor)));
    expect(outlineOmitted).toEqual({ divisions: 0, provisions: 600 - 76 });
  });

  test("divisions past the bound keep the shallowest levels first", () => {
    const blocks = syntheticCode({
      parts: 3,
      titlesPerPart: 4,
      sectionsPerTitle: 1,
    });
    // 3 parts + 12 titles = 15 divisions; the bound holds the parts and 2 titles.
    const { outline, outlineOmitted } = buildStatuteOutline(
      blocks,
      E_SBIRKA_ANCHORS,
      5,
    );
    expect(outline.map(({ anchorId }) => anchorId)).toEqual([
      "cast_1",
      "cast_1-hlava_1",
      "cast_1-hlava_2",
      "cast_2",
      "cast_3",
    ]);
    expect(outlineOmitted).toEqual({ divisions: 10, provisions: 12 });
  });

  test("annexes are kept beside the divisions, up to half the bound", () => {
    const blocks = [
      ...syntheticCode({ parts: 2, titlesPerPart: 2, sectionsPerTitle: 20 }),
      heading("pril_1", 1, "Příloha č. 1"),
      heading("pril_2", 1, "Příloha č. 2"),
    ];
    const { outline, outlineOmitted } = buildStatuteOutline(
      blocks,
      E_SBIRKA_ANCHORS,
      20,
    );
    const anchors = outline.map(({ anchorId }) => anchorId);
    expect(anchors).toHaveLength(20);
    expect(anchors.slice(-2)).toEqual(["pril_1", "pril_2"]);
    expect(anchors).toContain("cast_2-hlava_2");
    // 6 divisions and 2 annexes leave 12 of the 80 sections.
    expect(outlineOmitted).toEqual({ divisions: 0, provisions: 68 });
  });

  test("divisions take the bound before annexes do", () => {
    const blocks = [
      ...syntheticCode({ parts: 3, titlesPerPart: 4, sectionsPerTitle: 2 }),
      ...Array.from({ length: 10 }, (_, index) =>
        heading(
          `pril_${String(index + 1)}`,
          1,
          `Příloha č. ${String(index + 1)}`,
        ),
      ),
    ];
    // 15 divisions fit within 20, so annexes get the 5 slots left over.
    const { outline, outlineOmitted } = buildStatuteOutline(
      blocks,
      E_SBIRKA_ANCHORS,
      20,
    );
    const anchors = outline.map(({ anchorId }) => anchorId);
    expect(anchors).toHaveLength(20);
    expect(anchors.slice(-5)).toEqual([
      "pril_1",
      "pril_2",
      "pril_3",
      "pril_4",
      "pril_5",
    ]);
    expect(outlineOmitted).toEqual({ divisions: 0, provisions: 29 });
  });
});
