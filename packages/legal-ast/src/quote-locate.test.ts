import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { locateQuote } from "./quote-locate";

const words = fc.array(
  fc.constantFrom("částka", "עברית", "العربية", "😀", "e\u0301"),
  {
    minLength: 1,
    maxLength: 12,
  },
);

describe("quote offsets", () => {
  test("exact quote offsets round-trip UTF-16 text", async () => {
    await assertProperty(
      "exact quote offsets round-trip UTF-16 text",
      fc.property(words, (parts) => {
        const quote = parts.join(" ");
        const prefix = "📄: ";
        const text = `${prefix}${quote} | ${quote}`;
        const first = locateQuote(text, quote);
        expect(first).toEqual({
          start: prefix.length,
          end: prefix.length + quote.length,
        });
        const secondStart = prefix.length + quote.length + 3;
        const second = locateQuote(text, quote, prefix.length + quote.length);
        expect(second).toEqual({
          start: secondStart,
          end: secondStart + quote.length,
        });
        expect(text.slice(second?.start, second?.end)).toBe(quote);
      }),
    );
  });

  test("equivalent quotes round-trip original whitespace and punctuation", async () => {
    await assertProperty(
      "equivalent quotes round-trip original whitespace and punctuation",
      fc.property(
        words,
        fc.constantFrom("\t", "\r\n", "\u00a0", "  "),
        (parts, space) => {
          const original = `“${parts.join(space)}”`;
          const quote = `"${parts.join(" ")}"`;
          expect(original).not.toBe(quote);
          const prefix = "📄: ";
          const text = `${prefix}${original} | ${original}`;
          const secondStart = prefix.length + original.length + 3;
          const span = locateQuote(
            text,
            quote,
            prefix.length + original.length,
          );
          expect(span).toEqual({
            start: secondStart,
            end: secondStart + original.length,
          });
          expect(text.slice(span?.start, span?.end)).toBe(original);
        },
      ),
    );
  });

  test("prefers an equivalent occurrence after the cursor to an earlier exact one", () => {
    const text = "paid on time; paid\ton time again";
    expect(text.indexOf("paid on time", 12)).toBe(-1);
    expect(locateQuote(text, "paid on time", 12)).toEqual({
      start: 14,
      end: 26,
    });
  });

  test("mixed quote spellings advance in original reading order", async () => {
    await assertProperty(
      "mixed quote spellings advance in original reading order",
      fc.property(
        words,
        fc.constantFrom("\t", "\r\n", "\u00a0", "  "),
        (parts, space) => {
          const quote = `"${parts.join(" ")}"`;
          const equivalent = `“${parts.join(space)}”`;
          const text = `${equivalent} | ${quote} | ${equivalent}`;
          const first = { start: 0, end: equivalent.length };
          const second = {
            start: first.end + 3,
            end: first.end + 3 + quote.length,
          };
          const third = { start: second.end + 3, end: text.length };
          expect(locateQuote(text, quote)).toEqual(first);
          expect(locateQuote(text, quote, first.end)).toEqual(second);
          expect(locateQuote(text, quote, second.end)).toEqual(third);
          expect(locateQuote(text, quote, third.end)).toEqual(first);
        },
      ),
    );
  });

  test("falls back before the cursor only when no later occurrence exists", () => {
    expect(locateQuote("paid on time", "paid on time", 12)).toEqual({
      start: 0,
      end: 12,
    });
    expect(locateQuote("paid\ton time", "paid on time", 12)).toEqual({
      start: 0,
      end: 12,
    });
    expect(locateQuote("paid on time", " \t\u00a0")).toBeNull();
    expect(locateQuote("paid on time", "not paid on time")).toBeNull();
  });
});

test("a signed index locates the original glyphs without losing its sign", () => {
  for (const power of ["10⁻²", "10^−2", "10^―2", "10^﹣2", "10^－2"]) {
    expect(locateQuote(`a ${power} Bq`, "10^-2")).toEqual({
      start: 2,
      end: 2 + power.length,
    });
    expect(locateQuote(power, "10^2")).toBeNull();
    expect(locateQuote(power, "10-2")).toBeNull();
  }
});

test("a quote cannot stop inside a signed power", () => {
  for (const power of ["10⁻²", "10^-2", "10^+𝟚"]) {
    expect(locateQuote(`Limit je ${power} Bq.`, "Limit je 10")).toBeNull();
  }
});

test("a power is quoted with a space after its sign", () => {
  for (const [text, quotes] of [
    ["10^-6", ["10^-6", "10^- 6", "10^–\u00A06", "10⁻⁶"]],
    ["s^-1", ["s^-1", "s^–1"]],
    ["(m · s)^-2", ["(m · s)^−2"]],
    ["(v/90)^3,5", ["(v/90)^3,5"]],
  ] as const) {
    for (const quote of quotes) {
      expect(locateQuote(`je ${text} Bq`, quote)).toEqual({
        start: 3,
        end: 3 + text.length,
      });
    }
  }
  // As with every power of a number, the bare digits are another number.
  for (const quote of ["10-6", "10- 6", "106", "10^6"]) {
    expect(locateQuote("je 10^-6 Bq", quote)).toBeNull();
  }
  // A charge is not the sign of the number after it.
  expect(locateQuote("NO3^- 6 mg", "6 mg")).toEqual({ start: 6, end: 10 });
});

test("a quoted power is not found where the text prints none", () => {
  for (const [text, quote] of [
    ["výše (1 + r)-1 celkem", "(1 + r)^-1"],
    ["podle přílohy A-1 zákona", "přílohy A^-1 zákona"],
    ["podle písm. a) 3,5 % ceny", "písm. a) ^3,5 % ceny"],
    ["sazba x 2,5 procenta", "sazba x ^2,5 procenta"],
  ] as const) {
    expect(locateQuote(text, quote)).toBeNull();
  }
});
