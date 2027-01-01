import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { statuteOutlineFromHeadings } from "@stll/decision-reader/reader-outline";
import { plainTextOf, projectPlainText } from "@stll/legal-ast/document-ast";
import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { appliedAnchorsOn } from "@stll/legal-ast/provision-wording";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { compareStatuteBlocks } from "@stll/legal-ast/statute-compare";
import { assertProperty } from "@stll/property-testing";

import { readerBreadcrumbPaths } from "@/components/legal-reader/reader-breadcrumb-paths";
import {
  actCompareSide,
  provisionCompareSide,
} from "@/features/statutes/statute-compare";
import type { CompareSideState } from "@/features/statutes/statute-compare";
import { statuteComparisonAdapter } from "@/features/statutes/statute-comparison-adapter";
import { prepareStatuteReader } from "@/features/statutes/statute-reader-blocks";

/** A number the publisher prints raised, lowered or as a note behind another. */
const attachedNumber = fc.oneof(
  fc.integer({ min: 1, max: 999 }).map(String),
  fc.integer({ min: 1, max: 99 }).map((decimals) => `0,${String(decimals)}`),
);
const text = (value: string): Inline => ({ type: "text", text: value });
const ATTACHED = {
  raised: (value: string): Inline => ({
    type: "superscript",
    children: [text(value)],
  }),
  lowered: (value: string): Inline => ({
    type: "subscript",
    children: [text(value)],
  }),
  note: (value: string): Inline => ({
    type: "superscript",
    role: "note-mark",
    children: [text(value)],
  }),
  linkedNote: (value: string): Inline => ({
    type: "link",
    href: `#note-${value}`,
    children: [{ type: "superscript", children: [text(value)] }],
  }),
} as const;
const STORED = {
  projected: (inlines: readonly Inline[]) => projectPlainText(inlines),
  // Rows stored before the loader recorded powers and indices.
  touching: plainTextOf,
} as const;

const numberPair = fc.record({
  base: fc.integer({ min: 1, max: 9999 }).map(String),
  attached: attachedNumber,
  place: fc.constantFrom("raised", "lowered", "note", "linkedNote"),
  stored: fc.constantFrom("projected", "touching"),
});
type NumberPair = typeof numberPair extends fc.Arbitrary<infer T> ? T : never;

const MARKER = "hodnota";
const runWith = (
  before: string,
  { attached, base, place, stored }: NumberPair,
  after = "",
) => {
  const inlines = [
    text(`${before}${MARKER} ${base}`),
    ATTACHED[place](attached),
    ...(after === "" ? [] : [text(after)]),
  ];
  return { inlines, plainText: STORED[stored](inlines) };
};
const expectApart = (
  served: string | undefined,
  { attached, base }: NumberPair,
) => {
  expect(served).toMatch(
    new RegExp(`${MARKER} ${base}[^\\d.,]{1,2}${attached}(?!\\d)`, "u"),
  );
};

const section = (pair: NumberPair): Block => ({
  type: "heading",
  id: "par_5",
  anchorId: "par_5",
  // As high as the act's title, which would otherwise be its container.
  level: 1,
  ...runWith("§ 5\n", pair),
});
const wording = (pair: NumberPair): Block => ({
  type: "paragraph",
  id: "par_5-odst_1",
  anchorId: "par_5-odst_1",
  ...runWith("Platí ", pair, " jednotek."),
});
const readyBlocks = (side: CompareSideState): readonly Block[] =>
  side.type === "ready" ? side.blocks : panic("Expected a side to compare");

test("a law's path and outline keep two numbers apart", async () => {
  await assertProperty(
    "a law's path and outline keep two numbers apart",
    fc.property(numberPair, (pair) => {
      const blocks = [section(pair), wording(pair)];
      const { headings, paths } = readerBreadcrumbPaths(blocks, "law");
      expectApart(headings.at(0)?.title, pair);
      expectApart(paths.get("par_5-odst_1")?.at(0)?.title, pair);
      expectApart(
        statuteOutlineFromHeadings(blocks, "plain").at(0)?.title,
        pair,
      );
    }),
  );
});

test("a comparison of acts and of provisions keeps two numbers apart", async () => {
  await assertProperty(
    "a comparison of acts and of provisions keeps two numbers apart",
    fc.property(numberPair, (pair) => {
      const blocks = [section(pair), wording(pair)];
      const sides = [
        actCompareSide({ blocks, statuteTitle: "1/2020 Sb., o měrách" }),
        provisionCompareSide({
          blocks,
          provision: appliedAnchorsOn(
            { blocks: [], scheme: E_SBIRKA_ANCHORS },
            "2026-01-01",
          )("par_5"),
          scheme: E_SBIRKA_ANCHORS,
        }),
      ];
      for (const side of sides) {
        const rows = compareStatuteBlocks({
          older: [],
          newer: readyBlocks(side),
          adapter: statuteComparisonAdapter,
        }).unwrap();
        expect(rows).toHaveLength(2);
        for (const { after } of rows) {
          expectApart(after?.segments.map((part) => part.text).join(""), pair);
        }
      }
    }),
  );
});

test("an act's introduction keeps two numbers apart", async () => {
  await assertProperty(
    "an act's introduction keeps two numbers apart",
    fc.property(numberPair, numberPair, (title, issuer) => {
      const { masthead } = prepareStatuteReader({
        statuteTitle: "67/2013 Sb., o měrách",
        blocks: [
          {
            type: "heading",
            id: "instrument",
            anchorId: "instrument",
            level: 1,
            role: "decision-title",
            inlines: [text("67 VYHLÁŠKA ze dne 19. února 2013")],
            plainText: "67 VYHLÁŠKA ze dne 19. února 2013",
          },
          {
            type: "paragraph",
            id: "issuer",
            anchorId: "issuer",
            ...runWith("Úřad ", issuer),
          },
          {
            type: "heading",
            id: "title",
            anchorId: "title",
            level: 1,
            role: "decision-title",
            ...runWith("o ", title),
          },
          section(title),
        ],
      });
      expectApart(masthead?.title, title);
      expectApart(masthead?.issuer ?? undefined, issuer);
    }),
  );
});
