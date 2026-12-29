import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { locateDeadlineQuote } from "./quote-span";

const collapse = (text: string) => text.trim().split(/\s+/u).join(" ");

const word = fc.stringMatching(/^[a-zA-Z0-9áčďéěíňóřšťúůýž§.,]{1,8}$/u);
const gap = fc.constantFrom(" ", "  ", "\n", "\r\n", "\t", " \n ");

/** Words joined by whitespace runs: the shape of extracted document text. */
const prose = fc
  .array(fc.tuple(word, gap), { minLength: 1, maxLength: 20 })
  .map((parts) => parts.map(([w, g]) => w + g).join(""));

describe("locateDeadlineQuote", () => {
  test("finds an exact passage at its first occurrence", () => {
    const text = "Lhůta k odvolání je 15 dnů. Lhůta k odvolání je 15 dnů.";
    expect(locateDeadlineQuote(text, "15 dnů")).toEqual({ start: 20, end: 26 });
  });

  test("finds a passage copied across a line break", () => {
    const text = "Odvolání lze podat\ndo 15 dnů ode dne doručení.";
    const span = locateDeadlineQuote(text, "podat do 15 dnů");
    expect(span).not.toBeNull();
    expect(span && text.slice(span.start, span.end)).toBe("podat\ndo 15 dnů");
  });

  test("refuses a passage the text does not hold, and an empty one", () => {
    expect(locateDeadlineQuote("do 15 dnů", "do 30 dnů")).toBeNull();
    expect(locateDeadlineQuote("do 15 dnů", "   ")).toBeNull();
  });

  test("every exact substring is found where its text matches", async () => {
    await assertProperty(
      "every exact substring is found where its text matches",
      fc.property(prose, fc.nat(), fc.nat(), (text, from, length) => {
        const start = from % text.length;
        const quote = text.slice(start, start + 1 + (length % 40));
        const span = locateDeadlineQuote(text, quote);
        expect(span).not.toBeNull();
        expect(span && text.slice(span.start, span.end)).toBe(quote);
      }),
    );
  });

  test("a quote whose whitespace differs from the text still finds the same words", async () => {
    await assertProperty(
      "a quote whose whitespace differs from the text still finds the same words",
      fc.property(
        fc.array(word, { minLength: 1, maxLength: 12 }),
        fc.array(gap, { minLength: 12, maxLength: 12 }),
        fc.array(gap, { minLength: 12, maxLength: 12 }),
        (words, textGaps, quoteGaps) => {
          const text = words.map((w, i) => w + (textGaps[i] ?? " ")).join("");
          const quote = words
            .map((w, i) => (i === 0 ? w : (quoteGaps[i] ?? " ") + w))
            .join("");
          const span = locateDeadlineQuote(text, quote);
          expect(span).not.toBeNull();
          const found = span ? text.slice(span.start, span.end) : "";
          expect(collapse(found)).toBe(collapse(quote));
          // The span starts and ends on the passage's words, never on space.
          expect(found).toBe(found.trim());
        },
      ),
    );
  });
});
