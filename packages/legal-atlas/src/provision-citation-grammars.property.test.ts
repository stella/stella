import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import {
  type LocatedGazetteCitation,
  locateGazetteCitations,
  locateNumberedProvisions,
  PROVISION_CITATION_GRAMMARS,
} from "./provision-citation-grammars";
import { ADMITTED_PROVISION_PROFILES } from "./provision-citation-profiles";

const czech = PROVISION_CITATION_GRAMMARS.CZE;
const whitespace = fc.constantFrom(" ", "  ", "\t", "\n", "\u00a0", "\u202f");
const safePrefix = fc
  .array(fc.constantFrom("x", "č", "🙂", "e\u0301", "\u202e", " ", "\n"), {
    maxLength: 80,
  })
  .map((parts) => `${parts.join("")}; `);
const sectionArbitrary = fc.integer({ min: 1, max: 9999 });
const suffixArbitrary = fc.constantFrom("", "a", "b", "z");
const letterArbitrary = fc.constantFrom("a", "b", "c", "z");
const abbreviationArbitrary = fc.constantFrom(
  "s. ř. s.",
  "s.ř.s.",
  "s ř s",
  "S. Ř. S.",
);
const provision = fc
  .record({
    section: sectionArbitrary,
    suffix: suffixArbitrary,
    subsection: fc.integer({ min: 1, max: 999 }),
    letter: letterArbitrary,
    point: fc.integer({ min: 1, max: 999 }),
    gap: whitespace,
    abbreviation: abbreviationArbitrary,
  })
  .map(({ section, suffix, subsection, letter, point, gap, abbreviation }) => ({
    printed: `§${gap}${section}${suffix}${gap}odst.${gap}${subsection}${gap}písm.${gap}${letter})${gap}bod${gap}${point}`,
    abbreviation,
    anchor: `par_${section}${suffix}-odst_${subsection}-pism_${letter}-bod_${point}`,
    reference: {
      letter,
      openEnded: false,
      point: String(point),
      section,
      sectionSuffix: suffix === "" ? null : suffix,
      sentence: null,
      subsection: String(subsection),
      unit: "section" as const,
    },
  }));

const hostileText = fc.oneof(
  fc.string({ maxLength: 400 }),
  fc
    .tuple(
      fc.constantFrom("§", ",", "9", "/", "\u00a0", " "),
      fc.integer({ min: 12_000, max: 16_000 }),
    )
    .map(([token, count]) => `§ ${token.repeat(count)} odst. s. ř. s.`),
  fc
    .array(
      fc.tuple(
        fc.constantFrom(
          "§",
          ",",
          " a ",
          " ve spojení s ",
          "9",
          "/",
          "\u00a0",
          " ",
        ),
        fc.integer({ min: 1, max: 128 }),
      ),
      { minLength: 1, maxLength: 24 },
    )
    .map((runs) => runs.map(([token, count]) => token.repeat(count)).join("")),
  fc
    .tuple(
      sectionArbitrary,
      whitespace,
      fc.integer({ min: 1, max: 256 }),
      fc.boolean(),
    )
    .map(
      ([number, gap, count, closed]) =>
        `${`§${gap}${number},${gap}`.repeat(count)}${closed ? "1 s. ř. s." : "odst."}`,
    ),
);

/** One more item of a list: what it prints, and how it is joined. */
const listItem = (joints: readonly string[]) =>
  fc.record({
    joint: fc.constantFrom(...joints),
    kind: fc.constantFrom("section", "subsection", "bare"),
    subsection: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
    value: fc.integer({ min: 1, max: 99 }),
  });

/**
 * A printed list with the text and the anchor of each item. A bare number
 * counts what the item before it counts; a range runs up.
 */
const numberedList = fc
  .constantFrom("CZE" as const, "SVK" as const)
  .chain((jurisdiction) => {
    const {
      actLeadIns,
      citationTerms: { section: sign, subsection: term },
      collections,
      enumerationConnectors,
      rangeConnectors,
    } = ADMITTED_PROVISION_PROFILES[jurisdiction];
    const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
    const ranges = ["–", "-", ...rangeConnectors.map((word) => ` ${word} `)];
    const joints = [
      ", ",
      ...enumerationConnectors.map((word) => ` ${word} `),
      ...ranges,
    ];
    return fc
      .record({
        first: listItem(joints),
        rest: fc.array(listItem(joints), { maxLength: 6 }),
        leadIn: fc.constantFrom(...actLeadIns),
        number: fc.integer({ min: 1, max: 999 }),
        collection: fc.constantFrom(
          ...collections
            .filter(({ canonical }) => ["Sb.", "Z. z."].includes(canonical))
            .flatMap(({ spellings }) => spellings),
        ),
      })
      .map(({ first, rest, leadIn, number, collection }) => {
        let section = first.value;
        let subsection = first.subsection;
        const anchorOf = () => {
          const reference = grammar.parseReference(
            `${sign} ${String(section)}${subsection === null ? "" : ` ${term} ${String(subsection)}`}`,
          );
          return reference === null
            ? panic("The grammar does not read its own reference")
            : grammar.anchor(reference);
        };
        const printedSection = () =>
          `${sign} ${String(section)}${subsection === null ? "" : ` ${term} ${String(subsection)}`}`;
        const items = [
          { joint: "", printed: printedSection(), anchor: anchorOf() },
        ];
        for (const { joint, kind, subsection: deeper, value } of rest) {
          const isRange = ranges.includes(joint);
          const isDeeper =
            joint === ", " && kind === "subsection" && subsection === null;
          if (kind === "section" || (kind === "bare" && subsection === null)) {
            section = isRange ? section + value : value;
            subsection = kind === "section" ? deeper : null;
          } else {
            subsection = isRange ? (subsection ?? 0) + value : value;
          }
          const bare = String(subsection ?? section);
          const printed = {
            section: printedSection(),
            subsection: `${term} ${bare}`,
            bare,
          }[kind];
          // A comma before a deeper level goes on with the same provision.
          const parent = isDeeper ? items.pop() : undefined;
          items.push(
            parent === undefined
              ? { joint, printed, anchor: anchorOf() }
              : {
                  joint: parent.joint,
                  printed: `${parent.printed}${joint}${printed}`,
                  anchor: anchorOf(),
                },
          );
        }
        return {
          jurisdiction,
          items,
          text: items.map(({ joint, printed }) => joint + printed).join(""),
          act: `${leadIn} č. ${String(number)}/2090 ${collection}`,
        };
      });
  });

type Span = { start: number; end: number };

const expectSpans = (text: string, citations: readonly Span[]) => {
  let previousEnd = 0;
  for (const { start, end } of citations) {
    expect(Number.isInteger(start)).toBe(true);
    expect(Number.isInteger(end)).toBe(true);
    expect(start).toBeGreaterThanOrEqual(previousEnd);
    expect(end).toBeGreaterThan(start);
    expect(end).toBeLessThanOrEqual(text.length);
    previousEnd = end;
  }
};

describe("provision citation grammar properties", () => {
  test(
    "embedded provisions retain their printed spans and normalized references",
    async () => {
      await assertProperty(
        "embedded provisions retain their printed spans and normalized references",
        fc.property(
          provision,
          safePrefix,
          hostileText,
          (citation, prefix, suffix) => {
            const text = `${prefix}${citation.printed} ${citation.abbreviation}; ${suffix}`;
            const first = czech.locateAbbreviatedProvisions(text).at(0);
            expect(first).toEqual({
              abbreviation: {
                canonicalAbbreviation: "s. ř. s.",
                eli: "https://www.e-sbirka.cz/eli/cz/sb/2002/150",
              },
              anchor: citation.anchor,
              start: prefix.length,
              end: prefix.length + citation.printed.length,
              jurisdiction: "CZE",
              reference: citation.reference,
            });
            expect(text.slice(first?.start, first?.end)).toBe(citation.printed);
            const uppercase = czech
              .locateAbbreviatedProvisions(text.toUpperCase())
              .at(0);
            expect(uppercase?.anchor).toBe(citation.anchor);
            expect(uppercase?.reference).toEqual(citation.reference);
          },
        ),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );

  test(
    "coordinated provisions keep each span and inherit their section",
    async () => {
      await assertProperty(
        "coordinated provisions keep each span and inherit their section",
        fc.property(
          sectionArbitrary,
          suffixArbitrary,
          whitespace,
          safePrefix,
          fc.array(sectionArbitrary, { minLength: 2, maxLength: 12 }),
          (number, suffix, gap, prefix, subsections) => {
            const spans = subsections.map((value, index) =>
              index === 0
                ? `§${gap}${number}${suffix}${gap}odst.${gap}${value}`
                : String(value),
            );
            const text = `${prefix}${spans.join(`${gap}a${gap}`)}${gap}s. ř. s.`;
            const citations = czech.locateAbbreviatedProvisions(text);
            expectSpans(text, citations);
            expect(
              citations.map(({ start, end }) => text.slice(start, end)),
            ).toEqual(spans);
            expect(citations.map(({ anchor }) => anchor)).toEqual(
              subsections.map(
                (value) => `par_${number}${suffix}-odst_${value}`,
              ),
            );
          },
        ),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );

  test(
    "gazette spans locate the printed work inside surrounding text",
    async () => {
      await assertProperty(
        "gazette spans locate the printed work inside surrounding text",
        fc.property(
          fc.integer({ min: 1, max: 99_999 }),
          fc.integer({ min: 1000, max: 9999 }),
          whitespace,
          safePrefix,
          hostileText,
          (number, year, gap, prefix, suffix) => {
            const printed = `č.${gap}${number}/${year}${gap}Sb.`;
            const text = `${prefix}${printed}; ${suffix}`;
            const expected = {
              eli: `https://www.e-sbirka.cz/eli/cz/sb/${year}/${number}`,
              start: prefix.length,
              end: prefix.length + printed.length,
              jurisdiction: "CZE",
            } as const satisfies LocatedGazetteCitation;
            expect(czech.locateGazetteCitations(text).at(0)).toEqual(expected);
            expect(locateGazetteCitations(text).at(0)).toEqual(expected);
            expect(text.slice(expected.start, expected.end)).toBe(printed);
          },
        ),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );

  test(
    "provision list before an act number gives each printed item that act",
    async () => {
      await assertProperty(
        "provision list before an act number gives each printed item that act",
        fc.property(
          numberedList,
          safePrefix,
          hostileText,
          ({ jurisdiction, items, text: list, act }, prefix, suffix) => {
            const text = `${prefix}${list} ${act}; ${suffix}`;
            const [first] = locateNumberedProvisions(text);
            expect(first?.act).toEqual(
              PROVISION_CITATION_GRAMMARS[jurisdiction]
                .locateGazetteCitations(text)
                .at(0),
            );
            expect(
              first?.provisions.map(({ start, end, anchor }) => ({
                printed: text.slice(start, end),
                anchor,
              })),
            ).toEqual(
              items.map(({ printed, anchor }) => ({ printed, anchor })),
            );
            expect(first?.provisions.at(0)?.start).toBe(prefix.length);
          },
        ),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );

  test(
    "provision list gives its act nothing printed past a break",
    async () => {
      await assertProperty(
        "provision list gives its act nothing printed past a break",
        fc.property(
          numberedList,
          numberedList,
          fc.constantFrom(
            ". ",
            "; ",
            ": ",
            " (",
            " OSŘ, ",
            " podle ",
            " a podle ",
          ),
          (before, list, breaker) => {
            const open = `${before.text}${breaker}`;
            const located = locateNumberedProvisions(
              `${open}${list.text} ${list.act}`,
            );
            expect(located).toHaveLength(1);
            expect(located.at(0)?.provisions.at(0)?.start).toBe(open.length);
            // Neither does an act that only follows in the sentence.
            expect(
              locateNumberedProvisions(`${list.text}${breaker}${list.act}`),
            ).toEqual([]);
          },
        ),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );

  test(
    "adversarial text preserves bounded spans and prefix offset shifts within a runtime bound",
    async () => {
      await assertProperty(
        "adversarial text preserves bounded spans and prefix offset shifts within a runtime bound",
        fc.property(hostileText, safePrefix, (text, prefix) => {
          const provisions = czech.locateAbbreviatedProvisions(text);
          const gazettes = locateGazetteCitations(text);
          expectSpans(text, provisions);
          expectSpans(text, gazettes);
          expectSpans(
            text,
            czech
              .locateNumberedProvisions(text)
              .flatMap(({ provisions: listed }) => listed),
          );
          const shiftedProvisions = [];
          for (const citation of provisions) {
            shiftedProvisions.push({
              ...citation,
              start: citation.start + prefix.length,
              end: citation.end + prefix.length,
            });
          }
          const shiftedGazettes = [];
          for (const citation of gazettes) {
            shiftedGazettes.push({
              ...citation,
              start: citation.start + prefix.length,
              end: citation.end + prefix.length,
            });
          }
          expect(czech.locateAbbreviatedProvisions(prefix + text)).toEqual(
            shiftedProvisions,
          );
          expect(locateGazetteCitations(prefix + text)).toEqual(
            shiftedGazettes,
          );
        }),
        { numRuns: 40, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );
});
