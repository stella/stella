import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { settledAnchor } from "./applied-anchor.js";
import type { Block } from "./document-ast.js";
import {
  section5Filed,
  section5Text,
  section5Unfiled,
} from "./fixtures/cz-435-2004-section-5.js";
import {
  section9Blocks,
  section9Closing,
} from "./fixtures/hu-mk-2026-493-section-9.js";
import { section15LetterBPoint1Blocks } from "./fixtures/sk-595-2003-section-15.js";
import {
  blocksNestedUnder,
  enclosingHeadingAnchor,
  governingWording,
  provisionBlocks,
  provisionHeadingAnchor,
  provisionHeadingChain,
  provisionPreviewBlocks,
} from "./provision-preview.js";
import {
  E_SBIRKA_ANCHORS,
  MAGYAR_KOZLONY_ANCHORS,
  SLOV_LEX_ANCHORS,
  statuteAnchorNesting,
  US_CODE_ANCHORS,
  wholeStatuteAnchors,
} from "./statute-anchor-scheme.js";
import type { StatuteAnchorScheme } from "./statute-anchor-scheme.js";

const heading = (
  id: string,
  anchorId: string,
  level: 1 | 2 | 3 | 4 | 5 | 6,
): Block => ({
  anchorId,
  id,
  inlines: [{ text: anchorId, type: "text" }],
  level,
  plainText: anchorId,
  type: "heading",
});

const paragraph = (id: string, anchorId: string, text: string): Block => ({
  anchorId,
  id,
  inlines: [{ text, type: "text" }],
  plainText: text,
  type: "paragraph",
});

const readIn = (scheme: StatuteAnchorScheme) => (blocks: readonly Block[]) => ({
  blocks,
  scheme,
});
const czech = readIn(E_SBIRKA_ANCHORS);
const slovak = readIn(SLOV_LEX_ANCHORS);
const hungarian = readIn(MAGYAR_KOZLONY_ANCHORS);
const us = readIn(US_CODE_ANCHORS);

const blocks: Block[] = [
  heading("h1", "par_1", 2),
  paragraph("p1", "par_1-odst_1", "First paragraph"),
  paragraph("p2", "par_1-odst_1-pism_a", "Cited letter"),
  heading("h2", "par_1-detail", 3),
  paragraph("p3", "par_1-detail-odst_1", "Nested detail"),
  heading("h3", "par_2", 2),
  paragraph("p4", "par_2-odst_1", "Next provision"),
];

describe("provisionPreviewBlocks", () => {
  test("shows only an exactly cited subdivision", () => {
    expect(
      provisionPreviewBlocks(czech(blocks), {
        provisionAnchorId: settledAnchor("par_1"),
        citedAnchorId: settledAnchor("par_1-odst_1-pism_a"),
      }),
    ).toEqual(blocks.slice(2, 3));
  });

  test("shows the provision body for a provision-level citation", () => {
    expect(
      provisionPreviewBlocks(czech(blocks), {
        provisionAnchorId: settledAnchor("par_1"),
        citedAnchorId: undefined,
      }),
    ).toEqual(blocks.slice(1, 5));
  });

  test("keeps the body owned by a cited nested heading", () => {
    expect(
      provisionPreviewBlocks(czech(blocks), {
        provisionAnchorId: settledAnchor("par_1"),
        citedAnchorId: settledAnchor("par_1-detail"),
      }),
    ).toEqual(blocks.slice(3, 5));
  });

  test("has no wording for an anchor the document does not carry", () => {
    expect(
      provisionPreviewBlocks(czech(blocks), {
        provisionAnchorId: settledAnchor("par_9"),
        citedAnchorId: undefined,
      }),
    ).toBeNull();
  });
});

describe("provisionPreviewBlocks over subdivisions", () => {
  // Statute subdivisions are flat paragraphs whose nesting lives in the
  // anchor path, as the corpus stores them.
  const subdivided: Block[] = [
    heading("h", "par_898", 4),
    paragraph("b1", "par_898-odst_1", "(1) First paragraph"),
    paragraph("b2", "par_898-odst_2", "(2) Second paragraph"),
    paragraph("b3", "par_898-odst_2-pism_a", "a) first letter"),
    paragraph("b4", "par_898-odst_2-pism_d", "d) fourth letter"),
    paragraph("b5", "par_898-odst_2-pism_d-bod_1", "1. first point"),
    paragraph("b6", "par_898-odst_2-pism_d-bod_2", "2. second point"),
    paragraph("b7", "par_898-odst_2-pism_e", "e) fifth letter"),
    paragraph("b8", "par_898-odst_20", "(20) A paragraph sharing the prefix"),
    paragraph("b9", "par_898-odst_3", "(3) Third paragraph"),
  ];

  const idsFor = (citedAnchorId: string): string[] | null =>
    provisionPreviewBlocks(czech(subdivided), {
      provisionAnchorId: settledAnchor("par_898"),
      citedAnchorId: settledAnchor(citedAnchorId),
    })?.map(({ id }) => id) ?? null;

  test("a cited paragraph keeps its letters and their points", () => {
    expect(idsFor("par_898-odst_2")).toEqual([
      "b2",
      "b3",
      "b4",
      "b5",
      "b6",
      "b7",
    ]);
  });

  test("a cited letter keeps its points", () => {
    expect(idsFor("par_898-odst_2-pism_d")).toEqual(["b4", "b5", "b6"]);
  });

  test("a cited point is shown alone", () => {
    expect(idsFor("par_898-odst_2-pism_d-bod_1")).toEqual(["b5"]);
  });

  test("a cited paragraph does not reach the next paragraph", () => {
    expect(idsFor("par_898-odst_2")).not.toContain("b8");
    expect(idsFor("par_898-odst_2")).not.toContain("b9");
  });

  test("a paragraph does not own one whose number merely extends it", () => {
    expect(idsFor("par_898-odst_20")).toEqual(["b8"]);
  });
});

describe("unnumbered wording of a paragraph", () => {
  // § 185 and § 205 of the Czech Criminal Code, as e-Sbírka files them: the
  // wording after `(1)` and after its last letter sits under bare `frag_`
  // anchors, outside the paragraph's path.
  const section185: Block[] = [
    heading("h", "par_185", 4),
    paragraph("p1", "par_185-odst_1", "(1) Kdo s jiným proti jeho vůli,"),
    paragraph("f1", "frag_149950285", "kdo jiného donutí, nebo"),
    paragraph("f2", "frag_149950287", "kdo zneužije jeho bezbrannosti,"),
    paragraph("f3", "frag_149950289", "bude potrestán odnětím svobody."),
    paragraph("p2", "par_185-odst_2", "(2) Odnětím svobody bude potrestán,"),
    paragraph("a", "par_185-odst_2-pism_a", "a) na dítěti,"),
    paragraph("p3", "par_185-odst_3", "(3) Příprava je trestná."),
  ];
  const section205: Block[] = [
    heading("h", "par_205", 4),
    paragraph("p1", "par_205-odst_1", "(1) Kdo si přisvojí cizí věc, a"),
    paragraph("a", "par_205-odst_1-pism_a", "a) způsobí škodu,"),
    paragraph("b", "par_205-odst_1-pism_b", "b) čin spáchá vloupáním,"),
    paragraph("f", "frag_7275235", "bude potrestán odnětím svobody."),
    paragraph("p2", "par_205-odst_2", "(2) Příprava je trestná."),
  ];
  const idsOf = (statute: Block[], citedAnchorId: string) =>
    provisionPreviewBlocks(czech(statute), {
      provisionAnchorId: settledAnchor(
        statute.at(0)?.anchorId ?? panic("No heading"),
      ),
      citedAnchorId: settledAnchor(citedAnchorId),
    })?.map(({ id }) => id);

  test("a cited paragraph runs up to the next paragraph", () => {
    expect(idsOf(section185, "par_185-odst_1")).toEqual([
      "p1",
      "f1",
      "f2",
      "f3",
    ]);
  });

  test("a cited paragraph keeps the closing line after its letters", () => {
    expect(idsOf(section205, "par_205-odst_1")).toEqual(["p1", "a", "b", "f"]);
  });

  test("a cited letter leaves the paragraph's closing line out", () => {
    expect(idsOf(section205, "par_205-odst_1-pism_b")).toEqual(["b"]);
  });

  test("the last paragraph ends with the provision", () => {
    expect(idsOf(section185, "par_185-odst_3")).toEqual(["p3"]);
  });

  test("cited unnumbered wording is shown alone", () => {
    expect(idsOf(section185, "frag_149950285")).toEqual(["f1"]);
  });

  test("Slov-Lex states the same ownership in the path", () => {
    const section212: Block[] = [
      heading("h", "paragraf-212", 4),
      paragraph("p1", "paragraf-212.odsek-1", "(1) Kto si prisvojí vec a"),
      paragraph("a", "paragraf-212.odsek-1.pismeno-a", "a) spôsobí škodu,"),
      paragraph("t", "paragraf-212.odsek-1.text2", "potrestá sa odňatím."),
      paragraph("p2", "paragraf-212.odsek-2", "(2) Príprava je trestná."),
    ];
    const slovakIds = (citedAnchorId: string) =>
      provisionPreviewBlocks(slovak(section212), {
        provisionAnchorId: settledAnchor("paragraf-212"),
        citedAnchorId: settledAnchor(citedAnchorId),
      })?.map(({ id }) => id);
    expect(slovakIds("paragraf-212.odsek-1")).toEqual(["p1", "a", "t"]);
    expect(slovakIds("paragraf-212.odsek-1.pismeno-a")).toEqual(["a"]);
  });

  test("a publisher without unnumbered anchors keeps the old stop", () => {
    const blocksOf = [
      paragraph("p1", "paragraf-1.odsek-1", "(1) Text"),
      paragraph("x", "frag_1", "Text filed elsewhere"),
    ];
    const cited = blocksOf.at(0) ?? panic("No cited block");
    expect(blocksNestedUnder(slovak(blocksOf), cited)).toEqual([cited]);
    expect(blocksNestedUnder(us(blocksOf), cited)).toEqual([cited]);
  });
});

describe("provisionBlocks", () => {
  test("keeps the heading and every block it owns", () => {
    expect(provisionBlocks(czech(blocks), settledAnchor("par_1"))).toEqual(
      blocks.slice(0, 5),
    );
  });
});

describe("provisionHeadingAnchor", () => {
  const eSbirka = statuteAnchorNesting(E_SBIRKA_ANCHORS);
  const usCode = statuteAnchorNesting(US_CODE_ANCHORS);

  test("files a cited subdivision under its provision", () => {
    expect(provisionHeadingAnchor("par_90-odst_5", eSbirka)).toBe("par_90");
    expect(
      provisionHeadingAnchor(
        "paragraf-5.odsek-1",
        statuteAnchorNesting(SLOV_LEX_ANCHORS),
      ),
    ).toBe("paragraf-5");
    expect(provisionHeadingAnchor("s1983/a/1", usCode)).toBe("s1983");
  });

  test("keeps a separator the section number itself carries", () => {
    expect(provisionHeadingAnchor("s2000e-2/a", usCode)).toBe("s2000e-2");
  });

  test("leaves a provision-level anchor alone", () => {
    expect(provisionHeadingAnchor("par_90", eSbirka)).toBe("par_90");
  });

  test("files every anchor of a flat scheme under itself", () => {
    const flat = statuteAnchorNesting(
      wholeStatuteAnchors("Read whole in this test."),
    );
    expect(flat).toEqual({ type: "flat" });
    // The same anchor a nested scheme cuts, so the flat reading is no accident.
    expect(provisionHeadingAnchor("par_90-odst_5", eSbirka)).toBe("par_90");
    expect(provisionHeadingAnchor("par_90-odst_5", flat)).toBe("par_90-odst_5");
  });
});

describe("enclosingHeadingAnchor", () => {
  const statute: Block[] = [
    heading("h1", "s2000e-2", 1),
    paragraph("p1", "s2000e-2/a", "s2000e-2/a"),
    paragraph("p2", "s2000e-2/a/1", "s2000e-2/a/1"),
  ];

  test("reads the heading off the document in the publisher's grammar", () => {
    expect(
      enclosingHeadingAnchor(us(statute), settledAnchor("s2000e-2/a/1")),
    ).toBe(settledAnchor("s2000e-2"));
    expect(
      enclosingHeadingAnchor(
        czech([
          heading("h", "par_90", 1),
          paragraph("p", "par_90-odst_5", "par_90-odst_5"),
        ]),
        settledAnchor("par_90-odst_5"),
      ),
    ).toBe(settledAnchor("par_90"));
  });

  test("a prefix that is not a path step is no heading", () => {
    expect(
      enclosingHeadingAnchor(
        czech([heading("h", "par_9", 1)]),
        settledAnchor("par_90-odst_5"),
      ),
    ).toBeNull();
  });
});

describe("blocksNestedUnder with a US path", () => {
  test("a subsection owns its paragraphs and stops at the next subsection", () => {
    const usPath: Block[] = [
      paragraph("a", "s1983/a", "s1983/a"),
      paragraph("a1", "s1983/a/1", "s1983/a/1"),
      paragraph("a1A", "s1983/a/1/A", "s1983/a/1/A"),
      paragraph("b", "s1983/b", "s1983/b"),
    ];
    const cited = usPath[0];
    if (cited === undefined) {
      throw new Error("fixture has no blocks");
    }
    expect(blocksNestedUnder(us(usPath), cited).map(({ id }) => id)).toEqual([
      "a",
      "a1",
      "a1A",
    ]);
  });

  test("a section does not own the next section whose number it opens", () => {
    const sections: Block[] = [
      paragraph("e", "s2000e", "s2000e"),
      paragraph("e2", "s2000e-2", "s2000e-2"),
    ];
    const cited = sections.at(0) ?? panic("fixture has no blocks");
    expect(blocksNestedUnder(us(sections), cited)).toEqual([cited]);
  });
});

describe("provisionPreviewBlocks over Slov-Lex subdivisions", () => {
  // § 15 of 595/2003 Z. z.: a letter whose point holds sub-points, filed
  // under the section as Slov-Lex stores it.
  const section15: Block[] = [
    heading("h", "paragraf-15", 4),
    paragraph("b0", "paragraf-15.pismeno-a", "a) fyzickú osobu"),
    ...section15LetterBPoint1Blocks.map(({ anchorId, id, text }) =>
      paragraph(id, anchorId, text),
    ),
    paragraph("b6", "paragraf-15.pismeno-c", "c) iné"),
  ];

  const idsFor = (citedAnchorId: string): string[] | null =>
    provisionPreviewBlocks(slovak(section15), {
      provisionAnchorId: settledAnchor("paragraf-15"),
      citedAnchorId: settledAnchor(citedAnchorId),
    })?.map(({ id }) => id) ?? null;

  test("a cited letter keeps its points and their sub-points", () => {
    expect(idsFor("paragraf-15.pismeno-b")).toEqual([
      "paragraf-15.pismeno-b",
      "paragraf-15.pismeno-b.bod-1",
      "paragraf-15.pismeno-b.bod-1.bod-1a",
      "paragraf-15.pismeno-b.bod-1.bod-1b",
      "paragraf-15.pismeno-b.bod-1.bod-1c",
    ]);
  });

  test("a cited point keeps its sub-points and stops at the next letter", () => {
    expect(idsFor("paragraf-15.pismeno-b.bod-1")).toEqual([
      "paragraf-15.pismeno-b.bod-1",
      "paragraf-15.pismeno-b.bod-1.bod-1a",
      "paragraf-15.pismeno-b.bod-1.bod-1b",
      "paragraf-15.pismeno-b.bod-1.bod-1c",
    ]);
  });

  test("a cited sub-point is shown alone", () => {
    expect(idsFor("paragraf-15.pismeno-b.bod-1.bod-1a")).toEqual([
      "paragraf-15.pismeno-b.bod-1.bod-1a",
    ]);
  });

  test("the subdivision's own heading is found in the publisher's grammar", () => {
    expect(
      enclosingHeadingAnchor(
        slovak(section15),
        settledAnchor("paragraf-15.pismeno-b.bod-1"),
      ),
    ).toBe(settledAnchor("paragraf-15"));
    // Read in e-Sbírka's grammar the letter continues no heading.
    expect(
      enclosingHeadingAnchor(
        czech(section15),
        settledAnchor("paragraf-15.pismeno-b.bod-1"),
      ),
    ).toBeNull();
  });
});

describe("provisionHeadingChain", () => {
  const nested: Block[] = [
    heading("c1", "cast_4", 1),
    heading("c2", "hlava_1", 2),
    paragraph("c3", "hlava_1-intro", "Division opening"),
    heading("c4", "dil_2", 3),
    heading("c5", "par_1729", 4),
    paragraph("c6", "par_1729-odst_1", "Provision text"),
    heading("c7", "cast_5", 1),
    heading("c8", "par_2000", 4),
  ];

  test("lists the enclosing headings outermost first", () => {
    expect(
      provisionHeadingChain(czech(nested), settledAnchor("par_1729"))?.map(
        ({ anchorId }) => anchorId,
      ),
    ).toEqual(["cast_4", "hlava_1", "dil_2"]);
  });

  test("stops at the heading that encloses the provision", () => {
    expect(
      provisionHeadingChain(czech(nested), settledAnchor("par_2000"))?.map(
        ({ anchorId }) => anchorId,
      ),
    ).toEqual(["cast_5"]);
  });

  test("has no chain for an anchor the document does not carry", () => {
    expect(
      provisionHeadingChain(czech(nested), settledAnchor("par_9")),
    ).toBeNull();
  });
});

describe("the wording that governs a cited letter", () => {
  const read = (stream: readonly Block[], citedAnchorId: string) => {
    const target = {
      provisionAnchorId: settledAnchor("par_5"),
      citedAnchorId: settledAnchor(citedAnchorId),
    };
    return {
      text: (provisionPreviewBlocks(czech(stream), target) ?? []).map(
        (block) => block.plainText,
      ),
      governing: governingWording(czech(stream), target).map(
        ({ block, position }) => [position, block.plainText],
      ),
    };
  };

  test("a closing sentence filed under the letter is read with it", () => {
    const letter = read(section5Filed, "par_5-pism_e");
    expect(letter.text.at(-1)).toBe(section5Text.closing);
    expect(letter.governing).toEqual([["lead-in", section5Text.leadIn]]);
  });

  test("a sibling letter is neither given nor governed by it", () => {
    for (const anchor of ["par_5-pism_d", "par_5-pism_f"]) {
      const sibling = read(section5Filed, anchor);
      expect(sibling.text).not.toContain(section5Text.closing);
      expect(sibling.governing).toEqual([["lead-in", section5Text.leadIn]]);
    }
  });

  test("a point is governed by the letter it is in and by its closing sentence", () => {
    expect(read(section5Filed, "par_5-pism_e-bod_2").governing).toEqual([
      ["lead-in", section5Text.leadIn],
      [
        "lead-in",
        section5Filed.find(({ anchorId }) => anchorId === "par_5-pism_e")
          ?.plainText ?? panic("No letter e)"),
      ],
      ["closing", section5Text.closing],
    ]);
  });

  test("an unfiled closing sentence is surfaced beside the letter it follows", () => {
    // Rows stored before the parser filed the sentence under its letter end
    // the letter's range at point 3; the sentence must still reach a reader
    // of the letter rather than vanish.
    const letter = read(section5Unfiled, "par_5-pism_e");
    expect(letter.text).not.toContain(section5Text.closing);
    expect(letter.governing).toEqual([
      ["lead-in", section5Text.leadIn],
      ["closing", section5Text.closing],
    ]);
    for (const anchor of ["par_5-pism_d", "par_5-pism_f"]) {
      expect(read(section5Unfiled, anchor).governing).toEqual([
        ["lead-in", section5Text.leadIn],
      ]);
    }
  });

  test("a whole provision is governed by nothing outside it", () => {
    expect(
      governingWording(czech(section5Filed), {
        provisionAnchorId: settledAnchor("par_5"),
        citedAnchorId: settledAnchor("par_5"),
      }),
    ).toEqual([]);
  });
});

describe("a Hungarian provision read in the gazette's anchors", () => {
  const statute = hungarian(section9Blocks);
  const anchorsOf = (found: readonly Block[] | null) =>
    found?.map(({ anchorId }) => anchorId) ?? null;
  const read = (provisionAnchorId: string, citedAnchorId: string) => ({
    text: anchorsOf(
      provisionPreviewBlocks(statute, {
        provisionAnchorId: settledAnchor(provisionAnchorId),
        citedAnchorId: settledAnchor(citedAnchorId),
      }),
    ),
    governing: governingWording(statute, {
      provisionAnchorId: settledAnchor(provisionAnchorId),
      citedAnchorId: settledAnchor(citedAnchorId),
    }).map(({ block, position }) => [position, block.plainText]),
  });

  test("a section owns its points and the word that closes them, up to the next section", () => {
    expect(anchorsOf(provisionBlocks(statute, settledAnchor("sz_9")))).toEqual([
      "sz_9",
      "sz_9-pont_a",
      "sz_9-pont_b",
      "sz_9-szoveg_1",
    ]);
    expect(anchorsOf(provisionBlocks(statute, settledAnchor("sz_10")))).toEqual(
      ["sz_10", "sz_10-bek_1", "sz_10-bek_2", "sz_10-bek_3", "sz_10-bek_4"],
    );
  });

  test("a point is read alone, with the closing word its section files after the points", () => {
    for (const point of ["sz_9-pont_a", "sz_9-pont_b"]) {
      expect(read("sz_9", point)).toEqual({
        text: [point],
        governing: [["closing", section9Closing]],
      });
    }
  });

  test("a subsection is filed under its section and reads as itself", () => {
    expect(enclosingHeadingAnchor(statute, settledAnchor("sz_10-bek_2"))).toBe(
      settledAnchor("sz_10"),
    );
    expect(read("sz_10", "sz_10-bek_2")).toEqual({
      text: ["sz_10-bek_2"],
      governing: [],
    });
  });

  test("an annex is found by its Hungarian number and owns what is filed under it", () => {
    for (const spelling of ["1. melléklet", "melléklet 1", "mell_1"]) {
      expect(
        anchorsOf(provisionBlocks(statute, settledAnchor(spelling))),
      ).toEqual(["mell_1", "mell_1-szoveg_1"]);
    }
    expect(provisionBlocks(statute, settledAnchor("2. melléklet"))).toBeNull();
  });
});
