import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { COUNTRY_ALPHA3_BY_CODE, COUNTRY_CODES } from "@stll/country-codes";
import { assertProperty } from "@stll/property-testing";

import { ABSENT_PLACEHOLDERS } from "./absent";
import { normalizeCountry } from "./country";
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

describe("one country, however a model spells it", () => {
  test("a region's code, a locale tag on it and a one-item list read as the same country", () => {
    assertProperty(
      "a region's code, a locale tag on it and a one-item list read as the same country",
      fc.property(
        regionArb,
        fc.stringMatching(/^[a-z]{2,3}$/u),
        (region, language) => {
          const expected = COUNTRY_ALPHA3_BY_CODE[region];
          for (const spelled of [
            region,
            region.toLowerCase(),
            expected,
            `${language}-${region}`,
            `${language}_${region}`,
            [region],
            [expected.toLowerCase()],
          ]) {
            expect(normalizeCountry(spelled)).toMatchObject({
              ok: true,
              value: { alpha3: expected },
            });
          }
        },
      ),
      { numRuns: 300 },
    );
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
