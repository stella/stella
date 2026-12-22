import { expect, test } from "bun:test";
import fc from "fast-check";

import {
  EU_PRIMARY_WORKS,
  parseEuWorkIdentifier,
} from "@stll/legal-atlas/eu-provision-citations";
import { locateGazetteCitations } from "@stll/legal-atlas/provision-citation-grammars";
import { assertProperty } from "@stll/property-testing";

import { corpusActAddress, normalizeLibraryEli } from "./act-address";

const digits = (value: number) => String(value).padStart(4, "0");

/** Addresses the citation grammars themselves give an act. */
const corpusEli = fc.oneof(
  fc
    .record({
      number: fc.integer({ min: 1, max: 9999 }),
      year: fc.integer({ min: 1993, max: 2025 }),
      gazette: fc.constantFrom("Sb.", "Z. z."),
    })
    .map(
      ({ number, year, gazette }) =>
        locateGazetteCitations(
          `zák. č. ${String(number)}/${String(year)} ${gazette}`,
        ).at(0)?.eli ?? "",
    ),
  fc
    .record({
      number: fc.integer({ min: 1, max: 9999 }),
      year: fc.integer({ min: 1958, max: 2025 }),
      kind: fc.constantFrom("L", "R"),
    })
    .map(
      ({ number, year, kind }) =>
        parseEuWorkIdentifier(`3${String(year)}${kind}${digits(number)}`)
          ?.eli ?? "",
    ),
  fc.constantFrom(...Object.values(EU_PRIMARY_WORKS).map(({ eli }) => eli)),
);

test("a cited act's stored address leads back to its corpus address, from any form", async () => {
  await assertProperty(
    "library.act-address.round-trip",
    fc.property(corpusEli, (eli) => {
      const stored = normalizeLibraryEli(eli);
      expect(stored).toStartWith("eli/");
      expect(normalizeLibraryEli(stored)).toBe(stored);
      expect(normalizeLibraryEli(`/${stored}`)).toBe(stored);
      expect(corpusActAddress(stored)?.eli).toBe(eli);
      expect(corpusActAddress(eli)).toEqual(corpusActAddress(stored));
    }),
  );
});

test("an earlier Slovak collection segment names the same act", () => {
  expect(corpusActAddress("eli/sk/zb/2090/12")).toEqual(
    corpusActAddress("eli/sk/zz/2090/12"),
  );
  expect(normalizeLibraryEli("eli/sk/zb/2090/12")).toBe("eli/sk/zz/2090/12");
});

test("an address of an unknown publisher has no corpus address", () => {
  expect(corpusActAddress("eli/xx/abc/2090/12")).toBeNull();
});
