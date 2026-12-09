import { describe, expect, test } from "bun:test";

import { normalizeUnicode } from "@stll/text-normalize";

import {
  readPrintedDocket,
  stripCitationPrefix,
  US_DOCKET_LABELS,
} from "./citation-prefix.js";

describe("the bare case number behind a citation prefix", () => {
  test.each([
    ["sp. zn. 21 Cdo 1234/2020", "21 Cdo 1234/2020"],
    ["sp.zn.: 38Csp/281/2025", "38Csp/281/2025"],
    ["sp. zn 5Obdo/23/2016", "5Obdo/23/2016"],
    ["sen. zn. 29 NSČR 55/2013", "29 NSČR 55/2013"],
    ["č. j. 4 Tdo 1323/2020-906", "4 Tdo 1323/2020-906"],
    ["č.j. 5 As 123/2020", "5 As 123/2020"],
    ["čj. 5 As 123/2020", "5 As 123/2020"],
    ["č. k. 4 Obo 48/02", "4 Obo 48/02"],
    ["sygn. akt II CSK 123/20", "II CSK 123/20"],
    ["Sygn. akt: I FSK 1261/07", "I FSK 1261/07"],
    // A doubled abbreviation dot, in any prefix.
    ["sygn.. I Ca 45/11", "I Ca 45/11"],
    ["sygn... akt II CSK 123/20", "II CSK 123/20"],
    ["sp.. zn.. 21 Cdo 1234/2020", "21 Cdo 1234/2020"],
    ["č.. j. 4 Tdo 1323/2020-906", "4 Tdo 1323/2020-906"],
    ["č. k.. 4 Obo 48/02", "4 Obo 48/02"],
    ["sen.. zn.. 29 NSČR 55/2013", "29 NSČR 55/2013"],
    // An ellipsis after an undotted prefix reads as its dots.
    ["sp. zn... 21 Cdo 1234/2020", "21 Cdo 1234/2020"],
  ])("%p reads as %p", (citationText, bare) => {
    expect(stripCitationPrefix(citationText)).toBe(bare);
  });

  test("strips a prefix whose caron is decomposed", () => {
    // The spelling 4 Tdo 348/2023 actually carries: "č" as U+0063 U+030C.
    const decomposed = normalizeUnicode("č. j. 4 Tdo 1323/2020-906", "NFD");
    expect(decomposed).not.toBe("č. j. 4 Tdo 1323/2020-906");
    expect(stripCitationPrefix(decomposed)).toBe("4 Tdo 1323/2020-906");
  });

  test("keeps a number that carries no prefix", () => {
    expect(stripCitationPrefix("I. ÚS 1135/17")).toBe("I. ÚS 1135/17");
  });

  test("spans a line wrap inside the number", () => {
    expect(stripCitationPrefix("sp. zn. 21\nCdo 1234/2020")).toBe(
      "21\nCdo 1234/2020",
    );
  });
});

describe("the bare docket behind a published US label", () => {
  test.each(US_DOCKET_LABELS)("%p keeps the complete number", (prefix) => {
    expect(readPrintedDocket(`${prefix} 6,783`).key).toBe("6,783");
  });

  test("recognizes no label inside unrelated words or where it carries no number", () => {
    expect(readPrintedDocket("Docketing 24-1648").number).toBe(
      "Docketing 24-1648",
    );
    expect(readPrintedDocket("No. pending").number).toBe("No. pending");
    expect(readPrintedDocket("no21-123").number).toBe("no21-123");
  });

  test.each([
    ["Docket Nos, No, 12-345", "12-345"],
    ["(No. 12-345)", "12-345"],
    ["No. 12-345. (CON)", "12-345"],
    ["No. ２１-１２３", "21-123"],
    ["No. ５, Orig.", "5 orig"],
    ["no.21‑123", "21-123"],
    ["No.1", "1"],
    ["no.8", "8"],
  ])(
    "%j preserves its printing and normalizes to the same bare key",
    (original, key) => {
      expect(readPrintedDocket(original)).toMatchObject({ original, key });
      expect(readPrintedDocket(key).key).toBe(key);
    },
  );

  test.each(["(No. 12-345 (CON))", "No. 12-345. (CON)"])(
    "%j keeps the qualifier with its docket",
    (original) => {
      expect(readPrintedDocket(original)).toMatchObject({
        original,
        key: "12-345",
        suffixQualifiers: [{ type: "docket-suffix", value: "(CON)" }],
      });
    },
  );
});
