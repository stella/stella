import { describe, expect, test } from "bun:test";

import type { Block } from "./document-ast.js";
import { firstOpenQuotationBlock } from "./quotation-scope.js";

const paragraph = (text: string): Block => ({
  id: "b",
  anchorId: "p",
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});

const table = (rows: readonly (readonly string[])[]): Block => ({
  id: "b",
  anchorId: "t",
  type: "table",
  rows: rows.map((row) =>
    row.map((text) => ({ inlines: [{ type: "text", text }], plainText: text })),
  ),
  plainText: rows.flat().join("\n"),
});

/** Whether the scope reads one paragraph as leaving a quotation open. */
const leavesOpen = (text: string): boolean =>
  firstOpenQuotationBlock([paragraph(text)]) === 0;

describe("quotation scope", () => {
  // The true closing mark stands in a later block; the sign inside the
  // opening block only looks like that mark.
  test.each([
    "‚Das ist Hans’ Wagen:",
    "‚Auszug: Hans’ Auto wurde verkauft.",
    "'Auszug: Hans' Auto wurde verkauft.",
    "‘Auszug: Hans’ Auto wurde verkauft.",
    "'The parties' rights include:",
    "‚Es war der Müllers’ Haus.",
    "‘Ich hab’ gesagt:",
    "‚Ich hab’ es gesehen:",
    "‚O’Neil erklärt:",
    "‚Der Ort liegt auf 48° 12’ Nord:",
    "'Die Frist von 5' gilt:",
    '"Der 15" Bildschirm zeigt:',
    '"Das Rohr misst 5" im Durchmesser:',
    '"Der Winkel von 48°" gilt:',
    "„Das Rohr misst 5” im Durchmesser:",
    "“Das Rohr misst 5” im Durchmesser:",
    ",,Die Pause dauerte 30'' lang:",
    '"Kosten 5€" laut Liste:',
    '"Kosten 5%" laut Liste:',
    '"Auszug –"Begriff: der Kläger',
    '"Auszug."Begriff: der Kläger',
    '"Auszug [5]" laut Liste:',
    "„Auszug –“[...] Begriff: der Kläger",
    "„Auszug (“[...] Begriff: der Kläger",
    "»Auszug: « Begriff: der Kläger",
    "„Auszug.“Begriff: der Kläger",
  ])("a look-alike closes nothing: %s", (text) => {
    expect(leavesOpen(text)).toBe(true);
  });

  test.each([
    ["a pair that crosses another", "„A ‚B“ C‘ D"],
    ["an apostrophe inside single marks", "mit ‚wie geht’s‘ und mehr"],
    ["an inner opener that never closes", "„A «B“ C“ D"],
    ["two stray closers after words", 'Rohr" und Wort" weiter'],
    ["a unit sign with no quotation", 'Ein Rohr von 19" Breite'],
  ])("open: %s", (_name, text) => {
    expect(leavesOpen(text)).toBe(true);
  });

  test.each([
    '„A“ „Bb” “Cc” "Dd" ("Ee") «F» »G« ‹H› ›I‹.',
    "‚J‘ ,,Nn'' und „O ‚P‘ Q“ – \"Rr\".",
    "Wie geht’s, it's, O’Neil.",
    "Hans’ Auto, Max' Haus und Fritz’ Hund.",
    "HANS’ Auto, MAX' Haus und FRITZ’ Hund.",
  ])("closed: %s", (text) => {
    expect(leavesOpen(text)).toBe(false);
  });

  /**
   * Every pair that can close, in every place: what stands before the closing
   * mark, what stands behind it. `unit` marks may also be an inch or a second.
   */
  const PAIRS = [
    { open: "„", close: "“", unit: false },
    { open: "„", close: "”", unit: true },
    { open: "“", close: "”", unit: true },
    { open: '"', close: '"', unit: true },
    { open: ",,", close: "''", unit: true },
    { open: "‚", close: "‘", unit: false },
    { open: "«", close: "»", unit: false },
    { open: "»", close: "«", unit: false },
    { open: "‹", close: "›", unit: false },
    { open: "›", close: "‹", unit: false },
  ] as const;

  const ENDS_WORDS = [
    "Wort",
    "Wort.",
    "Wort,",
    "Wort;",
    "Wort!",
    "Wort?",
    "Wort…",
    "(Wort)",
    "„Wort“",
  ];
  const ENDS_WORDS_OR_UNIT = ["§ 5", "[Wort]", "F*", "***"];
  const ENDS_NOTHING = [
    "Er las:",
    "Wort ",
    "Wort –",
    "Wort-",
    "Wort (",
    "Wort [",
    "Wort/",
    "Wort =",
    "5 %",
    "5 €",
    "48°",
    "„",
  ];
  const MAY_FOLLOW_AN_END = [
    "",
    " Abschnitt eins:",
    " […] Es gilt:",
    "\nZeile",
    ".",
    ",",
    ";",
    ":",
    "!",
    "?",
    ")",
    "]",
    "…",
    "...",
  ];
  const FOLLOWS_NO_END = [
    "Begriff",
    "4",
    "[…] Es gilt:",
    "(1)",
    "{1}",
    "§ 5",
    "/Begriff",
    "-Begriff",
    "– Begriff",
    "„Wort“",
    "«Wort»",
  ];

  test.each(PAIRS)(
    "a closing mark ends a quotation only in an unmistakable place: $open $close",
    ({ open, close, unit }) => {
      const wrong: string[] = [];
      const check = (before: string, behind: string, closes: boolean) => {
        const text = `Es heißt ${open}${before}${close}${behind}`;
        if (leavesOpen(text) === closes) {
          wrong.push(text);
        }
      };
      for (const behind of MAY_FOLLOW_AN_END) {
        for (const before of ENDS_WORDS) {
          check(before, behind, true);
        }
        for (const before of ENDS_WORDS_OR_UNIT) {
          check(before, behind, !unit);
        }
        for (const before of ENDS_NOTHING) {
          check(before, behind, false);
        }
      }
      for (const behind of FOLLOWS_NO_END) {
        for (const before of [
          ...ENDS_WORDS,
          ...ENDS_WORDS_OR_UNIT,
          ...ENDS_NOTHING,
        ]) {
          check(before, behind, false);
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  test("a mark closes only the openers it is printed with", () => {
    const openers = ["„", "‚", ",,", "“", '"', "«", "»", "‹", "›", "‘", "'"];
    const closers = ["“", "”", "‘", "’", "'", "''", '"', "«", "»", "‹", "›"];
    const pairs = openers.flatMap((open) =>
      closers
        .filter((close) => !leavesOpen(`Es heißt ${open}Wort${close} Und mehr`))
        .map((close) => `${open} ${close}`),
    );
    expect(pairs.toSorted()).toEqual(
      PAIRS.map(({ open, close }) => `${open} ${close}`).toSorted(),
    );
  });

  test.each(["’", "'"])(
    "%s is an apostrophe or leaves the scope open",
    (mark) => {
      const read = (behind: readonly string[], word: string) =>
        behind.filter((text) => !leavesOpen(`Es gilt ${word}${mark}${text}`));
      // An ellipsis may as well start a quotation the mark opens.
      const ellipses = ["…", "..."];
      const ends = MAY_FOLLOW_AN_END.filter((text) => !ellipses.includes(text));
      // A German genitive or plural in s, x or z.
      for (const word of ["Hans", "Max", "Gesetz", "HANS", "MAX", "GESETZ"]) {
        expect(read(ends, word)).toEqual(ends);
        expect(read(ellipses, word)).toEqual([]);
        // Known limit: glued between two letters it reads as an apostrophe.
        expect(read(FOLLOWS_NO_END, word)).toEqual(["Begriff"]);
      }
      for (const word of ["Wort", "Wort.", "5", "Er las:", "Wort "]) {
        expect(read(ends, word)).toEqual([]);
      }
    },
  );

  test.each([
    "des'(1) Auszug:",
    "Gesetz'§ 5 lautet:",
    "des’[…] Auszug:",
    "Satz'1 Auszug:",
    "des'... Auszug:",
    "Gesetz'… Auszug:",
    "Gesetz'ª Auszug:",
  ])(
    "a mark after s, x or z that opens a quotation is no apostrophe: %s",
    (text) => {
      expect(leavesOpen(text)).toBe(true);
    },
  );

  test.each(["Hans’’ Auto", "Hans'’ Auto", "„Wort“’ Auto"])(
    "an apostrophe stands directly behind its word: %s",
    (text) => {
      expect(leavesOpen(text)).toBe(true);
    },
  );

  test("typed commas open a quotation wherever they stand", () => {
    expect(leavesOpen("Er sagt:,,Ja''")).toBe(false);
    expect(leavesOpen("Er sagt:,,Ja")).toBe(true);
    expect(leavesOpen("Er sagt,, Ja")).toBe(true);
  });

  test.each([
    '«A ‹B›» und „A ‚B‘“ und "„Aa“"',
    '–"Wort", dann ‚Wort‘ und Hans’ Auto',
    "„Hans’“ und „A «B».“",
    '"... und" sowie „… und …“ sowie “§ 5 ABGB”',
  ])("marks printed next to each other share one place: %s", (text) => {
    expect(leavesOpen(text)).toBe(false);
  });

  test.each([
    ["„", "”"],
    ["“", "”"],
    ['"', '"'],
    [",,", "''"],
  ])(
    "a mark behind a letter that is a word of its own is unclear: %s %s",
    (open, close) => {
      const read = (quoted: string, behind: string) =>
        leavesOpen(`Es heißt ${open}${quoted}${close}${behind}`);
      const behinds = [...MAY_FOLLOW_AN_END, " gleich", " = 5", " 5 Grad"];
      for (const quoted of [
        ...["α", "Ω", "c", "C", "é"],
        "Winkel (α",
        "Der Winkel -α",
        "Der Winkel –α",
        "-α",
        "Satz „eins“ und c",
        "Nach § 5 Abs. 1 ist der Winkel α",
      ]) {
        expect(behinds.filter((behind) => !read(quoted, behind))).toEqual([]);
      }
      // The end of a word, of a sentence, or another script.
      for (const quoted of [
        "Wort",
        "Winkel α.",
        "Typ-S",
        "Typ 5-S",
        "Typ–S",
        "Cafe\u0301-S",
        "geht’s",
        "it's",
        "Cafe\u0301s",
        "Abs 2a",
        "höchstens bis zu 10 Tage",
        "Winkel αβ",
        "Stoﬀ",
        "слово в",
      ]) {
        expect(behinds.filter((behind) => read(quoted, behind))).toEqual([]);
      }
    },
  );

  // Unicode calls these letters; print uses them as units, signs or notes.
  test.each(["º", "ª", "\u212a", "\u212b", "\u2126", "µ", "ℓ", "ⁿ", "ᵉ", "ʺ"])(
    "a letter printed as a sign ends no word: %s",
    (sign) => {
      for (const { open, close } of PAIRS) {
        for (const before of [`48${sign}`, `48 ${sign}`, `Wort${sign}`]) {
          expect(leavesOpen(`Es heißt ${open}${before}${close} gilt`)).toBe(
            true,
          );
        }
      }
      expect(leavesOpen(`Es gilt 48${sign}'Auszug:`)).toBe(true);
      expect(leavesOpen(`Es gilt „${sign} Wort“.`)).toBe(false);
    },
  );

  test.each([
    "Wort „“ und",
    '" Wort " und',
    "« Wort » und",
    "„Wort “.",
    '" Wort".',
    "Wort„“ und",
    'Er sagt:"Ja".',
    "Er sagt:“Ja”.",
  ])(
    "a mark between two spaces or with nothing to quote is unclear: %s",
    (text) => {
      expect(leavesOpen(text)).toBe(true);
    },
  );

  // Known limits: the sign and the true mark are printed alike.
  test.each([
    ["an apostrophe between two letters", "Gesetz'Auszug:"],
    ["an apostrophe between two letters", "Gesetz’Auszug:"],
    ["an apostrophe before a space", "Gesetz' Auszug:"],
    ["an inch typed as a curved mark", "„Das Rohr misst 5“ im Durchmesser:"],
  ])("reads as the more common mark: %s, %s", (_name, text) => {
    expect(leavesOpen(text)).toBe(false);
  });

  // Known limits: a true end that cannot be told from another sign.
  test.each([
    ["a digit before the mark", 'nach "§ 2" ist'],
    ["a digit before the mark", "nach „§ 2”."],
    ["an inch in a quotation", '"Der 15" Bildschirm zeigt:'],
    ["a hyphen behind the mark", 'die "Kickback"-Zahlungen'],
    ["a percent sign before the mark", "„mehr als 20 %“ sind"],
    ["a single letter before the mark", 'siehe "Anlage B".'],
    ["a separate accent before the mark", "das „Cafe\u0301“ ist"],
  ])("stays open: %s, %s", (_name, text) => {
    expect(leavesOpen(text)).toBe(true);
  });

  test("a mark closed only in a later block is open", () => {
    const blocks = ["Eins.", "„Auszug:", "Fremd.", "Ende.“"].map(paragraph);
    expect(firstOpenQuotationBlock(blocks)).toBe(1);
  });

  test.each([0, 1, 2, 3])("reads table cell %i", (open) => {
    const [a = "", b = "", c = "", d = ""] = ["A", "B", "C", "D"].map(
      (text, index) => (index === open ? `„${text}` : text),
    );
    expect(
      firstOpenQuotationBlock([
        paragraph("Eins."),
        table([
          [a, b],
          [c, d],
        ]),
      ]),
    ).toBe(1);
  });

  test("pairs no marks across two cells or two lines of one", () => {
    expect(firstOpenQuotationBlock([table([["„A", "B“"]])])).toBe(0);
    expect(firstOpenQuotationBlock([table([["„Erster\nZweiter.“"]])])).toBe(0);
    expect(firstOpenQuotationBlock([table([["„A“\n„B“", "«C»"]])])).toBe(
      undefined,
    );
  });

  test("reads the text of an image", () => {
    expect(
      firstOpenQuotationBlock([
        { id: "b", anchorId: "i", type: "image", src: "a", plainText: "„Bild" },
      ]),
    ).toBe(0);
  });
});
