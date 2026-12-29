import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { blocksNestedUnder } from "./provision-preview.js";
import {
  anchorEndsWithPath,
  anchorListDepth,
  anchorListDesignator,
  anchorWithin,
  annexDesignator,
  E_SBIRKA_ANCHORS,
  MAGYAR_KOZLONY_ANCHORS,
  optionalStatuteAnchorKindPrefix,
  PL_SEJM_ANCHORS,
  provisionNumberingOf,
  readStatuteSectionDesignator,
  readStatuteSubdivisionDesignator,
  requestedAnnexDesignator,
  requestedAnnexDesignatorIn,
  SLOV_LEX_ANCHORS,
  statuteSectionDesignator,
  statuteSubdivisionDesignator,
  US_CODE_ANCHORS,
  wholeStatuteAnchors,
  wordingOwnerAnchor,
} from "./statute-anchor-scheme.js";
import type { StatuteAnchorScheme } from "./statute-anchor-scheme.js";

type Relation = { ancestor: string; anchor: string; within: boolean };

/** Each row's relation as the scheme reads it, so a failure names the row. */
const relations = (scheme: StatuteAnchorScheme, rows: readonly Relation[]) =>
  rows.map(({ ancestor, anchor }) => ({
    ancestor,
    anchor,
    within: anchorWithin(scheme, { ancestor, anchor }),
  }));

const depths = (scheme: StatuteAnchorScheme, anchors: readonly string[]) =>
  Object.fromEntries(
    anchors.map((anchor) => [anchor, anchorListDepth(scheme, anchor)] as const),
  );

describe("e-Sbírka anchors", () => {
  test("a subdivision sits under every path step before it, and nowhere else", () => {
    const rows: Relation[] = [
      { ancestor: "par_139", anchor: "par_139-odst_1", within: true },
      {
        ancestor: "par_139-odst_1-pism_b",
        anchor: "par_139-odst_1-pism_b-pism_aa",
        within: true,
      },
      {
        ancestor: "par_139-odst_1",
        anchor: "par_139-odst_1-pism_b-pism_aa",
        within: true,
      },
      // A number that merely extends its sibling's is no child of it.
      { ancestor: "par_898-odst_2", anchor: "par_898-odst_20", within: false },
      // A restated subdivision is the same one stated twice.
      { ancestor: "par_2-pism_c", anchor: "par_2-pism_c~2", within: false },
      { ancestor: "par_9", anchor: "par_9", within: false },
      // Another publisher's separator continues no e-Sbírka path.
      { ancestor: "par_1", anchor: "par_1/a", within: false },
    ];
    expect(relations(E_SBIRKA_ANCHORS, rows)).toEqual(rows);
  });

  test("a letter in a letter sits one level under it, and a point under both", () => {
    expect(
      depths(E_SBIRKA_ANCHORS, [
        "par_139-odst_1",
        "par_139-odst_1-pism_b",
        "par_139-odst_1-pism_b-pism_aa",
        "par_139-odst_1-pism_b-pism_aa-bod_1",
        "par_11-odst_2-pism_b-bod_1",
        "par_5-bod_3",
        "par_2-odst_1-pism_c~2",
      ]),
    ).toEqual({
      "par_139-odst_1": null,
      "par_139-odst_1-pism_b": 1,
      "par_139-odst_1-pism_b-pism_aa": 2,
      "par_139-odst_1-pism_b-pism_aa-bod_1": 3,
      "par_11-odst_2-pism_b-bod_1": 2,
      // A section's own point keeps a point's depth.
      "par_5-bod_3": 2,
      "par_2-odst_1-pism_c~2": 1,
    });
  });

  test("names the designator of the item an anchor ends in", () => {
    expect(
      anchorListDesignator(E_SBIRKA_ANCHORS, "par_139-odst_1-pism_b-pism_aa"),
    ).toBe("aa");
    expect(
      anchorListDesignator(E_SBIRKA_ANCHORS, "par_2-odst_1-pism_c~2"),
    ).toBe("c");
    expect(
      anchorListDesignator(E_SBIRKA_ANCHORS, "par_2-odst_1-pism_a-table_1"),
    ).toBeNull();
  });

  test("an annex's local id is a whole-segment tail of its filed anchor", () => {
    expect(
      anchorEndsWithPath(E_SBIRKA_ANCHORS, {
        anchor: "prilohy-cl_7",
        tail: "cl_7",
      }),
    ).toBe(true);
    expect(
      anchorEndsWithPath(E_SBIRKA_ANCHORS, {
        anchor: "prilohy-cl_17",
        tail: "cl_7",
      }),
    ).toBe(false);
  });
});

describe("Slov-Lex anchors", () => {
  test("a letter owns its points, and a point its sub-points", () => {
    const rows: Relation[] = [
      {
        ancestor: "paragraf-36",
        anchor: "paragraf-36.pismeno-a",
        within: true,
      },
      {
        ancestor: "paragraf-15.pismeno-b",
        anchor: "paragraf-15.pismeno-b.bod-1",
        within: true,
      },
      {
        ancestor: "paragraf-15.pismeno-b.bod-1",
        anchor: "paragraf-15.pismeno-b.bod-1.bod-1a",
        within: true,
      },
      // `bod-1a` is a sibling of `bod-1`, not under it.
      {
        ancestor: "paragraf-15.pismeno-b.bod-1",
        anchor: "paragraf-15.pismeno-b.bod-1a",
        within: false,
      },
      // The kind separator is no path step.
      { ancestor: "paragraf", anchor: "paragraf-36", within: false },
      { ancestor: "paragraf-3", anchor: "paragraf-36.odsek-1", within: false },
      // e-Sbírka's separator continues no Slov-Lex path.
      {
        ancestor: "paragraf-36",
        anchor: "paragraf-36-pismeno-a",
        within: false,
      },
    ];
    expect(relations(SLOV_LEX_ANCHORS, rows)).toEqual(rows);
  });

  test("a parser-derived table and the following descendants remain in their subdivision", () => {
    const cited = { anchorId: "paragraf-36.pismeno-a" };
    const blocks = [
      cited,
      { anchorId: "paragraf-36.pismeno-a-table_1" },
      { anchorId: "paragraf-36.pismeno-a.bod-1" },
      { anchorId: "paragraf-36.pismeno-b" },
    ];
    expect(
      blocksNestedUnder({ blocks, scheme: SLOV_LEX_ANCHORS }, cited),
    ).toEqual(blocks.slice(0, 3));
  });

  test("publisher kinds cannot enter another scheme through a table-child suffix", async () => {
    await assertProperty(
      "publisher kinds cannot enter another scheme through a table-child suffix",
      fc.property(
        fc.stringMatching(/^[a-z]{1,12}$/u).filter((kind) => kind !== "table"),
        fc.integer({ min: 1, max: 10_000 }),
        (kind, ordinal) => {
          for (const scheme of [SLOV_LEX_ANCHORS, US_CODE_ANCHORS]) {
            expect(
              anchorWithin(scheme, {
                ancestor: "provision",
                anchor: `provision-${kind}_${ordinal}`,
              }),
            ).toBe(false);
          }
        },
      ),
      { examples: [["odst", 1]], numRuns: 200 },
    );
  });

  test("a sibling whose anchor only shares a prefix is not nested", () => {
    expect(
      anchorWithin(SLOV_LEX_ANCHORS, {
        ancestor: "paragraf-36",
        anchor: "paragraf-360",
      }),
    ).toBe(false);
  });

  test("each point in a point opens one more level", () => {
    expect(
      depths(SLOV_LEX_ANCHORS, [
        "paragraf-15.pismeno-b",
        "paragraf-15.pismeno-b.bod-1",
        "paragraf-15.pismeno-b.bod-1.bod-1a",
        "paragraf-439.bod-1",
        "paragraf-128.odsek-2.text2",
      ]),
    ).toEqual({
      "paragraf-15.pismeno-b": 1,
      "paragraf-15.pismeno-b.bod-1": 2,
      "paragraf-15.pismeno-b.bod-1.bod-1a": 3,
      "paragraf-439.bod-1": 1,
      "paragraf-128.odsek-2.text2": null,
    });
    expect(
      anchorListDesignator(
        SLOV_LEX_ANCHORS,
        "paragraf-15.pismeno-b.bod-1.bod-1a",
      ),
    ).toBe("1a");
  });
});

describe("Magyar Közlöny anchors", () => {
  test("a subdivision sits under every path step before it, and nowhere else", () => {
    const rows: Relation[] = [
      { ancestor: "sz_10", anchor: "sz_10-bek_2", within: true },
      {
        ancestor: "sz_6:519-bek_1",
        anchor: "sz_6:519-bek_1-pont_b-alpont_ba",
        within: true,
      },
      // A book-numbered section is one segment, whatever its colon.
      { ancestor: "sz_6", anchor: "sz_6:519-bek_1", within: false },
      // A lettered section number is its own section, not a child.
      { ancestor: "sz_25", anchor: "sz_25/G", within: false },
      { ancestor: "sz_10-bek_1", anchor: "sz_10-bek_10", within: false },
      // A restated anchor is the same unit stated twice.
      { ancestor: "sz_9-pont_a", anchor: "sz_9-pont_a~2", within: false },
      { ancestor: "cikk_IV", anchor: "cikk_IV-bek_1", within: true },
      { ancestor: "mell_1", anchor: "mell_1-szoveg_1", within: true },
      { ancestor: "mell_1", anchor: "mell_10-szoveg_1", within: false },
      // Another publisher's separator continues no path here.
      { ancestor: "sz_10", anchor: "sz_10.bek_2", within: false },
    ];
    expect(relations(MAGYAR_KOZLONY_ANCHORS, rows)).toEqual(rows);
  });

  test("a point sits one level in and a point in a point two, whatever its designator", () => {
    expect(
      depths(MAGYAR_KOZLONY_ANCHORS, [
        "sz_10-bek_2",
        "sz_9-pont_a",
        "sz_6:519-bek_1-pont_b",
        "sz_6:519-bek_1-pont_b-alpont_ba",
        "sz_3-pont_12",
        "sz_9-pont_a~2",
        "sz_12-bek_2-pont_b-szoveg_1",
        "sz_9-szoveg_1",
        "cikk_IV-bek_1",
      ]),
    ).toEqual({
      "sz_10-bek_2": null,
      "sz_9-pont_a": 1,
      "sz_6:519-bek_1-pont_b": 1,
      "sz_6:519-bek_1-pont_b-alpont_ba": 2,
      "sz_3-pont_12": 1,
      "sz_9-pont_a~2": 1,
      // Closing wording filed under a point is drawn as deep as the point.
      "sz_12-bek_2-pont_b-szoveg_1": 1,
      "sz_9-szoveg_1": null,
      "cikk_IV-bek_1": null,
    });
    expect(
      [
        "sz_6:519-bek_1-pont_b-alpont_ba",
        "sz_9-pont_a~2",
        "sz_12-bek_2-pont_b-szoveg_1",
      ].map((anchor) => anchorListDesignator(MAGYAR_KOZLONY_ANCHORS, anchor)),
    ).toEqual(["ba", "a", null]);
  });

  test("wording the gazette numbers nowhere names the unit it is filed under", () => {
    expect(
      [
        "sz_9-szoveg_1",
        "sz_12-bek_2-pont_b-szoveg_1",
        "mell_1-szoveg_1",
        "szoveg_1",
        "sz_9-pont_b",
      ].map((anchor) => wordingOwnerAnchor(MAGYAR_KOZLONY_ANCHORS, anchor)),
    ).toEqual(["sz_9", "sz_12-bek_2-pont_b", "mell_1", null, null]);
  });
});

describe("Sejm ELI anchors", () => {
  test("a subdivision sits under every path step before it, and nowhere else", () => {
    const rows: Relation[] = [
      {
        ancestor: "arti_10",
        anchor: "arti_10-pass_1-pint_2-lett_a",
        within: true,
      },
      {
        ancestor: "arti_10-pass_1",
        anchor: "arti_10-pass_1-pint_2",
        within: true,
      },
      { ancestor: "arti_10-pass_1", anchor: "arti_10-pass_1a", within: false },
      { ancestor: "arti_1", anchor: "arti_10-pass_1", within: false },
      { ancestor: "para_14", anchor: "para_14-pass_3-pint_2", within: true },
      // A raised number is a unit of its own, not a part of the number.
      {
        ancestor: "arti_98-para_1",
        anchor: "arti_98-para_1_1",
        within: false,
      },
      { ancestor: "arti_5", anchor: "arti_5-table_1", within: true },
      { ancestor: "arti_385", anchor: "arti_385-para_1", within: true },
      { ancestor: "arti_385", anchor: "arti_385_1-para_1", within: false },
    ];
    expect(relations(PL_SEJM_ANCHORS, rows)).toEqual(rows);
  });

  test("unnumbered wording belongs to the unit it is filed under", () => {
    expect(
      [
        "arti_55_1-text_1",
        "arti_720_1-para_2-text_1",
        "zal_1-arti_2-pint_22a-text_1",
        "arti_5-table_1-table-text_1",
        "arti_22ł-pass_1-margin_1",
        "arti_385_1-para_1",
      ].map((anchor) => wordingOwnerAnchor(PL_SEJM_ANCHORS, anchor)),
    ).toEqual([
      "arti_55_1",
      "arti_720_1-para_2",
      "zal_1-arti_2-pint_22a",
      "arti_5",
      "arti_22ł-pass_1",
      null,
    ]);
  });

  test("a point opens one level and a letter in it a second", () => {
    expect(
      depths(PL_SEJM_ANCHORS, [
        "arti_10-pass_1-pint_2",
        "arti_10-pass_1-pint_2-lett_a",
      ]),
    ).toEqual({
      "arti_10-pass_1-pint_2": 1,
      "arti_10-pass_1-pint_2-lett_a": 2,
    });
  });
});

describe("section designators", () => {
  test.each([
    [PL_SEJM_ANCHORS, { section: 385, superscript: "1" }, "385_1"],
    [PL_SEJM_ANCHORS, { section: 1031, superscript: "2" }, "1031_2"],
    [PL_SEJM_ANCHORS, { section: 479, superscript: "100" }, "479_100"],
    [PL_SEJM_ANCHORS, { section: 103, suffix: "a" }, "103a"],
    [PL_SEJM_ANCHORS, { section: 119, suffix: "zfma" }, "119zfma"],
    [
      PL_SEJM_ANCHORS,
      { section: 18, suffix: "ca", superscript: "3" },
      "18_3ca",
    ],
    [MAGYAR_KOZLONY_ANCHORS, { section: 25, suffix: "G" }, "25/G"],
    [MAGYAR_KOZLONY_ANCHORS, { book: "6", section: 519 }, "6:519"],
    [E_SBIRKA_ANCHORS, { section: 72, suffix: "a" }, "72a"],
    [SLOV_LEX_ANCHORS, { section: 19 }, "19"],
  ] as const)("%#: spelled and read back", (scheme, parts, spelled) => {
    expect(statuteSectionDesignator(scheme, parts)).toBe(spelled);
    const read = readStatuteSectionDesignator(scheme, spelled);
    expect(read === null ? null : statuteSectionDesignator(scheme, read)).toBe(
      spelled,
    );
    expect(read?.section).toBe(parts.section);
  });

  test("a value the scheme would not spell is not read", () => {
    expect(readStatuteSectionDesignator(MAGYAR_KOZLONY_ANCHORS, "25G")).toBe(
      null,
    );
    expect(readStatuteSectionDesignator(E_SBIRKA_ANCHORS, "72/a")).toBe(null);
    expect(readStatuteSectionDesignator(PL_SEJM_ANCHORS, "385_")).toBe(null);
    expect(readStatuteSectionDesignator(PL_SEJM_ANCHORS, "18ca_3")).toBe(null);
  });

  test.each([
    ["1", "1"],
    ["11", "11"],
    ["1¹", "1_1"],
    ["1¹²", "1_12"],
    ["2¹a", "2_1a"],
    ["1hba", "1hba"],
    ["a", "a"],
  ])("a subdivision %s is spelled %s and read back", (value, spelled) => {
    expect(statuteSubdivisionDesignator(PL_SEJM_ANCHORS, value)).toBe(spelled);
    expect(readStatuteSubdivisionDesignator(PL_SEJM_ANCHORS, spelled)).toBe(
      value,
    );
  });

  test("a scheme without raised numbers spells a subdivision as it is", () => {
    for (const scheme of [
      E_SBIRKA_ANCHORS,
      SLOV_LEX_ANCHORS,
      MAGYAR_KOZLONY_ANCHORS,
    ]) {
      for (const value of ["1¹", "1_1", "1a"]) {
        expect(statuteSubdivisionDesignator(scheme, value)).toBe(value);
        expect(readStatuteSubdivisionDesignator(scheme, value)).toBe(value);
      }
    }
  });

  test("a list item with a raised number has it as printed", () => {
    expect(
      ["pint_2", "pint_2_1", "pint_21", "pint_2_1~2"].map((item) =>
        anchorListDesignator(PL_SEJM_ANCHORS, `arti_328_8-para_1-${item}`),
      ),
    ).toEqual(["2", "2¹", "21", "2¹"]);
  });

  test("a paragraph has a kind where the publisher has one", () => {
    expect(optionalStatuteAnchorKindPrefix(PL_SEJM_ANCHORS, "paragraph")).toBe(
      "para_",
    );
    expect(
      optionalStatuteAnchorKindPrefix(E_SBIRKA_ANCHORS, "paragraph"),
    ).toBeNull();
  });
});

describe("US Code anchors", () => {
  test("nest on their own separator, never on a section number's hyphen", () => {
    const rows: Relation[] = [
      { ancestor: "s1983", anchor: "s1983/a/1", within: true },
      { ancestor: "s1983/a", anchor: "s1983/a/1/A", within: true },
      { ancestor: "s2000e", anchor: "s2000e-2", within: false },
      { ancestor: "s2000e-2", anchor: "s2000e-2/a", within: true },
    ];
    expect(relations(US_CODE_ANCHORS, rows)).toEqual(rows);
    expect(anchorListDepth(US_CODE_ANCHORS, "s1983/a/1")).toBeNull();
  });
});

describe("anchors read whole", () => {
  test("nest under nothing, alias nothing and name no list", () => {
    const whole = wholeStatuteAnchors("No anchor grammar.");
    expect(
      anchorWithin(whole, { ancestor: "par_1", anchor: "par_1-odst_1" }),
    ).toBe(false);
    expect(
      anchorEndsWithPath(whole, { anchor: "prilohy-cl_7", tail: "cl_7" }),
    ).toBe(false);
    expect(anchorListDepth(whole, "par_1-odst_1-pism_a")).toBeNull();
    expect(anchorListDesignator(whole, "par_1-odst_1-pism_a")).toBeNull();
  });
});

describe("annex anchors", () => {
  test("each publisher's annex anchors name their designator", () => {
    expect(
      [
        "pril_3",
        "pril_2A",
        "pril_A/1",
        "pril_4:2",
        "priloha_27",
        "pril_3-frag_8775881",
        "par_3",
      ].map((anchor) => annexDesignator(E_SBIRKA_ANCHORS, anchor)),
    ).toEqual(["3", "2a", "a/1", "4:2", "27", null, null]);
    expect(
      [
        "prilohy.priloha-priloha_c_3_k_zakonu_c_108_2024_z_z",
        "prilohy.priloha-priloha_c_1a_k_zakonu_c_311_2001_z_z",
        "prilohy.priloha-1",
        "prilohy.priloha-priloha_k_zakonu_c_106_2024_z_z",
        "prilohy.priloha-priloha_ii_k_vyhlasce_ministra_ochrany_prace_c_164_sb",
        "prilohy.priloha-priloha_a",
        "prilohy.priloha-priloha_vyhlasky_c_72_1945_sb",
        "predpis.priloha-priloha_c_3_k_vyhlasce_c_130_1975_sb",
        "predpis.clanok-1.prilohy.priloha-priloha_c_1_znie",
        "prilohy.priloha-priloha_c_3_k_zakonu_c_108_2024_z_z.bod-1",
        "paragraf-3",
      ].map((anchor) => annexDesignator(SLOV_LEX_ANCHORS, anchor)),
    ).toEqual(["3", "1a", "1", "", "ii", "a", "", "3", null, null, null]);
    expect(
      ["mell_1", "mell_2A", "mell", "mell_1-szoveg_1", "sz_1"].map((anchor) =>
        annexDesignator(MAGYAR_KOZLONY_ANCHORS, anchor),
      ),
    ).toEqual(["1", "2a", "", null, null]);
    expect(annexDesignator(US_CODE_ANCHORS, "pril_3")).toBeNull();
  });

  test("the Polish annex names are read in a Polish act and nowhere else", () => {
    const spellings = [
      ["Załącznik nr 2", "2"],
      ["ZAŁĄCZNIK NR 2A", "2a"],
      ["zał. 2", "2"],
      ["zał. nr 2", "2"],
      ["zal_2", "2"],
      ["załącznik", ""],
    ] as const;
    for (const [spelling, designator] of spellings) {
      expect({
        spelling,
        pl: requestedAnnexDesignatorIn(PL_SEJM_ANCHORS, spelling),
        cz: requestedAnnexDesignatorIn(E_SBIRKA_ANCHORS, spelling),
        sk: requestedAnnexDesignatorIn(SLOV_LEX_ANCHORS, spelling),
        hu: requestedAnnexDesignatorIn(MAGYAR_KOZLONY_ANCHORS, spelling),
        shared: requestedAnnexDesignator(spelling),
      }).toEqual({
        spelling,
        pl: designator,
        cz: null,
        sk: null,
        hu: null,
        shared: null,
      });
    }
  });

  test("only a Polish act numbers provisions with a raised index", () => {
    expect(
      [
        PL_SEJM_ANCHORS,
        E_SBIRKA_ANCHORS,
        SLOV_LEX_ANCHORS,
        MAGYAR_KOZLONY_ANCHORS,
      ].map(provisionNumberingOf),
    ).toEqual(["raised", "plain", "plain", "plain"]);
  });

  test("a caller's spelling of an annex is read whatever grammar it uses", () => {
    expect(
      [
        "priloha_3",
        "příloha č. 3",
        "Příloha 3",
        "PŘÍLOHA Č. 3",
        "pril_3",
        "annex-3",
        "prilohy.priloha-3",
        "priloha_c_3",
        "pril_2A",
        "pril_C",
        "priloha",
        "1. melléklet",
        "1. MELLÉKLET",
        "melléklet 1",
        "melleklet_2A",
        "Melléklet",
        "par_3",
        "frag_3",
        "1. bekezdés",
      ].map(requestedAnnexDesignator),
    ).toEqual([
      "3",
      "3",
      "3",
      "3",
      "3",
      "3",
      "3",
      "3",
      "2a",
      "c",
      "",
      "1",
      "1",
      "1",
      "2a",
      "",
      null,
      null,
      null,
    ]);
  });
});
