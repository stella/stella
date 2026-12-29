import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { AnalysisHeading } from "@stll/legal-ast/analysis";
import type { Block } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import type { ReaderOutline } from "@/components/legal-reader/reader-outline.logic";
import type { DecisionJudge } from "@/features/case-law/decision-judges";
import {
  decisionOutline,
  primaryDecisionOutline,
  withSeparateOpinion,
} from "@/features/case-law/decision-outline.logic";

const paragraph = (anchorId: string, role?: "dissent"): Block => ({
  anchorId,
  id: anchorId,
  inlines: [],
  plainText: anchorId,
  role,
  type: "paragraph",
});

const heading = (anchorId: string): Block => ({
  anchorId,
  id: anchorId,
  inlines: [{ type: "text", text: anchorId }],
  level: 2,
  plainText: anchorId,
  role: "section-heading",
  type: "heading",
});

const judge = (overrides: Partial<DecisionJudge>): DecisionJudge => ({
  judgeId: null,
  name: "Nováková Jana",
  portrait: null,
  role: "dissenting",
  ...overrides,
});

const AI = { label: "AI" };

const NO_ANALYSIS: ReaderOutline = { anchorById: new Map(), items: [] };

const place = (
  blocks: readonly Block[],
  judges: readonly DecisionJudge[],
  outline: ReaderOutline = NO_ANALYSIS,
) =>
  withSeparateOpinion({
    blocks,
    formatPortraitCredit: (source) => `Source: ${source}`,
    judges,
    opinionLabel: "Dissenting opinion",
    outline,
    portraitSrc: (path) => `https://api.test${path}`,
  });

const DISSENT = [
  paragraph("reasoning"),
  heading("opinion-title"),
  paragraph("opinion-text", "dissent"),
];

test("the outline omits headings, analysis and dissent anchors in further editions", () => {
  const { primary, tree } = primaryDecisionOutline(
    {
      version: 1,
      source: { system: "court", documentId: "24", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [heading("reasons"), paragraph("reasoning")],
      furtherEditions: [{ sourceRowId: "37", blocks: DISSENT.slice(1) }],
    },
    ["reasons", "opinion-text"].map((id) => ({
      id,
      label: id,
      startAnchorId: id,
      endAnchorId: id,
      category: "reasoning",
      annotations: [],
      children: [],
    })),
  );
  expect(primary.map(({ id }) => id)).toEqual(["reasons", "reasoning"]);
  expect(tree.map(({ id }) => id)).toEqual(["reasons"]);
  expect(place(primary, [judge({})])).toBe(NO_ANALYSIS);
});

describe("the separate opinion on the reader's rail", () => {
  test("adds a rail to a decision that has no analysis", () => {
    const { anchorById, items } = place(DISSENT, [judge({})]);

    expect(items.map((item) => item.label)).toEqual(["Nováková Jana"]);
    expect(anchorById.get(items[0]?.id ?? "")).toBe("opinion-title");
  });

  test("lands on the paragraph when no heading opens the opinion", () => {
    const blocks = [
      paragraph("reasoning"),
      paragraph("opinion-text", "dissent"),
    ];
    const { anchorById, items } = place(blocks, [judge({})]);

    expect(anchorById.get(items[0]?.id ?? "")).toBe("opinion-text");
  });

  test("draws the court's face, and initials where the roster has none", () => {
    const { items } = place(DISSENT, [
      judge({
        name: "Svatoň Jan",
        portrait: { attribution: "Court", url: "/v1/judges/1/portrait" },
      }),
      judge({ name: "Dvořák Petr" }),
    ]);

    expect(items[0]?.portraits).toEqual([
      { image: "https://api.test/v1/judges/1/portrait", name: "Svatoň Jan" },
      { image: null, name: "Dvořák Petr" },
    ]);
    expect(items[0]?.label).toBe("Svatoň Jan, Dvořák Petr");
  });

  test("credits each portrait source once, and none without a portrait", () => {
    const portrait = { attribution: "Court", url: "/v1/judges/1/portrait" };
    const withPhotos = place(DISSENT, [
      judge({ name: "Svatoň Jan", portrait }),
      judge({ name: "Dvořák Petr", portrait }),
    ]);
    const withoutPhotos = place(DISSENT, [judge({})]);

    expect(withPhotos.items[0]?.portraitCredit).toBe("Source: Court");
    expect(withoutPhotos.items[0]).not.toHaveProperty("portraitCredit");
  });

  test("names a judge once however many rows the read has for them", () => {
    const { items } = place(DISSENT, [judge({}), judge({})]);

    expect(items[0]?.portraits).toHaveLength(1);
  });

  test("keeps reading order among the analysis entries", () => {
    const outline: ReaderOutline = {
      anchorById: new Map([
        ["before", "reasoning"],
        ["after", "closing"],
      ]),
      items: [
        { id: "before", label: "Before", level: 0 },
        { id: "after", label: "After", level: 0 },
      ],
    };
    const { items } = place(
      [...DISSENT, paragraph("closing")],
      [judge({})],
      outline,
    );

    expect(items.map((item) => item.label)).toEqual([
      "Before",
      "Nováková Jana",
      "After",
    ]);
  });

  test("leaves the rail as it was without both the person and the place", () => {
    const onBench = [judge({ role: "rapporteur" })];

    expect(place(DISSENT, onBench)).toBe(NO_ANALYSIS);
    expect(place([paragraph("reasoning")], [judge({})])).toBe(NO_ANALYSIS);
  });
});

describe("the outline of a decision without AI notes", () => {
  test("its own headings carry it, nested and pointing at their blocks", () => {
    const headingBlock = (anchorId: string, level: 1 | 2, plainText: string) =>
      ({
        anchorId,
        id: anchorId,
        inlines: [{ type: "text", text: plainText }],
        level,
        plainText,
        type: "heading",
      }) satisfies Block;
    const { anchorById, items } = decisionOutline({
      ai: AI,
      tree: [],
      blocks: [
        paragraph("p-1"),
        headingBlock("h-1", 1, "Odůvodnění"),
        paragraph("p-2"),
        headingBlock("h-2", 2, "Dosavadní průběh řízení"),
      ],
    });

    expect(items.map(({ label, level }) => ({ label, level }))).toEqual([
      { label: "Odůvodnění", level: 0 },
      { label: "Dosavadní průběh řízení", level: 1 },
    ]);
    expect(items.map(({ id }) => anchorById.get(id))).toEqual(["h-1", "h-2"]);
  });

  test("a decision without headings has none", () => {
    expect(
      decisionOutline({ ai: AI, tree: [], blocks: [paragraph("p-1")] }).items,
    ).toEqual([]);
  });
});

describe("the contents of a decision with AI notes", () => {
  const written = (
    startAnchorId: string,
    label: string,
    children: AnalysisHeading[] = [],
  ): AnalysisHeading => ({
    annotations: [],
    category: "reasoning",
    children,
    endAnchorId: startAnchorId,
    id: `ai-${startAnchorId}`,
    label,
    startAnchorId,
  });
  const contents = (
    blocks: readonly Block[],
    tree: readonly AnalysisHeading[],
  ) =>
    decisionOutline({ ai: AI, blocks, tree }).items.map((item) => ({
      ai: item.ai !== undefined,
      label: item.label,
      level: item.level,
    }));

  test("keep the court's headings, and add AI ones only where it has none", () => {
    expect(
      contents(
        [
          paragraph("p-1"),
          heading("Reasons"),
          paragraph("p-2"),
          paragraph("p-3"),
          heading("Costs"),
          paragraph("p-4"),
        ],
        [
          written("p-1", "Facts"),
          written("Reasons", "Why the appeal failed"),
          written("p-3", "Standard of review"),
          written("p-4", "costs"),
        ],
      ),
    ).toEqual([
      { ai: true, label: "Facts", level: 0 },
      { ai: false, label: "Reasons", level: 0 },
      { ai: true, label: "Standard of review", level: 1 },
      { ai: false, label: "Costs", level: 0 },
    ]);
  });

  test("an analysis without headings leaves the court's in place", () => {
    expect(contents([heading("Reasons")], [])).toEqual([
      { ai: false, label: "Reasons", level: 0 },
    ]);
  });

  test("a decision without headings keeps the nesting of the notes", () => {
    expect(
      contents(
        [paragraph("p-1"), paragraph("p-2")],
        [written("p-1", "Facts", [written("p-2", "The contract")])],
      ),
    ).toEqual([
      { ai: true, label: "Facts", level: 0 },
      { ai: true, label: "The contract", level: 1 },
    ]);
  });

  test("every printed heading stays unmarked, every other entry is marked", async () => {
    const anchors = Array.from({ length: 12 }, (_, index) => `b-${index}`);
    await assertProperty(
      "every printed heading stays unmarked, every other entry is marked",
      fc.property(
        fc.array(fc.boolean(), {
          maxLength: anchors.length,
          minLength: anchors.length,
        }),
        fc.subarray(anchors),
        (printed, sections) => {
          const blocks = anchors.map((anchorId, index) =>
            printed[index] === true ? heading(anchorId) : paragraph(anchorId),
          );
          const { items } = decisionOutline({
            ai: AI,
            blocks,
            tree: sections.map((anchorId) => written(anchorId, "Written")),
          });
          const own = blocks.filter(({ type }) => type === "heading");
          expect(
            items.filter(({ ai }) => ai === undefined).map(({ id }) => id),
          ).toEqual(own.map(({ anchorId }) => anchorId));
          expect(
            items.filter(({ ai }) => ai !== undefined).map(({ id }) => id),
          ).toEqual(
            sections.filter(
              (id) => !own.some(({ anchorId }) => anchorId === id),
            ),
          );
        },
      ),
    );
  });
});
