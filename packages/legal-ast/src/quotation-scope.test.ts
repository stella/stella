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
    '„A“ „B” “C” "D" ("E") «F» »G« ‹H› ›I‹.',
    "‚J‘ ,,N'' und „O ‚P‘ Q“ – \"R\".",
    "Wie geht’s, it's, O’Neil.",
    "Hans’ Auto, Max' Haus und Fritz’ Hund.",
    "HANS’ Auto, MAX' Haus und FRITZ’ Hund.",
  ])("closed: %s", (text) => {
    expect(leavesOpen(text)).toBe(false);
  });

  // A known limit: such a mark cannot be told from an apostrophe.
  test.each(["Gesetz'Auszug:", "Gesetz’Auszug:"])(
    "a mark glued between two letters reads as an apostrophe: %s",
    (text) => {
      expect(leavesOpen(text)).toBe(false);
    },
  );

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
