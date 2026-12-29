import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  DOCUMENT_PASSAGE_MIN_CHARS,
  documentPassageNeedle,
  locateDocumentPassage,
} from "./passage-locate";

// Latin with diacritics, Cyrillic, Greek, Hebrew, Arabic, CJK, a combining
// mark and an astral emoji: offsets must stay UTF-16 exact for all of them.
const word = fc.constantFrom(
  "nájemce",
  "pronájem",
  "Účastníci",
  "договор",
  "σύμβαση",
  "חוזה",
  "العقد",
  "契約書",
  "é",
  "📄",
  "15 000",
  "Kč",
);
const words = fc.array(word, { minLength: 3, maxLength: 10 });
const separator = fc.constantFrom(" ", "  ", "\n", " \n ", "\t", " ");

const join = (parts: readonly string[], separators: readonly string[]) =>
  parts
    .map((part, index) =>
      index === 0
        ? part
        : `${separators.at(index % separators.length) ?? " "}${part}`,
    )
    .join("");

const hasEvidence = (quote: string) => documentPassageNeedle(quote) !== null;

describe("locateDocumentPassage", () => {
  test("document passage: extraction whitespace is ignored", async () => {
    await assertProperty(
      "document passage: extraction whitespace is ignored",
      fc.property(
        words,
        fc.array(separator, { minLength: 1, maxLength: 4 }),
        (parts, separators) => {
          const quote = parts.join(" ");
          fc.pre(hasEvidence(quote));
          const passage = join(parts, separators);
          const prefix = "Článek 1 · ";
          const text = `${prefix}${passage} — konec.`;
          const span = locateDocumentPassage(text, quote);
          expect(span).toEqual({
            start: prefix.length,
            end: prefix.length + passage.length,
          });
        },
      ),
    );
  });

  test("document passage: typographic variants are one spelling", async () => {
    await assertProperty(
      "document passage: typographic variants are one spelling",
      fc.property(
        words,
        fc.constantFrom(["„", "“"], ["«", "»"], ["“", "”"], ['"', '"']),
        fc.constantFrom("–", "—", "-"),
        (parts, [open, close], dash) => {
          const inner = `${parts.join(" ")} ${dash} ${parts.join(" ")}`;
          fc.pre(hasEvidence(inner));
          const text = `Text: ${open}${inner}${close}.`;
          const quote = `"${parts.join(" ")} - ${parts.join(" ")}"`;
          const span = locateDocumentPassage(text, quote);
          expect(span).not.toBeNull();
          expect(text.slice(span?.start, span?.end)).toBe(inner);
        },
      ),
    );
  });

  test("document passage: canonical equivalents are one spelling", async () => {
    await assertProperty(
      "document passage: canonical equivalents are one spelling",
      fc.property(words, fc.constantFrom("NFC", "NFD"), (parts, textForm) => {
        const quoteForm = textForm === "NFC" ? "NFD" : "NFC";
        const passage = normalizeUnicode(parts.join(" "), textForm);
        fc.pre(hasEvidence(passage));
        const prefix = normalizeUnicode("Článek 1: ", textForm);
        const text = `${prefix}${passage}.`;
        const span = locateDocumentPassage(
          text,
          normalizeUnicode(parts.join(" "), quoteForm),
        );
        expect(span).toEqual({
          start: prefix.length,
          end: prefix.length + passage.length,
        });
      }),
    );
  });

  test("document passage: line-end hyphenation is joined", async () => {
    await assertProperty(
      "document passage: line-end hyphenation is joined",
      fc.property(
        fc.constantFrom(
          "pronájemce",
          "Vertragspartei",
          "договорённость",
          // Decomposed: the letter before the hyphen ends in a mark.
          normalizeUnicode("přenájemce", "NFD"),
        ),
        fc.constantFrom("\n", "\r\n", " \n"),
        fc.integer({ min: 2, max: 5 }),
        (whole, lineBreak, cut) => {
          // Cut between letters, never between a letter and its mark.
          const letters = whole.match(/\P{M}\p{M}*/gu) ?? [];
          const split = `${letters.slice(0, cut).join("")}-${lineBreak}${letters.slice(cut).join("")}`;
          const text = `Smluvní strana ${split} se zavazuje platit.`;
          const quote = `strana ${whole} se zavazuje`;
          const span = locateDocumentPassage(text, quote);
          expect(span).not.toBeNull();
          expect(text.slice(span?.start, span?.end)).toBe(
            `strana ${split} se zavazuje`,
          );
        },
      ),
    );
  });

  test("document passage: misquotes are rejected", async () => {
    await assertProperty(
      "document passage: misquotes are rejected",
      fc.property(words, fc.nat(), (parts, pick) => {
        const quote = parts.join(" ");
        fc.pre(hasEvidence(quote));
        const text = `Ustanovení: ${quote}.`;
        const index = pick % parts.length;
        const changed = parts.map((part, at): string =>
          at === index ? `${part}x` : part,
        );
        expect(locateDocumentPassage(text, changed.join(" "))).toBeNull();
        const elided = `${parts.slice(0, 2).join(" ")} … ${parts.slice(2).join(" ")}`;
        expect(locateDocumentPassage(text, elided)).toBeNull();
      }),
    );
  });

  test("keeps a hyphen the document itself breaks a line at", () => {
    const text = "Federace Česko-\nslovensko zanikla.";
    expect(locateDocumentPassage(text, "Federace Česko-slovensko")).toEqual({
      start: 0,
      end: "Federace Česko-\nslovensko".length,
    });
    expect(
      locateDocumentPassage(
        "Smlouva Č.\nUPPERCASE text",
        "smlouva č. uppercase",
      ),
    ).toBeNull();
  });

  test("needs enough text to prove a place", () => {
    const short = "a".repeat(DOCUMENT_PASSAGE_MIN_CHARS - 1);
    expect(locateDocumentPassage(`${short} ${short}`, short)).toBeNull();
    expect(locateDocumentPassage("anything", "   ")).toBeNull();
  });
});
