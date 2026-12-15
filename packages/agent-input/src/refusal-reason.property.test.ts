import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { COUNTRY_ALPHA3_BY_CODE, COUNTRY_CODES } from "@stll/country-codes";
import { assertProperty } from "@stll/property-testing";
import { foldToAscii } from "@stll/text-normalize";

import { ABSENT_PLACEHOLDERS } from "./absent";
import {
  COUNTRY_NEGATION_WORDS,
  countryNameSpellings,
  normalizeCountry,
} from "./country";
import { normalizeEnumValue } from "./enum-value";
import { isAgentInputRefusalReason } from "./normalized";
import { normalizeAgentInput } from "./schema";

const wordArb = fc.stringMatching(/^[a-z][a-z0-9]{1,7}$/u);
const identifierArb = fc
  .array(wordArb, { minLength: 1, maxLength: 4 })
  .map((words) => words.join("_"));

/** One identifier's words, joined the way some convention joins them. */
const SPELLINGS = [
  (words: readonly string[]) => words.join(" "),
  (words: readonly string[]) => words.join("-"),
  (words: readonly string[]) => words.join("."),
  (words: readonly string[]) => words.join(" ").toUpperCase(),
  (words: readonly string[]) =>
    words
      .map((word, index) =>
        index === 0
          ? word
          : `${word.at(0)?.toUpperCase() ?? ""}${word.slice(1)}`,
      )
      .join(""),
  (words: readonly string[]) =>
    words
      .map((word) => `${word.at(0)?.toUpperCase() ?? ""}${word.slice(1)}`)
      .join(""),
] as const;

const separatorFree = (value: string): string =>
  value.toLowerCase().replaceAll(/[\s_.-]+/gu, "");

describe("closed values read across word separators", () => {
  test("an allowed value rewritten in another separator convention reads as that value", () => {
    assertProperty(
      "an allowed value rewritten in another separator convention reads as that value",
      fc.property(
        fc.uniqueArray(identifierArb, { minLength: 1, maxLength: 5 }),
        fc.nat(),
        fc.constantFrom(...SPELLINGS),
        (allowed, pick, spell) => {
          const target = allowed[pick % allowed.length] ?? "";
          const spelled = spell(target.split("_"));
          const sameKey = allowed.filter(
            (value) => separatorFree(value) === separatorFree(target),
          );
          const read = normalizeEnumValue(spelled, allowed);
          if (sameKey.length === 1) {
            expect(read).toMatchObject({ ok: true, value: target });
          } else {
            expect(read.ok ? read.value : read.reason).toBeOneOf([
              ...sameKey,
              "ambiguous",
            ]);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  test("two allowed values that differ only by separators ask instead of picking one", () => {
    assertProperty(
      "two allowed values that differ only by separators ask instead of picking one",
      fc.property(
        fc.array(wordArb, { minLength: 2, maxLength: 4 }),
        (words) => {
          const allowed = [words.join("_"), words.join("-")];
          const read = normalizeEnumValue(words.join(" "), allowed);
          expect(read).toMatchObject({ ok: false, reason: "ambiguous" });
        },
      ),
      { numRuns: 200 },
    );
  });
});

const regionArb = fc.constantFrom(...COUNTRY_CODES);

/** Languages and the region each is most at home in, as CLDR's likely
 *  subtags have it. */
const HOME_LANGUAGES = [
  ["cs", "CZ"],
  ["sk", "SK"],
  ["de", "DE"],
  ["pl", "PL"],
  ["hu", "HU"],
  ["fr", "FR"],
  ["it", "IT"],
  ["es", "ES"],
  ["nl", "NL"],
  ["sv", "SE"],
  ["da", "DK"],
  ["fi", "FI"],
  ["ro", "RO"],
  ["hr", "HR"],
  ["sl", "SI"],
  ["en", "US"],
  ["ja", "JP"],
] as const;

describe("one country, however a model spells it", () => {
  test("a region's code and a one-item list read as the same country", () => {
    assertProperty(
      "a region's code and a one-item list read as the same country",
      fc.property(regionArb, (region) => {
        const expected = COUNTRY_ALPHA3_BY_CODE[region];
        for (const spelled of [
          region,
          region.toLowerCase(),
          expected,
          [region],
          [expected.toLowerCase()],
        ]) {
          expect(normalizeCountry(spelled)).toMatchObject({
            ok: true,
            value: { alpha3: expected },
          });
        }
      }),
      { numRuns: 300 },
    );
  });

  test("a language tag reads its region only where the region is the language's home", () => {
    assertProperty(
      "a language tag reads its region only where the region is the language's home",
      fc.property(
        fc.constantFrom(...HOME_LANGUAGES),
        fc.constantFrom(...HOME_LANGUAGES),
        fc.constantFrom("-", "_"),
        fc.constantFrom("lower-upper", "lower", "upper"),
        ([language, home], [, region], separator, casing) => {
          const tag = {
            lower: `${language}${separator}${region.toLowerCase()}`,
            upper: `${language.toUpperCase()}${separator}${region}`,
            "lower-upper": `${language}${separator}${region}`,
          }[casing];
          const read = normalizeCountry(tag);
          if (home === region) {
            expect(read).toMatchObject({
              ok: true,
              value: { alpha3: COUNTRY_ALPHA3_BY_CODE[region] },
            });
          } else {
            expect(read).toMatchObject({ ok: false, reason: "ambiguous" });
            expect(!read.ok && read.hint).toContain(
              COUNTRY_ALPHA3_BY_CODE[region],
            );
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("no input containing a negation word reads as a country", () => {
    assertProperty(
      "no input containing a negation word reads as a country",
      fc.property(
        fc.constantFrom(...COUNTRY_NEGATION_WORDS),
        fc.oneof(
          regionArb,
          regionArb.map((region) => COUNTRY_ALPHA3_BY_CODE[region]),
          fc.constantFrom("EU", "Czechia", "Slovakia", "Česko", "Germany"),
        ),
        fc.constantFrom("-", " ", "_", " - ", ". "),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (word, country, separator, after, upper, asList) => {
          const spelled = after
            ? `${country}${separator}${word}`
            : `${upper ? word.toUpperCase() : word}${separator}${country}`;
          const read = normalizeCountry(asList ? [spelled] : spelled);
          expect(read.ok).not.toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  test("no country name the reader knows holds a negation word", () => {
    const negation: ReadonlySet<string> = new Set(COUNTRY_NEGATION_WORDS);
    const negated = [...countryNameSpellings()].flatMap(([name]) => {
      const words = foldToAscii(name)
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter((word) => word.length > 0);
      return words.length > 1 && words.some((word) => negation.has(word))
        ? [name]
        : [];
    });
    expect(negated).toEqual([]);
  });

  test("two different countries in one input ask with both named", () => {
    assertProperty(
      "two different countries in one input ask with both named",
      fc.property(
        regionArb,
        regionArb,
        fc.constantFrom(",", ", ", "/", " / ", ";", " and ", "&"),
        (first, second, separator) => {
          const firstCode = COUNTRY_ALPHA3_BY_CODE[first];
          const secondCode = COUNTRY_ALPHA3_BY_CODE[second];
          fc.pre(firstCode !== secondCode);
          for (const spelled of [
            `${first}${separator}${second}`,
            `${firstCode}${separator}${secondCode}`,
            [first, second],
          ]) {
            const read = normalizeCountry(spelled);
            expect(read).toMatchObject({ ok: false, reason: "ambiguous" });
            expect(!read.ok && read.hint).toContain(firstCode);
            expect(!read.ok && read.hint).toContain(secondCode);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

/** Optional properties of every closed kind a schema infers. */
const OPTIONAL_KINDS = {
  section: { type: "string", enum: ["court_reasoning", "whole_text"] },
  page: { type: "integer", minimum: 1 },
  full: { type: "boolean" },
  since: { type: "string", format: "date" },
} as const;

const placeholderArb = fc
  .tuple(
    fc.constantFrom(...ABSENT_PLACEHOLDERS, "", " "),
    fc.constantFrom("", " ", "\t"),
    fc.boolean(),
  )
  .map(
    ([word, pad, upper]) => `${pad}${upper ? word.toUpperCase() : word}${pad}`,
  );

describe("a placeholder in a closed property", () => {
  test("a placeholder reads as left out only where leaving the property out means no filter", () => {
    const CURSOR_KEYWORD = "x-test-cursor";
    assertProperty(
      "a placeholder reads as left out only where leaving the property out means no filter",
      fc.property(
        fc.uniqueArray(identifierArb, { minLength: 1, maxLength: 4 }),
        fc.option(fc.constantFrom("all", "any", "none"), { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom(...ABSENT_PLACEHOLDERS, ""),
        (values, placeholderValue, hasDefault, withCursor, placeholder) => {
          const allowed =
            placeholderValue === undefined
              ? values
              : [...values, placeholderValue];
          // The exact allowed word is that value, not a placeholder.
          fc.pre(!allowed.includes(placeholder));
          const read = normalizeAgentInput({
            cursorKeyword: CURSOR_KEYWORD,
            schema: {
              type: "object",
              properties: {
                field: {
                  type: "string",
                  enum: allowed,
                  ...(hasDefault ? { default: allowed[0] } : {}),
                },
                cursor: { type: "string", [CURSOR_KEYWORD]: true },
              },
            },
            value: {
              field: placeholder,
              ...(withCursor ? { cursor: "issued" } : {}),
            },
          });
          if (!hasDefault && placeholderValue === undefined && !withCursor) {
            expect(read).toMatchObject({ ok: true });
            expect(read.ok && read.value).not.toHaveProperty("field");
          } else {
            expect(read).toMatchObject({
              ok: false,
              issues: [{ path: "field", reason: "ambiguous" }],
            });
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("a placeholder in an optional closed property of a read is left out, and asked about where required", () => {
    assertProperty(
      "a placeholder in an optional closed property of a read is left out, and asked about where required",
      fc.property(
        fc.constantFrom(...Object.keys(OPTIONAL_KINDS)),
        placeholderArb,
        (key, placeholder) => {
          const schema = {
            type: "object",
            properties: OPTIONAL_KINDS,
          };
          const read = normalizeAgentInput({
            schema,
            value: { [key]: placeholder },
          });
          expect(read).toMatchObject({ ok: true, value: {} });

          const required = normalizeAgentInput({
            schema: { ...schema, required: [key] },
            value: { [key]: placeholder },
          });
          expect(required).toMatchObject({
            ok: false,
            issues: [{ path: key, reason: "missing" }],
          });

          const write = normalizeAgentInput({
            placeholders: "ask",
            schema,
            value: { [key]: placeholder },
          });
          expect(write).toMatchObject({
            ok: false,
            issues: [{ path: key, reason: "missing" }],
          });
        },
      ),
      { numRuns: 300 },
    );
  });

  test("every issue a schema walk reports carries a closed reason", () => {
    assertProperty(
      "every issue a schema walk reports carries a closed reason",
      fc.property(
        fc.dictionary(
          fc.constantFrom(...Object.keys(OPTIONAL_KINDS)),
          fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)),
        ),
        (value) => {
          const read = normalizeAgentInput({
            schema: { type: "object", properties: OPTIONAL_KINDS },
            value,
          });
          for (const issue of read.ok ? [] : read.issues) {
            expect(isAgentInputRefusalReason(issue.reason)).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
