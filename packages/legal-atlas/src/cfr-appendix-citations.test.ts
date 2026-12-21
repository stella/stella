import { describe, expect, test } from "bun:test";

import { cfrAppendixEli, cfrAppendixIdentifier } from "./cfr-appendix";
import {
  locateCfrAppendices,
  readCfrAppendixCitation,
} from "./cfr-appendix-citations";

const ECFR = "https://www.ecfr.gov/current";

const read = (citation: string) => {
  const outcome = readCfrAppendixCitation(citation);
  return outcome.type === "appendix"
    ? {
        identifier: cfrAppendixIdentifier(outcome.target),
        eli: cfrAppendixEli(outcome.target),
      }
    : outcome.type;
};

describe("readCfrAppendixCitation", () => {
  test.each([
    [
      "12 C.F.R. pt. 1026, Supp. I",
      "Supplement I to Part 1026",
      `${ECFR}/title-12/part-1026/appendix-Supplement%20I%20to%20Part%201026`,
    ],
    [
      "14 C.F.R. pt. 25, app. C",
      "Appendix C to Part 25",
      `${ECFR}/title-14/part-25/appendix-Appendix%20C%20to%20Part%2025`,
    ],
    [
      "29 C.F.R. pt. 1910, subpt. Z, app. A",
      "Appendix A to Subpart Z of Part 1910",
      `${ECFR}/title-29/part-1910/appendix-Appendix%20A%20to%20Subpart%20Z%20of%20Part%201910`,
    ],
    [
      "31 C.F.R. ch. V, app. A",
      "Appendix A to Chapter V",
      `${ECFR}/title-31/appendix-Appendix%20A%20to%20Chapter%20V`,
    ],
    [
      "Appendix A to Chapter V, Title 31",
      "Appendix A to Chapter V",
      `${ECFR}/title-31/appendix-Appendix%20A%20to%20Chapter%20V`,
    ],
    [
      "12 CFR Appendix A to Part 1002",
      "Appendix A to Part 1002",
      `${ECFR}/title-12/part-1002/appendix-Appendix%20A%20to%20Part%201002`,
    ],
    [
      "12 Code of Federal Regulations Part 1026, Supplement I",
      "Supplement I to Part 1026",
      `${ECFR}/title-12/part-1026/appendix-Supplement%20I%20to%20Part%201026`,
    ],
    [
      "12 C.F.R. § 1026 Supp. I.",
      "Supplement I to Part 1026",
      `${ECFR}/title-12/part-1026/appendix-Supplement%20I%20to%20Part%201026`,
    ],
    [
      "15 C.F.R. pt. 740, Supp. No. 1",
      "Supplement No. 1 to Part 740",
      `${ECFR}/title-15/part-740/appendix-Supplement%20No.%201%20to%20Part%20740`,
    ],
    [
      "40 C.F.R. pt. 60, subpt. TTTT, tbl. 1",
      "Table 1 to Subpart TTTT of Part 60",
      `${ECFR}/title-40/part-60/appendix-Table%201%20to%20Subpart%20TTTT%20of%20Part%2060`,
    ],
    [
      "29 C.F.R. pt. 1404, app.",
      "Appendix to Part 1404",
      `${ECFR}/title-29/part-1404/appendix-Appendix%20to%20Part%201404`,
    ],
    [
      "14 C.F.R. pt. 91, SFAR No. 108",
      "Special Federal Aviation Regulation No. 108",
      `${ECFR}/title-14/part-91/appendix-Special%20Federal%20Aviation%20Regulation%20No.%20108`,
    ],
  ])("%s", (citation, identifier, eli) => {
    expect(read(citation.endsWith(".") ? citation : `${citation}.`)).toEqual({
      identifier,
      eli,
    });
    expect(read(citation)).toEqual({ identifier, eli });
    expect(
      [
        ...locateCfrAppendices(`Compare ${citation}; see also 42 USC 1983.`),
      ].map(cfrAppendixEli),
    ).toEqual([eli]);
  });

  test("a citation of a listed alias reaches the alias's own listing", () => {
    expect(read("17 C.F.R. pt. 23, subpt. I, app. 1")).toEqual({
      identifier: "Part 23, Subpart I, Appendix 1",
      eli: `${ECFR}/title-17/part-23/appendix-Part%2023%2C%20Subpart%20I%2C%20Appendix%201`,
    });
  });

  test.each([
    // A kind with no place to put it.
    "12 C.F.R. Supp. I",
    // A subpart with no part.
    "29 C.F.R. subpt. Z, app. A",
    // An SFAR is filed under each part it amends.
    "14 CFR pt. 91, subpt. Z, SFAR No. 108",
    "14 C.F.R. SFAR No. 108",
    // A commentary paragraph inside the supplement.
    "12 C.F.R. pt. 1026, Supp. I, cmt. 18(c)-1",
    // A title past the code's last.
    "51 C.F.R. pt. 1, app. A",
  ])("%s is refused", (citation) => {
    expect(read(citation)).toBe("unplaced");
  });

  test.each([
    "42 U.S.C. § 1983",
    "12 C.F.R. § 1026.18(c)",
    "12 C.F.R. pt. 1026",
    "Truth in Lending Act",
    // The title must open the citation or close it.
    "app. A to 40 C.F.R. pt. 60",
  ])("%s names no appendix", (citation) => {
    expect(read(citation)).toBe("not_appendix");
  });
});

test("the standalone reader requires the entire appendix span", () => {
  const citation = "12 CFR §1026, Supp. I";
  const expected = readCfrAppendixCitation(citation);
  expect(expected.type).toBe("appendix");
  if (expected.type !== "appendix") {
    return;
  }
  for (const suffix of [
    " and the",
    " and the commentary",
    ", the court held",
    ", Appendix A to Chapter V, Title 31",
  ]) {
    const text = citation + suffix;
    expect(readCfrAppendixCitation(text).type).toBe("unplaced");
    expect([...locateCfrAppendices(text)].at(0)).toEqual(expected.target);
  }
});
