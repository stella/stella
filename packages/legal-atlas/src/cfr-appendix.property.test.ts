import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import {
  cfrAppendixEli,
  type CfrAppendixLabel,
  cfrAppendixListing,
  type CfrAppendixParent,
  type CfrAppendixTarget,
  isCfrAppendixTarget,
  parseCfrAppendixIdentifier,
} from "./cfr-appendix";

const LABELS: readonly CfrAppendixLabel[] = [
  "appendix",
  "table",
  "exhibit",
  "figure",
  "supplement",
  "schedule",
  "annex",
  "enclosure",
  "attachment",
  "form",
];

/** Designations of every shape the levels carry: numbers, letters, roman numerals, suffixed, dotted, hyphened. */
const level = fc.oneof(
  fc.integer({ min: 0, max: 99_999 }).map(String),
  fc.constantFrom("A", "B", "Z", "UUU", "TTTT", "V", "XIV", "III", "I"),
  fc.constantFrom("5b", "15c", "101-21", "60.1", "1-A", "3171", "D-E"),
  fc.stringMatching(/^[0-9A-Za-z][0-9A-Za-z.-]{0,8}$/u),
);

const designation = fc.oneof(
  fc.constantFrom(null, "A", "I", "1a", "A-4", "M2", "II-2", "A(1)"),
  fc.constantFrom("No. 1", "Nos. 1-3", "1 and 2", "I through VIII", "A, B"),
  fc.constantFrom("1 (North)", "3b (South)", "D-D-1", "K-L"),
  fc.stringMatching(/^[0-9A-Z][0-9A-Za-z.-]{0,6}$/u),
);

const parent: fc.Arbitrary<CfrAppendixParent> = fc.oneof(
  level.map((part) => ({ level: "part" as const, part })),
  fc
    .tuple(level, level)
    .map(([subpart, part]) => ({ level: "subpart" as const, subpart, part })),
  level.map((chapter) => ({ level: "chapter" as const, chapter })),
  fc.tuple(level, fc.option(level)).map(([subchapter, chapter]) => ({
    level: "subchapter" as const,
    subchapter,
    chapter,
  })),
  level.map((subtitle) => ({ level: "subtitle" as const, subtitle })),
);

const title = fc.integer({ min: 1, max: 50 });

const target: fc.Arbitrary<CfrAppendixTarget> = fc.oneof(
  fc
    .record({
      title,
      label: fc.constantFrom(...LABELS),
      plural: fc.boolean(),
      designation,
      parent,
    })
    .map((fields) => ({ kind: "labelled" as const, ...fields })),
  fc
    .record({
      title,
      number: fc.oneof(
        fc.integer({ min: 1, max: 999 }).map(String),
        fc.constantFrom("36-7", "50-2"),
      ),
      part: level,
    })
    .map((fields) => ({ kind: "sfar" as const, ...fields })),
);

describe("CFR appendix identifier properties", () => {
  test(
    "a target composes an identifier that reads back to it",
    async () => {
      await assertProperty(
        "a target composes an identifier that reads back to it",
        fc.property(target, (cited) => {
          expect(isCfrAppendixTarget(cited)).toBe(true);
          const { identifier, part } = cfrAppendixListing(cited);
          expect(
            parseCfrAppendixIdentifier(cited.title, part, identifier),
          ).toEqual(cited);
          const prefix = `https://www.ecfr.gov/current/title-${String(cited.title)}`;
          const appendix = `appendix-${encodeURIComponent(identifier)}`;
          expect(cfrAppendixEli(cited)).toBe(
            part === null
              ? `${prefix}/${appendix}`
              : `${prefix}/part-${encodeURIComponent(part)}/${appendix}`,
          );
        }),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );

  test(
    "any identifier reads to nothing or to a target that composes it",
    async () => {
      await assertProperty(
        "any identifier reads to nothing or to a target that composes it",
        fc.property(
          title,
          fc.option(level),
          fc.oneof(
            fc.string({ maxLength: 80 }),
            target.map((cited) => cfrAppendixListing(cited).identifier),
          ),
          (cited, filedPart, identifier) => {
            const read = parseCfrAppendixIdentifier(
              cited,
              filedPart,
              identifier,
            );
            if (read !== null) {
              expect(cfrAppendixListing(read)).toEqual({
                identifier,
                part: filedPart,
              });
            }
          },
        ),
        { seed: propertySeed() },
      );
    },
    propertyTestTimeout(10_000),
  );
});
