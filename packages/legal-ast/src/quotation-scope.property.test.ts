/**
 * The scope opens at the first block holding a mark outside a proven pair,
 * whatever kind of block that is and wherever the true closing mark stands;
 * a document of closed pairs only never opens it. The blocks are only read.
 */

import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { Block, ParagraphBlock } from "./document-ast.js";
import { firstOpenQuotationBlock } from "./quotation-scope.js";

/** Every opening mark of the closed set, with a mark that ends it in print. */
const PARTNERS = [
  ["„", "“"],
  ["“", "”"],
  ['"', '"'],
  ["«", "»"],
  ["»", "«"],
  ["‹", "›"],
  ["›", "‹"],
  ["‚", "‘"],
  ["‘", "’"],
  ["'", "'"],
  [",,", "''"],
] as const;

/** Marks that only close; alone they pair with nothing. */
const LONE_CLOSERS = ["”", "’", "''"] as const;

const CLOSED_TEXTS = [
  "ohne Zeichen",
  "mit „Wort“",
  "mit „Wort”",
  "mit “Wort”",
  'mit "Wort"',
  'mit ("Wort")',
  "mit «Wort»",
  "mit »Wort«",
  "mit ‹Wort›",
  "mit ›Wort‹",
  "mit ‚Wort‘",
  'mit – "Wort."',
  "mit ,,Wort''",
  "mit „A ‚B‘ C“",
  "mit geht’s und it's",
  "mit Hans’ Auto und Max' Haus und Fritz’ Hund",
  "mit „Hans’ Auto“ und ‚Wort‘",
];

/** Signs that are no closing mark, inside a quotation still open. */
const LOOKALIKES = [
  "Hans’ Auto",
  "Hans' Auto",
  "der Müllers’ Haus",
  "ich hab’ es",
  "ich hab' es",
  "O’Neil und it's",
  '5" Rohr',
  "5” Rohr",
  "5'' Rohr",
  "12’ Nord",
  "12' Nord",
  '5€" laut Liste',
  "5€” laut Liste",
  "5€'' laut Liste",
  '48°" Nord',
  '–"Begriff',
  "–“[...] Begriff",
  '."Begriff',
  ".“Begriff",
  "„Wort“ und «Wort»",
];

const OPEN_TEXTS = [
  '"Aus dem Urteil "X:',
  "'Aus dem Urteil 'X:",
  'Ende." Und "Auszug:',
  "Ende.' Und 'Auszug:",
  "Ende.» Und «Auszug:",
  "„A ‚B“ C‘",
  "„A «B“ C“",
  '„A"',
  "‚A“",
  "«A ›B» C‹",
  'Rohr" und Wort" weiter',
  "Auto’.",
  "’s geht.",
  "‚Hans’ Auto‘",
];

const paragraph = (text: string): ParagraphBlock => ({
  id: "b",
  anchorId: "p",
  type: "paragraph",
  role: "argumentation",
  inlines: [{ type: "text", text }],
  plainText: text,
});

const cellTable = (text: string): Block => ({
  id: "b",
  anchorId: "t",
  type: "table",
  rows: [
    [{ inlines: [], plainText: "Wert" }],
    [
      { inlines: [], plainText: "Wert" },
      { inlines: [{ type: "text", text }], plainText: text },
    ],
  ],
  plainText: text,
});

const RENDER: readonly ((text: string) => Block)[] = [
  paragraph,
  (text) => ({
    id: "b",
    anchorId: "h",
    type: "heading",
    level: 2,
    inlines: [{ type: "text", text }],
    plainText: text,
  }),
  (text) => ({ ...paragraph(text), listDepth: 1 }),
  (text) => ({ ...paragraph(text), note: { type: "footnote", label: "1" } }),
  (text) => ({
    id: "b",
    anchorId: "i",
    type: "image",
    src: "a",
    plainText: text,
  }),
  cellTable,
  (text) => cellTable(`Wert\n${text}`),
];

const render = fc.constantFrom(...RENDER);

const closedBlock = fc
  .tuple(render, fc.constantFrom(...CLOSED_TEXTS))
  .map(([build, text]) => build(`Vortext ${text}.`));

const openText = fc.oneof(
  fc.constantFrom(...OPEN_TEXTS, ...LONE_CLOSERS.map((mark) => `${mark}Wort`)),
  fc
    .tuple(
      fc.constantFrom(...PARTNERS),
      fc.array(fc.constantFrom(...LOOKALIKES), { maxLength: 3 }),
    )
    .map(([[mark], signs]) => `${mark}Auszug ${signs.join(" und ")}:`),
);

const openBlock = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.tuple(render, openText).map(([build, text]) => build(text)),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(...PARTNERS)
      .map(([open, close]) => cellTable(`${open}Erster\nZweiter.${close}`)),
  },
);

const laterText = fc.oneof(
  fc.constantFrom(...CLOSED_TEXTS, ...OPEN_TEXTS),
  fc.constantFrom(...PARTNERS).map(([, close]) => `Ende.${close}`),
);

test("the scope opens at the first block with an unproven mark", async () => {
  await assertProperty(
    "the scope opens at the first block with an unproven mark",
    fc.property(
      fc.array(closedBlock, { maxLength: 4 }),
      fc.option(openBlock, { nil: undefined, freq: 5 }),
      fc.array(laterText, { maxLength: 3 }),
      (before, open, later) => {
        const blocks =
          open === undefined
            ? before
            : [...before, open, ...later.map((text) => paragraph(text))];
        const printed = structuredClone(blocks);
        expect(firstOpenQuotationBlock(blocks)).toBe(
          open === undefined ? undefined : before.length,
        );
        expect(blocks).toEqual(printed);
      },
    ),
    { numRuns: 1000 },
  );
});
