import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import PASSAGES from "@/api/lib/legal-search/fixtures/statute-power-passages.json";
import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import {
  bringsDoubtfulNumber,
  POWER_FORMS,
  powerInMarks,
  powerInSnippet,
  powerInWindow,
  powerOnLine,
  powerSpans,
} from "@/api/lib/legal-search/statute-figure-note";
import type { PowerForm } from "@/api/lib/legal-search/statute-figure-note";

/** Each form in sentences of decrees on units, radiation and laboratories. */
const PRINTED: readonly (readonly [PowerForm, string])[] = [
  ["product", "Mol obsahuje presne 6,022 140 76 × 1023 elementárnych entít."],
  ["product", "počet trombocytů nižší než 150 × 109/l"],
  ["product", "aktivita vyšší než 3 ∙ 106 Bq"],
  ["product", "nejistota 2 • 10–4 kg"],
  ["product", "hodnota 5·10−7 Sv za hodinu"],
  ["product", "hodnota 5 * 1012 Bq"],
  ["product", "najviac 4 x 1014 častíc"],
  ["product", "nebo větších než 2 x 106 km od Země"],
  ["product", "inertný odpad: kf 1,0 x 10-7 m/s alebo nižší"],
  ["product", "stanoví takto: FD≤8,5×10-4.dg.Pe kde"],
  ["product", "musí být vyšší než 3·10-3 m2 na každý"],
  ["product", "gigaelektronvoltech (30 x 1011 eV)"],
  ["product", "podľa vzorca F = 3 x W x 10–3, kde W je"],
  ["product", "1 kg/cm2=9,807 x 104 Pa 1 torr"],
  ["product", "konštánt GM = 3 986 005 × 108 m3.s-2"],
  ["product", "frekvencie 540 × 1012 hertzov"],
  ["product", "1,63 X 105 let"],
  ["product", "bar = 1,02x10-5 kg/cm2"],
  ["product", "objem 30 x 103 mm3"],
  ["product", "SP≤ Pe ×MM × 10-3R ×338"],
  ["product", "ne méně než 1x103 CCID50"],
  ["productAfterFullStop", "a b je 6,25 . 10-6 T."],
  ["productAfterFullStop", "C-11 6.10-2 C-14"],
  ["productAfterFullStop", "energie 1,6.10-19 J"],
  ["productAfterFullStop", "aktivita 1,2.1010 Bq"],
  ["productAfterFullStop", "méně než 5.103 KTJ/g"],
  ["negativePower", "předpona mili znamená 10-3 základní jednotky"],
  ["negativePower", "1 Pa = 1 N/m2 = 10-5 bar"],
  ["negativePower", "o objemu (0,01 až 50) 10-3m3 tj."],
  ["beforeUnit", "1 bar = 105 Pa"],
  ["beforeUnit", "1 bar = 105Pa"],
  ["beforeUnit", "od 3.1011 Hz do 1014 Hz"],
  ["beforeUnit", "frekvenci do 1,7. 1015 Hz. (2)"],
  ["product", "obsahuje 6 ⋅ 1023 častic"],
  ["product", "nejvýše 3 ×\u2009106 kusů"],
  ["beforeUnit", "nejvýše 104–106 KTJ/g"],
  ["beforeUnit", "nejvýše 106 CFU/g"],
  ["beforeUnit", "dávka 106 Gy"],
];

/** Figures that stand on the line because they belong there, or read right. */
const ORDINARY = [
  "v roce 2023 a 1023 Kč",
  "částka 10 000 Kč se platí do 10 dnů",
  "podle § 10 odst. 2 a čl. 2",
  "podle § 10-2 a § 51)",
  "podle § 107l a čl. 109l odst. 4",
  "ve znění zákona č. 104/1946 Sb.",
  "ve lhůtě 10-12 dní, nejvýše 10–20 %",
  "tabulka o rozměru 70 × 100 mm",
  "rozměr 60 x 105 cm",
  "zvětšeno × 1000 a × 100",
  "výměra 20 × 10 000 kusů",
  "rozměr 4 × 105,5 mm",
  "o záruke, c) 148 x 105 mm pre potvrdenie",
  "Rozměry průkazu jsou: 74 mm × 105 mm",
  "fólie o rozměrech 75 × 105 mm. Na",
  "na velikost A 7 (74×105 mm).",
  "obrázok 1280 × 1024 bodov, 16,7 milióna farieb",
  "rozlíšením najmenej 1920*1080 pixelov",
  "Praha - oblast 1* 108 538 2 001",
  "ložené látky (IBC)* 1049 6.5.1",
  "60,000.000 × 108˙333333 = 64",
  "parní kotle x 105,5 MWth",
  "380 X 1089: doporučení",
  "100 Slovensko*\n104 Česko",
  "• 105 Kč za den",
  "dálnice A1, formát A4, modul A2",
  "částice PM10 a PM2,5, oxidy NOx",
  "vzdálenost 10 m\n2 kusy",
  "dne 10.10.2023 v 10.12 hodin",
  "izotop H-3",
  "recid. 3 J 10-18 J 47",
  "č. 4747/33569:10-15A0",
  "energetický výdej 106 W.m-2",
  "příkon 105 W, tlak 105 bar",
  "tlak 2 105 Pa a 0.105 Pa",
  "na ploše 25 m2, emisie CO2, 300 Bq/m3",
] as const;

/**
 * Powers the rule leaves out: `5.102` with no comma, minus or unit beside it is
 * as often an amount. An act that reads after all leaves this list.
 */
const UNREAD: ReadonlySet<string | undefined> = new Set([
  "1998/208",
  "1999/87",
  "2003/188",
  "2009/257",
  "2025/448",
  "2025/483",
]);

const paragraph = (
  anchorId: string,
  words: string | readonly Inline[],
  plainText = typeof words === "string" ? words : panic("Name the plain text"),
): Block => ({
  type: "paragraph",
  id: anchorId,
  anchorId,
  plainText,
  inlines:
    typeof words === "string" ? [{ type: "text", text: words }] : [...words],
});

const heading = (anchorId: string, text: string): Block => ({
  type: "heading",
  id: anchorId,
  anchorId,
  level: 3,
  plainText: text,
  inlines: [{ type: "text", text }],
});

const table = (id: string, cells: readonly string[]): Block => ({
  type: "table",
  id,
  anchorId: id,
  plainText: cells.join("\t"),
  rows: [
    cells.map((words) => ({
      inlines: [{ type: "text", text: words }],
      plainText: words,
    })),
  ],
});

const reads = (...provisions: (string | readonly Block[])[]) =>
  powerOnLine({ country: "CZE", provisions });

describe("powers printed on the line", () => {
  test.each(PRINTED)("%s: %s", (form, sentence) => {
    // `search` leaves the shared pattern's `lastIndex` alone.
    expect(sentence.search(POWER_FORMS[form])).toBeGreaterThan(-1);
    for (const country of ["CZE", "SVK"]) {
      expect(powerOnLine({ country, provisions: [sentence] })).toBe(true);
    }
  });

  test.each(ORDINARY)("ordinary: %s", (sentence) => {
    expect(reads(sentence)).toBe(false);
  });

  test.each(PASSAGES)("$reads: $passage", (row) => {
    const { act, country, passage } = row;
    expect(powerOnLine({ country, provisions: [passage] })).toBe(
      row.reads === "power" && !UNREAD.has(act),
    );
  });

  test("another country's text is not read", () => {
    for (const country of ["EUR", "POL", "DEU", "AUT"]) {
      expect(
        powerOnLine({
          country,
          provisions: PRINTED.map(([, sentence]) => sentence),
        }),
      ).toBe(false);
    }
  });

  test("a power the text marks is not one on the line; an unmarked one beside it is", () => {
    expect(reads("6 × 10^23 a 10^-3")).toBe(false);
    const marked = paragraph(
      "par_1",
      [
        { type: "text", text: "6 × 10" },
        { type: "superscript", children: [{ type: "text", text: "23" }] },
      ],
      "6 × 1023",
    );
    expect(reads([marked])).toBe(false);
    expect(reads([marked, paragraph("par_1-odst_2", "3 × 106 Bq")])).toBe(true);
    expect(reads("25 m2", "3 × 106 Bq")).toBe(true);
  });
});

describe("a number a wording with a power does not clearly state", () => {
  const previous = "Podle § 10 odst. 6 písm. 3 do 15 dnů.";

  test.each([
    { now: "Nejvýše 5 × 105 až 106 KTJ/ml.", next: "Nejvýše 106 KTJ/ml." },
    { now: "Od 3 × 105 do 107 buněk.", next: "Do 107 buněk." },
    { now: "Do 2 x 106, resp. 108 CFU/g.", next: "Do 108 CFU/g." },
    { now: "Od 3 × 105 do 3.107 buněk.", next: "Do 3.107 buněk." },
    { now: "Od 5 × 10-13 do 10-12 m.", next: "Do 10-12 m." },
    { now: "Nejvýše 3 × 10-6 Bq.", next: "Nejvýše 3e-6 Bq." },
    { now: "Nejvýše 3 × 10-6 Bq.", next: "Nejvýše 3e−6 Bq." },
    { now: "Nejvýše 3 × 10-6 Bq.", next: "Nejvýše 3 E –6 Bq." },
  ])("$now does not state what $next says", ({ next, now }) => {
    expect(bringsDoubtfulNumber(now, { next, previous })).toBe(true);
    // What the line already said may stay in it.
    expect(
      bringsDoubtfulNumber(now, { next: `${next} A dost.`, previous: next }),
    ).toBe(false);
  });

  test("its other numbers are clear, and a wording without a power is", () => {
    const now = "Do 30 dnů nejvýše 3 000 Kč, 100 kusů a 3 × 106 Bq.";
    for (const next of ["Do 30 dnů.", "3000 Kč", "3.000 Kč", "100 kusů"]) {
      expect(bringsDoubtfulNumber(now, { next, previous })).toBe(false);
    }
    expect(
      bringsDoubtfulNumber("Nejvýše 106 Kč.", { next: "106 Kč", previous }),
    ).toBe(false);
  });

  test.each([
    "Uveď <limit 106 Bq>.",
    "Uveď <limit 3 000 000 Bq>.",
    "Limit je <nově 10<sup>6</sup> Bq>.",
    "Uveď <limit\u200b 106 Bq> do 15 dnů.",
  ])("angle brackets hide no number: %s", (next) => {
    const now = "Nejvýše 3 × 106 Bq do 30 dnů.";
    expect(bringsDoubtfulNumber(now, { next, previous })).toBe(true);
    expect(
      bringsDoubtfulNumber(now, { next: `${next} A dost.`, previous: next }),
    ).toBe(false);
  });

  test("markup and a clear number in angle brackets are not refused", () => {
    const now = "Nejvýše 3 × 106 Bq do 30 dnů.";
    for (const next of ["Do <b>30</b> dnů.", "Uveď <lhůta 30 dnů>."]) {
      expect(bringsDoubtfulNumber(now, { next, previous })).toBe(false);
    }
  });

  /** Each way a reader still takes a ten and a six for one figure. */
  const between = fc.oneof(
    fc
      .array(
        fc.constantFrom(
          ...[" ", "\u00a0", "\u2009", "\u202f", "\t"],
          ...["\u200b", "\u200c", "\u2060", "\ufeff", "\u00ad"],
          ...["^", "**", "*", "_", "`", "~", "\\", "$", "'"],
          ...["(", ")", "[", "]", "{", "}", "„", "“"],
          ...["<sup>", "</sup>", '<sup class="x">', "<SUP>", "<!-- -->"],
        ),
        { maxLength: 6 },
      )
      .map((parts) => parts.join("")),
    fc.constantFrom("&nbsp;", "&#8288;", "^&#8203;"),
  );
  const sign = fc.constantFrom("", "-", "–", "−", "‑");
  const digits = fc.constantFrom(
    ...Array.from({ length: 99 }, (_unused, index) => String(index + 1)),
  );

  test("a ten is one figure with its digits, whatever parts them", async () => {
    await assertProperty(
      "a ten is one figure with its digits, whatever parts them",
      fc.property(
        between,
        sign,
        between,
        digits,
        (left, minus, right, power) => {
          const now = `Nejvýše 3 × 106 Bq podle § 10 a ${power} dnů.`;
          // The ten and the digits each stood in the line, but not together.
          expect(
            bringsDoubtfulNumber(now, {
              next: `Do 10${left}${minus}${right}${power} Bq.`,
              previous: `Podle § 10 a ${power} dnů.`,
            }),
          ).toBe(true);
        },
      ),
      {},
    );
  });

  test("a digit of another script is not read past", async () => {
    await assertProperty(
      "a digit of another script is not read past",
      fc.property(
        fc.constantFrom(0x06_60, 0x06_f0, 0x09_66, 0x0e_50),
        fc.nat({ max: 9_999_999 }),
        (zero, value) => {
          const written = String(value).replaceAll(/\d/gu, (digit) =>
            String.fromCodePoint(zero + Number(digit)),
          );
          const now = "Nejvýše 3 × 106 Bq.";
          const next = `Nejvýše ${written} Bq.`;
          expect(bringsDoubtfulNumber(now, { next, previous })).toBe(true);
          expect(
            bringsDoubtfulNumber(now, { next: written, previous: written }),
          ).toBe(false);
        },
      ),
      {},
    );
  });
});

describe("marks on an act", () => {
  const blocks = [
    heading("par_1", "§ 1"),
    paragraph("par_1-odst_1", "Nic zvláštního."),
    heading("par_2", "§ 2"),
    paragraph("par_2-odst_1", "Začátek."),
    paragraph("par_2-odst_2", "Hodnota 3 × 106 Bq."),
    heading("par_3", "§ 3"),
    table("tab_1", ["Cesium 137", "Nejvýše 3 × 106 Bq"]),
    heading("par_4", "§ 4"),
    table("tab_2", ["Lhůta", "30 dnů"]),
  ];

  test.each([
    { anchorId: "par_1-odst_1", quote: "Nic", power: false },
    // A reader marks a cell, which has an anchor of its own.
    { anchorId: "table:tab_1:0:0", quote: "Cesium 137", power: true },
    { anchorId: "table:tab_1:0:1", quote: "Nejvýše", power: true },
    { anchorId: "table:tab_2:0:0", quote: "Lhůta", power: false },
    // The figure stands in the next paragraph of the provision.
    { anchorId: "par_2-odst_1", quote: "Začátek", power: true },
    // A block these do not hold, as in a text without structure.
    { anchorId: "par_9", quote: "nejvýše 3 × 106 Bq", power: true },
    { anchorId: null, quote: "nejvýše 3 × 106 Bq", power: true },
    { anchorId: null, quote: "106 Bq", power: true },
    { anchorId: null, quote: "do 30 dnů", power: false },
  ])("$quote at $anchorId", ({ power, ...mark }) => {
    expect(powerInMarks({ blocks, country: "CZE", marks: [mark] })).toBe(power);
    expect(powerInMarks({ blocks, country: "AUT", marks: [mark] })).toBe(false);
  });
});

describe("the words of the note", () => {
  const sourceUrl = "https://example.test/act";
  const noteOf = (...args: Parameters<typeof inlineScriptWarning>) =>
    inlineScriptWarning(...args).inlineScriptWarning;

  test("a power on the line gets the strong words and the link, in place of the general ones", () => {
    const strong = noteOf({ powerOnLine: true, sourceUrl });
    expect(strong).toContain("never state or calculate");
    expect(strong).toEndWith(sourceUrl);
    const general = noteOf({ powerOnLine: false, sourceUrl });
    expect(general).toBe(noteOf({}));
    expect(general).not.toContain("calculate");
  });

  test("a wording stored with its powers gets neither", () => {
    expect(
      noteOf({
        inlineScriptVersion: INLINE_SCRIPT_VERSION,
        powerOnLine: true,
        sourceUrl,
      }),
    ).toBeUndefined();
  });
});

describe("a text cut into windows", () => {
  const blocks = [
    heading("par_1", "§ 1"),
    paragraph("par_1-odst_1", "Nic zvláštního."),
    heading("par_2", "§ 2"),
    paragraph("par_2-odst_1", "Začátek druhého."),
    paragraph("par_2-odst_2", "Hodnota 3 × 106 Bq."),
    heading("par_3", "§ 3"),
    paragraph("par_3-odst_1", "Plocha 25 m2."),
  ];
  const text = blocks.map(({ plainText }) => plainText).join("\n\n");
  const spans = powerSpans({ country: "CZE", text, blocks });
  const windowOn = (words: string) => ({
    start: text.indexOf(words),
    text: words,
  });

  test("each window answers for the whole of every provision it shows", () => {
    expect(powerInWindow(spans, windowOn("Nic zvláštního."))).toBe(false);
    // The power stands in the next window.
    expect(powerInWindow(spans, windowOn("Začátek"))).toBe(true);
    expect(powerInWindow(spans, windowOn("Plocha"))).toBe(false);
    expect(powerInWindow(spans, { start: 0, text })).toBe(true);
  });

  test("a provision its text does not hold stands for the whole text", () => {
    const unplaced = powerSpans({
      country: "CZE",
      text: "§ 1\n\nNic zvláštního.",
      blocks,
    });
    expect(powerInWindow(unplaced, { start: 0, text: "§ 1" })).toBe(true);
  });

  test("a text without provisions answers for the power's surroundings", () => {
    const flat = `${"a ".repeat(5000)}3 × 106 Bq${" b".repeat(5000)}`;
    const around = powerSpans({ country: "CZE", text: flat, blocks: null });
    const windowAt = (start: number) => ({ start, text: "a ".repeat(50) });
    expect(powerInWindow(around, windowAt(0))).toBe(false);
    expect(powerInWindow(around, windowAt(9000))).toBe(true);
  });
});

test("a snippet cut between the sign of a product and its power still reads", () => {
  expect(powerInSnippet("CZE", "1023 elementárních entit")).toBe(true);
  expect(powerInSnippet("CZE", "obsahuje … 106 Bq")).toBe(true);
  expect(powerInSnippet("CZE", "plocha 25 m2")).toBe(false);
  expect(powerInSnippet("CZE", "do 10 dnů … nejvýše 100 Kč")).toBe(false);
  expect(powerInSnippet("AUT", "1023 entit")).toBe(false);
});
