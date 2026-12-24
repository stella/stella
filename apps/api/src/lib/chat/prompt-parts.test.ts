import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  fitPromptParts,
  fittedPart,
  fitText,
  fitUnits,
} from "@/api/lib/chat/prompt-parts";
import type { PromptPart } from "@/api/lib/chat/prompt-parts";

const SEPARATOR = "\n\n";
const UNLIMITED = Number.POSITIVE_INFINITY;

/** A section listing its units, which says how many it leaves out. */
const listing = (
  { name, units }: { name: string; units: readonly string[] },
  shown: number,
): string =>
  shown === units.length
    ? [name, ...units].join("\n")
    : [
        name,
        ...units.slice(0, shown),
        `${String(shown)} of ${String(units.length)}`,
      ].join("\n");

type Section =
  | { type: "whole"; text: string }
  | { type: "listed"; name: string; units: string[] };

const section: fc.Arbitrary<Section> = fc.oneof(
  fc.record({
    type: fc.constant("whole" as const),
    text: fc.string({ maxLength: 40 }),
  }),
  fc.record({
    type: fc.constant("listed" as const),
    name: fc.constantFrom("Paragraphs", "Files", "Marks"),
    units: fc.array(fc.string({ minLength: 1, maxLength: 60 }), {
      maxLength: 30,
    }),
  }),
);

const partOf = (entry: Section): PromptPart =>
  entry.type === "whole"
    ? entry.text
    : fittedPart((maxChars) =>
        fitUnits({
          maxChars,
          render: (shown) => listing(entry, shown),
          size: entry.units.length,
        }),
      );

const fit = (sections: readonly Section[], maxChars: number): string =>
  fitPromptParts({
    maxChars,
    parts: sections.map(partOf),
    separator: SEPARATOR,
  });

describe("a prompt fitted into a limit", () => {
  test("keeps to the limit, or to what its parts are without their content", () => {
    assertProperty(
      "fitted prompt parts keep to the limit",
      fc.property(
        fc.array(section, { maxLength: 8 }),
        fc.nat({ max: 4000 }),
        (sections, maxChars) => {
          const text = fit(sections, maxChars);
          expect(text.length).toBeLessThanOrEqual(
            Math.max(maxChars, fit(sections, 0).length),
          );
          // More room never costs a reader who has room for everything.
          if (fit(sections, UNLIMITED).length <= maxChars) {
            expect(text).toBe(fit(sections, UNLIMITED));
          }
        },
      ),
    );
  });

  test("never cuts a whole part, and shows a listed one by its first units with their true number", () => {
    assertProperty(
      "fitted prompt parts are whole or true about what is left out",
      fc.property(
        fc.array(section, { maxLength: 8 }),
        fc.nat({ max: 4000 }),
        (sections, maxChars) => {
          // No text here holds the separator, so each shown part is one piece.
          const shown = sections.filter(
            (entry) => entry.type === "listed" || entry.text !== "",
          );
          const text = fit(sections, maxChars);
          const pieces = text === "" ? [] : text.split(SEPARATOR);
          expect(pieces).toHaveLength(shown.length);
          for (const [index, entry] of shown.entries()) {
            const forms =
              entry.type === "whole"
                ? [entry.text]
                : Array.from({ length: entry.units.length + 1 }, (_, count) =>
                    listing(entry, count),
                  );
            expect(forms).toContain(pieces[index] ?? "");
          }
        },
      ),
    );
  });

  test("a short section stays whole beside a long one, which takes what is left", () => {
    const short: Section = {
      type: "listed",
      name: "Files",
      units: ["checklist.md", "positions.md"],
    };
    const long: Section = {
      type: "listed",
      name: "Paragraphs",
      units: Array.from({ length: 500 }, (_, index) => `Clause ${index}`),
    };
    for (const sections of [
      [short, long],
      [long, short],
    ]) {
      const text = fit(sections, 1000);
      expect(text).toContain("checklist.md\npositions.md");
      expect(text).not.toContain("of 2");
      expect(text).toMatch(/\d+ of 500/u);
      expect(text.length).toBeGreaterThan(900);
    }
  });

  test("a text is shown whole when it fits, and up to a length it states when not", () => {
    const body = "The tenant pays the rent by the fifth day of each month. ";
    const render = (textChars: number) =>
      textChars < 5700
        ? `First ${String(textChars)}:\n${body.repeat(100).slice(0, textChars)}`
        : `All:\n${body.repeat(100)}`;
    const at = (maxChars: number) =>
      fitText({ maxChars, maxTextChars: 5700, render });
    expect(at(UNLIMITED)).toBe(render(5700));
    expect(at(0)).toBe(render(0));
    const cut = at(2000);
    expect(cut.length).toBeLessThanOrEqual(2000);
    const [heading = "", text = ""] = cut.split("\n");
    expect(heading).toBe(`First ${String(text.length)}:`);
    expect(text.length).toBeGreaterThan(1700);
  });
});
