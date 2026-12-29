import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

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
import { AGENT_INPUT_ABSENCE_KEY, normalizeAgentInput } from "./schema";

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
  test("an allowed value rewritten in another separator convention reads as that value", async () => {
    await assertProperty(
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

  test("two allowed values that differ only by separators ask instead of picking one", async () => {
    await assertProperty(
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

/** Every two-letter subtag, real, retired or unassigned, beside a few
 *  three-letter ones that are or look like country codes. */
const languageSubtagArb = fc.oneof(
  fc.stringMatching(/^[a-z]{2}$/u),
  fc.constantFrom("cs", "sk", "de", "en", "fr", "nl", "nb", "no", "sv", "pt"),
  // Ukrainian: `uk` is only a spelling of the United Kingdom, whose code is GB.
  fc.constant("uk"),
  fc.constantFrom("in", "iw", "ji", "mo", "und", "alb", "bih", "geo", "cze"),
);

describe("one country, however a model spells it", () => {
  test("a region's code and a one-item list read as the same country", async () => {
    await assertProperty(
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

  test("a language tag reads as its region only where CLDR has the two agree", async () => {
    await assertProperty(
      "a language tag reads as its region only where CLDR has the two agree",
      fc.property(
        languageSubtagArb,
        regionArb,
        fc.constantFrom("-", "_"),
        fc.constantFrom("canonical", "lower", "upper"),
        (language, region, separator, casing) => {
          const tag = {
            canonical: `${language}${separator}${region}`,
            lower: `${language}${separator}${region.toLowerCase()}`,
            upper: `${language.toUpperCase()}${separator}${region}`,
          }[casing];
          const read = normalizeCountry(tag);
          const home = new Intl.Locale(language).maximize();
          const main = new Intl.Locale(`und-${region}`).maximize();
          const livesIn = home.language === language && home.region === region;
          const agrees = livesIn || main.language === language;
          const canonical = Intl.getCanonicalLocales(language)[0] === language;
          const expected = COUNTRY_ALPHA3_BY_CODE[region];
          const named = normalizeCountry(language);
          const isHomeTag =
            casing === "canonical" &&
            named.ok &&
            home.language === language &&
            named.value.alpha2 === home.region;
          const code = language.toUpperCase();
          const isCountryCode =
            named.ok &&
            (named.value.alpha2 === code || named.value.alpha3 === code);
          const namesAnother =
            isCountryCode && named.value.alpha3 !== expected && !isHomeTag;
          if (canonical && agrees && !namesAnother) {
            expect(read).toMatchObject({
              ok: true,
              value: { alpha3: expected },
            });
          } else {
            expect(read.ok).toBe(false);
          }
        },
      ),
      { numRuns: 2000 },
    );
  });

  test("the tag of Ukrainian in Ukraine reads as Ukraine", () => {
    expect(normalizeCountry("uk-UA")).toMatchObject({
      ok: true,
      value: { alpha3: "UKR" },
    });
  });

  test("no input containing a negation word reads as a country", async () => {
    await assertProperty(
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

  test("two different countries in one input ask with both named", async () => {
    await assertProperty(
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
  section: {
    type: "string",
    enum: ["court_reasoning", "whole_text"],
    [AGENT_INPUT_ABSENCE_KEY]: "no_filter",
  },
  page: { type: "integer", minimum: 1, [AGENT_INPUT_ABSENCE_KEY]: "no_filter" },
  full: { type: "boolean", [AGENT_INPUT_ABSENCE_KEY]: "no_filter" },
  since: {
    type: "string",
    format: "date",
    [AGENT_INPUT_ABSENCE_KEY]: "no_filter",
  },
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
  test("a placeholder reads as left out only where the property declares that absence means no filter", async () => {
    const CURSOR_KEYWORD = "x-test-cursor";
    await assertProperty(
      "a placeholder reads as left out only where the property declares that absence means no filter",
      fc.property(
        fc.record({
          kind: fc.constantFrom("enum", "integer", "boolean", "date", "uuid"),
          absence: fc.constantFrom(undefined, "no_filter", "derived"),
          allowsPlaceholder: fc.boolean(),
          hasDefault: fc.boolean(),
          withCursor: fc.boolean(),
          nesting: fc.constantFrom(
            "root",
            "object",
            "items",
            "ref",
            "nullable",
          ),
          placeholder: fc.constantFrom(...ABSENT_PLACEHOLDERS, " "),
        }),
        ({
          kind,
          absence,
          allowsPlaceholder,
          hasDefault,
          withCursor,
          nesting,
          placeholder,
        }) => {
          const allowed = allowsPlaceholder ? ["one", "any"] : ["one", "two"];
          fc.pre(!allowed.includes(placeholder));
          const type = {
            enum: { type: "string", enum: allowed },
            integer: { type: "integer" },
            boolean: { type: "boolean" },
            date: { type: "string", format: "date" },
            uuid: { type: "string", format: "uuid" },
          }[kind];
          const declared = {
            ...(hasDefault ? { default: "one" } : {}),
            ...(absence === undefined
              ? {}
              : { [AGENT_INPUT_ABSENCE_KEY]: absence }),
          };
          const field = {
            root: { ...type, ...declared },
            object: { ...type, ...declared },
            items: { ...type, ...declared },
            ref: { $ref: "#/$defs/field" },
            nullable: { anyOf: [type, { type: "null" }], ...declared },
          }[nesting];
          const object = {
            type: "object",
            properties: {
              field,
              cursor: { type: "string", [CURSOR_KEYWORD]: true },
            },
          };
          const value = {
            field: placeholder,
            ...(withCursor ? { cursor: "issued" } : {}),
          };
          const { schema, sent, path } = {
            root: { schema: object, sent: value, path: "field" },
            ref: { schema: object, sent: value, path: "field" },
            nullable: { schema: object, sent: value, path: "field" },
            object: {
              schema: { type: "object", properties: { outer: object } },
              sent: { outer: value },
              path: "outer.field",
            },
            items: {
              schema: {
                type: "object",
                properties: { list: { type: "array", items: object } },
              },
              sent: { list: [value] },
              path: "list.0.field",
            },
          }[nesting];
          const read = normalizeAgentInput({
            cursorKeyword: CURSOR_KEYWORD,
            schema: {
              ...schema,
              $defs: { field: { ...type, ...declared } },
            },
            value: sent,
          });
          const isNoFilter =
            absence === "no_filter" &&
            !hasDefault &&
            !withCursor &&
            !(kind === "enum" && allowsPlaceholder);
          if (isNoFilter) {
            expect(read).toMatchObject({ ok: true });
            expect(JSON.stringify(read.ok && read.value)).not.toContain(
              "field",
            );
          } else {
            expect(read).toMatchObject({
              ok: false,
              issues: [{ path, reason: "ambiguous" }],
            });
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("an empty string in an optional property is an omission, as null is", () => {
    for (const declared of [
      {},
      { default: "one" },
      { [AGENT_INPUT_ABSENCE_KEY]: "derived" },
    ]) {
      expect(
        normalizeAgentInput({
          schema: {
            type: "object",
            properties: {
              field: { type: "string", enum: ["one", "any"], ...declared },
            },
          },
          value: { field: "" },
        }),
      ).toMatchObject({ ok: true, value: {} });
    }
  });

  test("a placeholder in a no-filter property of a read is left out, and asked about where required", async () => {
    await assertProperty(
      "a placeholder in a no-filter property of a read is left out, and asked about where required",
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

  test("every issue a schema walk reports carries a closed reason", async () => {
    await assertProperty(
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
