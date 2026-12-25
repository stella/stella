import { describe, expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { DEFINED_TERM_GENERIC_PROVISIONS } from "@/api/lib/legal-search/legislation-provision-vocabulary";
import { statuteTermFields } from "@/api/lib/legal-search/statute-defined-terms";

const heading = (anchorId: string, level: 1 | 2 | 3, text: string): Block => ({
  anchorId,
  id: anchorId,
  inlines: [{ type: "text", text }],
  level,
  plainText: text,
  type: "heading",
});

const paragraph = (anchorId: string, text: string): Block => ({
  anchorId,
  id: anchorId,
  inlines: [{ type: "text", text }],
  plainText: text,
  type: "paragraph",
});

/** A provision read's own wording, as `readProvision` joins it. */
const provisionText = (blocks: readonly Block[], anchor: string): string => {
  const start = blocks.findIndex((block) => block.anchorId === anchor);
  const opening = blocks[start];
  if (opening?.type !== "heading") {
    throw new Error(`No heading ${anchor}`);
  }
  const end = blocks.findIndex(
    (block, index) =>
      index > start && block.type === "heading" && block.level <= opening.level,
  );
  return blocks
    .slice(start, end === -1 ? blocks.length : end)
    .map((block) => block.plainText.trim())
    .join("\n");
};

const read = (blocks: readonly Block[], anchor: string, language = "cs") =>
  statuteTermFields({
    blocks,
    language,
    provisionAnchor: anchor,
    text: provisionText(blocks, anchor),
  });

const GENERAL = "ČÁST PRVNÍ\nOBECNÁ USTANOVENÍ";
const COMPANIES = "ČÁST DRUHÁ\nOBCHODNÍ SPOLEČNOSTI";
const LIMITED = "HLAVA I\nSPOLEČNOST S RUČENÍM OMEZENÝM";
const JOINT = "HLAVA II\nAKCIOVÁ SPOLEČNOST";

// A business corporations act in miniature: hereinafter and means-clause
// definitions in its general part, a title-scoped definition, and uses in
// two titles of its second part.
const genericUses = Array.from(
  { length: DEFINED_TERM_GENERIC_PROVISIONS + 1 },
  (_, index) => [
    heading(`par_${String(100 + index)}`, 3, `§ ${String(100 + index)}`),
    paragraph(
      `par_${String(100 + index)}-odst_1`,
      "Zápis do rejstříku provede soud.",
    ),
  ],
).flat();

const czechAct: Block[] = [
  heading("cast_1", 1, GENERAL),
  heading("par_1", 3, "§ 1"),
  paragraph(
    "par_1-odst_1",
    "(1) Tento zákon upravuje poměry obchodních společností a družstva (dále jen „obchodní korporace“).",
  ),
  paragraph(
    "par_1-odst_2",
    "(2) Osoby se zapisují do veřejného rejstříku (dále jen „rejstřík“).",
  ),
  heading("par_2", 3, "§ 2"),
  paragraph("par_2-odst_1", "(1) Pro účely tohoto zákona se rozumí"),
  paragraph(
    "par_2-odst_1-pism_a",
    "a) podnikatelem osoba, která samostatně vykonává činnost,",
  ),
  paragraph(
    "par_2-odst_1-pism_b",
    "b) koncernem seskupení ovládající a ovládaných osob.",
  ),
  heading("cast_2", 1, COMPANIES),
  heading("hlava_1", 2, LIMITED),
  heading("par_10", 3, "§ 10"),
  paragraph(
    "par_10-odst_1",
    "(1) Pro účely této hlavy se valnou hromadou rozumí shromáždění společníků.",
  ),
  heading("par_11", 3, "§ 11"),
  paragraph(
    "par_11-odst_1",
    "(1) Valná hromada rozhoduje o věcech obchodních korporací podle rejstříku.",
  ),
  heading("hlava_2", 2, JOINT),
  heading("par_20", 3, "§ 20"),
  paragraph(
    "par_20-odst_1",
    "(1) Obchodní korporaci, která je podnikatelem, řídí valná hromada; zápis do rejstříku navrhuje představenstvo.",
  ),
  ...genericUses,
];

describe("statuteTermFields", () => {
  test("a hereinafter definition lists its inflected uses grouped by title", () => {
    expect(read(czechAct, "par_1")).toEqual({
      definesTerms: [
        {
          term: "obchodní korporace",
          scope: "act",
          usedIn: [
            { headingPath: [COMPANIES, LIMITED], anchors: ["par_11"] },
            { headingPath: [COMPANIES, JOINT], anchors: ["par_20"] },
          ],
          usedInTotal: 2,
        },
        // Used in more provisions than a list places: counted only.
        {
          term: "rejstřík",
          scope: "act",
          usedInTotal: DEFINED_TERM_GENERIC_PROVISIONS + 3,
        },
      ],
    });
  });

  test("lettered means-clause items each define their instrumental term", () => {
    expect(read(czechAct, "par_2")).toEqual({
      definesTerms: [
        {
          term: "podnikatelem",
          scope: "act",
          usedIn: [{ headingPath: [COMPANIES, JOINT], anchors: ["par_20"] }],
          usedInTotal: 1,
        },
        { term: "koncernem", scope: "act", usedInTotal: 0 },
      ],
    });
  });

  test("a title-scoped definition counts uses inside that title only", () => {
    expect(read(czechAct, "par_10")).toEqual({
      definesTerms: [
        {
          term: "valnou hromadou",
          scope: "local",
          usedIn: [{ headingPath: [COMPANIES, LIMITED], anchors: ["par_11"] }],
          usedInTotal: 1,
        },
      ],
    });
    // The other title's general meeting is not the one defined there.
    expect(read(czechAct, "par_20").usesTerms).toEqual([
      { term: "obchodní korporace", definedIn: "par_1-odst_1" },
      { term: "podnikatelem", definedIn: "par_2-odst_1-pism_a" },
      { term: "rejstřík", definedIn: "par_1-odst_2" },
    ]);
  });

  test("a subdivision read defines only what its own wording defines", () => {
    expect(
      statuteTermFields({
        blocks: czechAct,
        language: "cs",
        provisionAnchor: "par_2",
        text: "a) podnikatelem osoba, která samostatně vykonává činnost,",
      }).definesTerms?.map(({ term }) => term),
    ).toEqual(["podnikatelem"]);
  });

  test("a provision carries only the term fields that apply to it", () => {
    expect(read(czechAct, "par_100")).toEqual({
      usesTerms: [{ term: "rejstřík", definedIn: "par_1-odst_2" }],
    });
    expect(
      read(
        [heading("par_1", 3, "§ 1"), paragraph("par_1-odst_1", "Text.")],
        "par_1",
      ),
    ).toEqual({});
  });

  test("a language without a grammar answers nothing", () => {
    expect(read(czechAct, "par_1", "de")).toEqual({});
  });

  test("Slovak hereinafter and means clauses read the same way", () => {
    const slovakAct: Block[] = [
      heading("cast-1", 1, "PRVÁ ČASŤ\nVŠEOBECNÉ USTANOVENIA"),
      heading("paragraf-1", 3, "§ 1"),
      paragraph(
        "paragraf-1.odsek-1",
        "(1) Tento zákon upravuje vzťahy pri uzatváraní zmlúv o dielo (ďalej len „zmluva o dielo“).",
      ),
      paragraph("paragraf-1.odsek-2", "(2) Na účely tohto zákona sa rozumie"),
      paragraph(
        "paragraf-1.odsek-2.pismeno-a",
        "a) zhotoviteľom osoba, ktorá vykonáva dielo,",
      ),
      heading("cast-2", 1, "DRUHÁ ČASŤ\nOSOBITNÉ USTANOVENIA"),
      heading("paragraf-5", 3, "§ 5"),
      paragraph(
        "paragraf-5.odsek-1",
        "(1) Zhotoviteľ je povinný vykonať dielo podľa zmluvy o dielo.",
      ),
    ];
    expect(read(slovakAct, "paragraf-1", "sk")).toEqual({
      definesTerms: [
        {
          term: "zmluva o dielo",
          scope: "act",
          usedIn: [
            {
              headingPath: ["DRUHÁ ČASŤ\nOSOBITNÉ USTANOVENIA"],
              anchors: ["paragraf-5"],
            },
          ],
          usedInTotal: 1,
        },
        {
          term: "zhotoviteľom",
          scope: "act",
          usedIn: [
            {
              headingPath: ["DRUHÁ ČASŤ\nOSOBITNÉ USTANOVENIA"],
              anchors: ["paragraf-5"],
            },
          ],
          usedInTotal: 1,
        },
      ],
    });
    expect(read(slovakAct, "paragraf-5", "sk").usesTerms).toEqual([
      { term: "zhotoviteľom", definedIn: "paragraf-1.odsek-2.pismeno-a" },
      { term: "zmluva o dielo", definedIn: "paragraf-1.odsek-1" },
    ]);
  });
});

test("a term that lacks some of its words is not named", () => {
  const blocks: Block[] = [
    heading("par_1", 3, "§ 1"),
    {
      anchorId: "par_1-odst_1",
      id: "par_1-odst_1",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Poplatek podle " },
        textGapInline({ kind: "picture" }),
        {
          type: "text",
          text: " (dále jen „poplatek“) a sazba (dále jen „sazba ",
        },
        textGapInline({ kind: "picture" }),
        { type: "text", text: "“)." },
      ],
      plainText: `Poplatek podle ${OBJECT_SIGN} (dále jen „poplatek“) a sazba (dále jen „sazba ${OBJECT_SIGN}“).`,
    },
  ];

  expect(read(blocks, "par_1").definesTerms?.map(({ term }) => term)).toEqual([
    "poplatek",
  ]);
});

test("a lettered term is not named by the words before a gap", () => {
  const blocks: Block[] = [
    heading("par_1", 3, "§ 1"),
    paragraph("par_1-odst_1", "Pro účely tohoto zákona se rozumí"),
    {
      anchorId: "par_1-pism_a",
      id: "par_1-pism_a",
      type: "paragraph",
      inlines: [
        { type: "text", text: "a) obchodním " },
        textGapInline({ kind: "picture" }),
        { type: "text", text: " zařízením provozovna," },
      ],
      plainText: `a) obchodním ${OBJECT_SIGN} zařízením provozovna,`,
    },
    paragraph("par_1-pism_b", "b) obchodním závodem soubor věcí."),
  ];

  expect(read(blocks, "par_1").definesTerms?.map(({ term }) => term)).toEqual([
    "obchodním závodem",
  ]);
});

test("a term holding a non-gap sign (image inline or literal sign) stays named", () => {
  const blocks: Block[] = [
    heading("par_1", 3, "§ 1"),
    {
      anchorId: "par_1-odst_1",
      id: "par_1-odst_1",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Sazba (dále jen „sazba " },
        IMAGE_PLACEHOLDER,
        { type: "text", text: "“) a cena (dále jen „cena " },
        { type: "text", text: OBJECT_SIGN },
        { type: "text", text: "“)." },
      ],
      plainText: `Sazba (dále jen „sazba ${OBJECT_SIGN}“) a cena (dále jen „cena ${OBJECT_SIGN}“).`,
    },
    paragraph("par_1-odst_2", "Pro účely tohoto zákona se rozumí"),
    {
      anchorId: "par_1-pism_a",
      id: "par_1-pism_a",
      type: "paragraph",
      inlines: [
        { type: "text", text: "a) obchodním " },
        IMAGE_PLACEHOLDER,
        { type: "text", text: " zařízením provozovna," },
      ],
      plainText: `a) obchodním ${OBJECT_SIGN} zařízením provozovna,`,
    },
  ];

  expect(read(blocks, "par_1").definesTerms?.map(({ term }) => term)).toEqual([
    `sazba ${OBJECT_SIGN}`,
    `cena ${OBJECT_SIGN}`,
    "obchodním",
  ]);
});
