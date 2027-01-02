/**
 * A whole number and the fraction printed after it stay two numbers in every
 * text read from publisher markup, and no other raised digits move.
 */

import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import {
  inlinesToPlainText,
  visibleHtmlText,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import { assertProperty } from "@stll/property-testing";

/** The text each shared reader takes from one paragraph. */
const readTexts = (html: string): string[] => {
  const $ = load(`<p>${html}</p>`);
  return [
    inlinesToPlainText(
      walkInlines($, $("p"), {
        scripts: {
          sup: "unwrap-output-unchanged",
          sub: "unwrap-output-unchanged",
        },
      }),
    ),
    visibleHtmlText($("p")),
  ];
};

type Fraction = { numerator: number; slash: string; denominator: number };

/** How publishers set a fraction. */
const FRACTION_MARKUP = [
  ({ numerator, slash, denominator }: Fraction) =>
    `<sup>${numerator}</sup>${slash}<sub>${denominator}</sub>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<sup>${numerator}</sup>${slash}${denominator}`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<sup>${numerator}</sup><sub>${slash}${denominator}</sub>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<sup>${numerator}${slash}${denominator}</sup>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<b><sup>${numerator}</sup></b>${slash}<b><sub>${denominator}</sub></b>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<span class="superscript">${numerator}</span>${slash}<span class="subscript">${denominator}</span>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<span class="fraction"><span class="numerator">${numerator}</span>${slash}<span class="denominator">${denominator}</span></span>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<span class="fraction"><sup>${numerator}</sup>${slash}<sub>${denominator}</sub></span>`,
  ({ numerator, slash, denominator }: Fraction) =>
    `<frac>${numerator}${slash}${denominator}</frac>`,
];

/** Wrappers that may close between the whole number and its fraction. */
const WHOLE_MARKUP = [
  (whole: number) => `${whole}`,
  (whole: number) => `<b>${whole}</b>`,
  (whole: number) => `<a href="https://court.test/d"><i>${whole}</i></a>`,
  (whole: number) => `${whole}<span></span>`,
];

const part = fc.integer({ min: 1, max: 999 });
const fraction = fc.record({
  numerator: part,
  slash: fc.constantFrom("/", "\u2044", "\u2215"),
  denominator: part,
});

describe("mixed fractions (properties)", () => {
  test("a whole number and its fraction stay two numbers", async () => {
    await assertProperty(
      "a whole number and its fraction stay two numbers",
      fc.property(
        fc.integer({ min: 0, max: 99_999 }),
        fraction,
        fc.constantFrom(...WHOLE_MARKUP),
        fc.constantFrom(...FRACTION_MARKUP),
        fc.constantFrom("", " ", "\u00a0"),
        (whole, parts, wholeMarkup, fractionMarkup, printedGap) => {
          const { numerator, slash, denominator } = parts;
          for (const text of readTexts(
            `about ${wholeMarkup(whole)}${printedGap}${fractionMarkup(parts)} inches`,
          )) {
            expect(text).toBe(
              `about ${whole}${printedGap || " "}${numerator}${slash}${denominator} inches`,
            );
          }
        },
      ),
    );
  });

  test("a fraction after anything but a digit gains nothing", async () => {
    await assertProperty(
      "a fraction after anything but a digit gains nothing",
      fc.property(
        fraction,
        fc.constantFrom(...FRACTION_MARKUP),
        fc.constantFrom("", "a", "(", "$", "-", "8-", "§"),
        (parts, fractionMarkup, before) => {
          const { numerator, slash, denominator } = parts;
          for (const text of readTexts(`${before}${fractionMarkup(parts)}`)) {
            expect(text).toBe(`${before}${numerator}${slash}${denominator}`);
          }
        },
      ),
    );
  });

  test("raised digits that open no fraction stay where they are", async () => {
    await assertProperty(
      "raised digits that open no fraction stay where they are",
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.integer({ min: 1, max: 999 }),
        // A note mark, an exponent, a list of marks, a year, a date.
        fc.constantFrom("", " ", ".", ", ", "/2026", "/a", " / text", "\u2044"),
        (number, raised, after) => {
          for (const text of readTexts(
            `${number}<sup>${raised}</sup>${after}`,
          )) {
            expect(text).toBe(`${number}${raised}${after}`);
          }
        },
      ),
    );
  });

  test("a numerator kept as a superscript needs no space", () => {
    const $ = load("<p>8<sup>1</sup>/<sub>2</sub></p>");
    expect(
      walkInlines($, $("p"), {
        scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      }),
    ).toEqual([
      { type: "text", text: "8" },
      { type: "superscript", children: [{ type: "text", text: "1" }] },
      { type: "text", text: "/" },
      { type: "text", text: "2" },
    ]);
  });

  test("markup after a numerator is read whatever its number of children", () => {
    // More children than a call takes arguments.
    const many = "<!---->".repeat(1_000_000);
    expect(readTexts(`<b>8<sup>1</sup></b><span>${many}/2</span>`)).toEqual([
      "8 1/2",
      "8 1/2",
    ]);
  });

  // Counted, not run into: a call takes a limited number of arguments, and how
  // many depends on the machine's stack. No single push may grow with the page.
  test("a wrapper unwraps into any number of inlines", () => {
    const breaks = 1000;
    const $ = load(`<p><span>${"<br>".repeat(breaks)}</span></p>`);
    const pushed = spyOn(Array.prototype, "push");
    try {
      const inlines = walkInlines($, $("p"), {
        scripts: {
          sup: "unwrap-output-unchanged",
          sub: "unwrap-output-unchanged",
        },
      });
      const wide = pushed.mock.calls.filter((items) => items.length > 1);
      expect(inlines).toHaveLength(breaks);
      expect(inlines.every(({ type }) => type === "line-break")).toBe(true);
      expect(pushed.mock.calls.length).toBeGreaterThanOrEqual(breaks);
      expect(wide).toHaveLength(0);
    } finally {
      pushed.mockRestore();
    }
  });

  // Counted, not timed: re-reading the collected text at every element would
  // match about a thousand times the document's length here.
  test("a long document is matched a bounded number of times over", () => {
    const html = "<p>Part <b>8</b><i>.</i> of 9<sup>1</sup></p>".repeat(2000);
    const $ = load(`<div>${html}</div>`);
    const matched = spyOn(RegExp.prototype, "test");
    try {
      for (const read of [
        () => visibleHtmlText($("div")),
        () =>
          inlinesToPlainText(
            walkInlines($, $("div"), {
              scripts: {
                sup: "unwrap-output-unchanged",
                sub: "unwrap-output-unchanged",
              },
            }),
          ),
      ]) {
        matched.mockClear();
        const text = read();
        const characters = matched.mock.calls.reduce(
          (total, [input]) => total + input.length,
          0,
        );
        expect(text).toStartWith("Part 8. of 91Part 8.");
        expect(characters).toBeGreaterThan(0);
        expect(characters).toBeLessThanOrEqual(html.length);
      }
    } finally {
      matched.mockRestore();
    }
  });
});
