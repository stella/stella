import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import { NS_CASE_TYPES } from "./constants.js";
import { InfoSoudParseError } from "./errors.js";
import {
  formatSpisZnCanonical,
  formatSpisZnCompact,
  parseSpisZn,
  SPIS_ZN_WITHOUT_COURT_PATTERN,
  splitSpisZnAndCourtQuery,
  toInfoSoudRequestBody,
} from "./spis-zn.js";

const caseNumber = fc.record({
  cisloSenatu: fc.integer({ min: 1, max: 999 }),
  druhVeci: fc.constantFrom("T", "C", "Cdo", "Tdo", "ICdo", "Co", "Nc"),
  bcVec: fc.integer({ min: 1, max: 999_999 }),
  rocnik: fc.integer({ min: 1000, max: 9999 }),
});
const spacing = fc.constantFrom(" ", "  ", "\t", "\n", "\u00a0", "\u202f");

test(
  "case-number spellings retain their canonical identity",
  async () => {
    await assertProperty(
      "case-number spellings retain their canonical identity",
      fc.property(
        caseNumber,
        spacing,
        fc.constantFrom("/", "_", " "),
        (parts, gap, separator) => {
          const canonical = formatSpisZnCanonical(parts);
          const parsed = parseSpisZn(canonical);
          expect(parsed).toMatchObject({
            ...parts,
            druhVeci: parts.druhVeci.toUpperCase(),
          });
          const spelling = `${gap}${parts.cisloSenatu}${gap}${parts.druhVeci.toLowerCase()}${gap}${parts.bcVec}${separator}${gap}${parts.rocnik}${gap}`;
          expect(parseSpisZn(spelling)).toEqual(parsed);
          expect(parseSpisZn(formatSpisZnCanonical(parsed))).toEqual(parsed);
          expect(parseSpisZn(formatSpisZnCompact(parsed))).toEqual(parsed);
          expect(
            formatSpisZnCanonical(parseSpisZn(formatSpisZnCanonical(parsed))),
          ).toBe(formatSpisZnCanonical(parsed));
        },
      ),
      { seed: propertySeed() },
    );
  },
  propertyTestTimeout(5000),
);

test(
  "explicit courts override register inference and route all case fields",
  async () => {
    await assertProperty(
      "explicit courts override register inference and route all case fields",
      fc.property(caseNumber, (parts) => {
        const fields = {
          bcVec: String(parts.bcVec),
          cisloSenatu: String(parts.cisloSenatu),
          druhVeci: parts.druhVeci.toUpperCase(),
          rocnik: String(parts.rocnik),
        };
        const text = formatSpisZnCanonical(parts);
        for (const [court, selector] of [
          ["NS", { typOrganizace: "NEJVYSSI" }],
          ["KSSEMOC", { druhOrganizace: "KSSEMOS" }],
          ["MSPHAAB", { druhOrganizace: "MSPHAAB" }],
          ["VSSEMOC", { druhOrganizace: "VSSEMOL" }],
          ["VSSTCAB", { druhOrganizace: "VSPHAAB" }],
          ["OSPHA09", { okresniSoud: "OSPHA09" }],
        ] as const) {
          const parsed = parseSpisZn(`${text} ${court}`);
          expect(parsed.courtCode).toBe(court);
          expect(toInfoSoudRequestBody(parsed)).toEqual({
            ...fields,
            ...selector,
          });
          expect(toInfoSoudRequestBody(parsed, "NS")).toEqual({
            ...fields,
            typOrganizace: "NEJVYSSI",
          });
          expect(toInfoSoudRequestBody(parsed, " ospha09 ")).toEqual({
            ...fields,
            okresniSoud: "OSPHA09",
          });
        }
      }),
    );
  },
  propertyTestTimeout(5000),
);

test(
  "every declared supreme register infers the court without overriding an explicit one",
  async () => {
    await assertProperty(
      "every declared supreme register infers the court without overriding an explicit one",
      fc.property(caseNumber, (parts) => {
        for (const registry of NS_CASE_TYPES) {
          const text = `${parts.cisloSenatu}${registry.toLowerCase()}${parts.bcVec}/${parts.rocnik}`;
          expect(parseSpisZn(text)).toEqual({
            ...parts,
            druhVeci: registry,
            courtCode: "NS",
          });
          expect(parseSpisZn(`${text} OSPHA09`)).toEqual({
            ...parts,
            druhVeci: registry,
            courtCode: "OSPHA09",
          });
        }
      }),
    );
  },
  propertyTestTimeout(5000),
);

test(
  "court queries preserve the entire trailing name and leave the docket parseable",
  async () => {
    await assertProperty(
      "court queries preserve the entire trailing name and leave the docket parseable",
      fc.property(
        caseNumber,
        spacing,
        fc.constantFrom(
          "Okresní soud v Mělníku",
          "Krajský soud v Ústí nad Labem",
          "Vrchní soud v Olomouci",
          "Městský soud v Praze",
        ),
        (parts, gap, courtQuery) => {
          const docket = formatSpisZnCompact(parts);
          const split = splitSpisZnAndCourtQuery(
            `${gap}${docket}${gap}${courtQuery}${gap}`,
          );
          expect(split).toEqual({ spisZn: docket, courtQuery });
          expect(parseSpisZn(split.spisZn)).toEqual(parseSpisZn(docket));
        },
      ),
    );
  },
  propertyTestTimeout(5000),
);

test(
  "malformed year widths and surrounding words are rejected as case numbers",
  async () => {
    await assertProperty(
      "malformed year widths and surrounding words are rejected as case numbers",
      fc.property(caseNumber, (parts) => {
        const head = `${parts.cisloSenatu} ${parts.druhVeci} ${parts.bcVec}/`;
        for (const year of [
          String(parts.rocnik).slice(1),
          `${parts.rocnik}0`,
          `x${parts.rocnik}`,
        ]) {
          expect(() => parseSpisZn(`${head}${year}`)).toThrow(
            InfoSoudParseError,
          );
        }
        const text = formatSpisZnCanonical(parts);
        for (const entry of [
          `rozsudek ${text}`,
          `${text} rozsudek`,
          `${text}/1`,
          `${text} XXUNKNOWN`,
        ]) {
          expect(() => parseSpisZn(entry)).toThrow(InfoSoudParseError);
        }
      }),
    );
  },
  propertyTestTimeout(5000),
);

/** The published grammar with whatever may follow it. */
const PUBLISHED_WITH_TAIL = new RegExp(
  `^(?<spis>${SPIS_ZN_WITHOUT_COURT_PATTERN.source.slice(1, -1)})${String.raw`(?:\s+(?<tail>.+))?$`}`,
  "u",
);

const piece = fc.constantFrom(
  ..."1 2 0 2024 C a / _ - NS OSPHA01".split(" "),
  " ",
  "  ",
  "\n",
  "\t",
  "\u00a0",
  "\u2028",
);
const nearlyCaseNumber = fc
  .tuple(
    fc.constantFrom("", "21 C 12", "21 C 12/2024", "3Tdo7_2020"),
    fc.array(piece, { maxLength: 8 }),
  )
  .map(([start, pieces]) => start + pieces.join(""));

const parsedOrNull = (text: string) => {
  try {
    return parseSpisZn(text);
  } catch (error) {
    expect(error).toBeInstanceOf(InfoSoudParseError);
    return null;
  }
};

test(
  "a text is read as by the published grammar",
  async () => {
    await assertProperty(
      "a text is read as by the published grammar",
      fc.property(nearlyCaseNumber, (text) => {
        if (parsedOrNull(text)?.courtCode === undefined) {
          expect(parsedOrNull(text) !== null).toBe(
            SPIS_ZN_WITHOUT_COURT_PATTERN.test(text.trim()),
          );
        }
        const read = PUBLISHED_WITH_TAIL.exec(text.trim())?.groups;
        expect(splitSpisZnAndCourtQuery(text)).toEqual(
          read === undefined
            ? { spisZn: text.trim() }
            : { courtQuery: read["tail"]?.trim(), spisZn: read["spis"] ?? "" },
        );
      }),
      { numRuns: 2000, seed: propertySeed() },
    );
  },
  propertyTestTimeout(5000),
);

// Read in one way, this many blanks take well under a millisecond. Read in
// every way they can be divided, they take minutes.
const BLANKS = " ".repeat(500_000);

test.each([
  ["before the year", `1 a 1${BLANKS}x`],
  ["after the year", `1 a 1/2024${BLANKS}x\nx`],
])("a long run of blanks %s is read once", (_, text) => {
  expect(parsedOrNull(text)).toBeNull();
  expect(splitSpisZnAndCourtQuery(text)).toEqual({ spisZn: text });
});
