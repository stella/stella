import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { keepsRulingIdentity } from "@/api/lib/case-law/ruling-identity-match";

type Ruling = {
  chamber: number;
  register: string;
  number: number;
  year: number;
  part: string | null;
  ordinal: number | null;
};

const COUNTRIES = {
  CZE: {
    registers: ["Cdo", "Tdo", "Co", "To"],
    docket: ({ chamber, register, number, year }: Ruling) =>
      `${chamber} ${register} ${number}/${year}`,
  },
  SVK: {
    registers: ["Obo", "Cdo", "Co", "To"],
    docket: ({ chamber, register, number, year }: Ruling) =>
      `${chamber}${register}/${number}/${year}`,
  },
} as const;

const PARTS = ["I", "II", "III", "IV"] as const;

/** The parts of a ruling from small ranges, so that near twins are common. */
const rulingOf = (registers: readonly string[]): fc.Arbitrary<Ruling> =>
  fc.record({
    chamber: fc.integer({ min: 1, max: 32 }),
    register: fc.constantFrom(...registers),
    number: fc.integer({ min: 1, max: 9999 }),
    year: fc.integer({ min: 1994, max: 2026 }),
    part: fc.option(fc.constantFrom(...PARTS)),
    ordinal: fc.option(fc.integer({ min: 1, max: 3 })),
  });

/** Changes one thing that makes it another ruling. */
const otherThan = (ruling: Ruling, registers: readonly string[]) =>
  fc.oneof(
    fc
      .integer({ min: 1, max: 32 })
      .filter((chamber) => chamber !== ruling.chamber)
      .map((chamber) => ({ ...ruling, chamber })),
    fc
      .constantFrom(...registers)
      .filter((register) => register !== ruling.register)
      .map((register) => ({ ...ruling, register })),
    fc
      .integer({ min: 1, max: 9999 })
      .filter((number) => number !== ruling.number)
      .map((number) => ({ ...ruling, number })),
    fc
      .integer({ min: 1994, max: 2026 })
      .filter((year) => year !== ruling.year)
      .map((year) => ({ ...ruling, year })),
    fc
      .constantFrom(...PARTS)
      .filter((part) => part !== ruling.part)
      .map((part) => ({ ...ruling, part, ordinal: null })),
    fc.constant({
      ...ruling,
      ordinal: ruling.ordinal === null ? null : ruling.ordinal + 1,
      part: ruling.ordinal === null ? "V" : ruling.part,
    }),
  );

for (const [country, { registers, docket }] of Object.entries(COUNTRIES)) {
  const printed = (ruling: Ruling, caseNumber = docket(ruling)) => ({
    country,
    court: "Court",
    caseNumber:
      ruling.part === null ? caseNumber : `${caseNumber} - ${ruling.part}.`,
    decisionDate: "2026-12-01",
    ecli:
      ruling.ordinal === null
        ? null
        : `ECLI:XX:C:${ruling.year}:${ruling.number}.${ruling.ordinal}`,
  });

  test(`${country}: printed parts survive storage normalization`, async () => {
    await assertProperty(
      `${country}: printed parts survive storage normalization`,
      fc.property(
        rulingOf(registers),
        rulingOf(registers),
        (ruling, joined) => {
          const base = docket(ruling);
          const stored = printed({ ...ruling, part: "I" });
          const incoming = { ...stored, caseNumber: base };
          for (const label of [
            base,
            `${base}-33`,
            `${base}, ${docket(joined)}`,
          ]) {
            for (const tail of [" - I.", " I.", " (I)"]) {
              const printedCaseNumber = label + tail;
              expect(
                keepsRulingIdentity(stored, incoming, { printedCaseNumber }),
              ).toBe(true);
              expect(
                keepsRulingIdentity(
                  { ...stored, caseNumber: printedCaseNumber },
                  incoming,
                  { printedCaseNumber: label + tail.replace("I", "II") },
                ),
              ).toBe(false);
            }
          }
          const pair = { ...stored, caseNumber: `${base} - I., II.` };
          expect(
            keepsRulingIdentity(pair, incoming, {
              printedCaseNumber: `${base} - II., I.`,
            }),
          ).toBe(true);
          expect(
            keepsRulingIdentity(pair, incoming, {
              printedCaseNumber: `${base} - II., III.`,
            }),
          ).toBe(false);
        },
      ),
    );
  });

  test(`${country}: another ruling is never taken for the stored one`, async () => {
    await assertProperty(
      `${country}: another ruling is never taken for the stored one`,
      fc.property(
        rulingOf(registers).chain((stored) =>
          fc.tuple(fc.constant(stored), otherThan(stored, registers)),
        ),
        ([stored, other]) => {
          const before = printed(stored);
          const after = printed(other);
          expect(keepsRulingIdentity(before, after)).toBe(false);
          expect(
            keepsRulingIdentity(before, {
              ...after,
              caseNumber: `${after.caseNumber}, ${docket(stored)}`,
            }),
          ).toBe(false);
        },
      ),
    );
  });

  test(`${country}: the same ruling is kept in each spelling`, async () => {
    await assertProperty(
      `${country}: the same ruling is kept in each spelling`,
      fc.property(
        rulingOf(registers),
        rulingOf(registers),
        fc.integer({ min: 1, max: 999 }),
        (ruling, joined, sheet) => {
          const stored = printed(ruling);
          for (const caseNumber of [
            stored.caseNumber.toUpperCase(),
            stored.caseNumber.replaceAll(" ", "  "),
            stored.caseNumber.replaceAll(" ", "\u{A0}"),
          ]) {
            expect(keepsRulingIdentity(stored, { ...stored, caseNumber })).toBe(
              true,
            );
          }
          const whole = printed({ ...ruling, part: null });
          for (const caseNumber of [
            `${whole.caseNumber}-${sheet}`,
            `${whole.caseNumber}, ${docket(joined)}`,
          ]) {
            const longer = { ...whole, caseNumber };
            expect(keepsRulingIdentity(whole, longer)).toBe(true);
            expect(keepsRulingIdentity(longer, whole)).toBe(true);
          }
        },
      ),
    );
  });
}
