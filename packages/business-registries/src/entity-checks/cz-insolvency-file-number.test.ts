import { describe, expect, test } from "bun:test";

import { parseCzInsolvencyFileNumber } from "./cz-insolvency-file-number.js";

describe("Czech insolvency file numbers", () => {
  test.each([
    { fileNumber: "KSPH 38 INS 1234/2024" },
    { fileNumber: "  ksph 038 ins 001234 / 2024  " },
    { fileNumber: "38 INS 1234/2024", courtCode: "ksph" },
    { fileNumber: "KSPH 38 INS 1234/2024", courtCode: "KSPH" },
  ])("normalizes $fileNumber", (input) => {
    expect(parseCzInsolvencyFileNumber(input).unwrap()).toEqual({
      type: "file-number",
      courtCode: "KSPH",
      senate: 38,
      serial: 1234,
      year: 2024,
    });
  });

  test("distinguishes the Prague municipal court from the regional court", () => {
    expect(
      parseCzInsolvencyFileNumber({
        fileNumber: "MSPH 60 INS 1234 / 2024",
      }).unwrap(),
    ).toMatchObject({ courtCode: "MSPH", senate: 60 });
  });

  test.each([
    { fileNumber: "38 INS 1234/2024", fragment: "needs a court code" },
    {
      fileNumber: "KSPH 38 INS 1234/2024",
      courtCode: "MSPH",
      fragment: "different courts",
    },
    { fileNumber: "XXXX 38 INS 1234/2024", fragment: "Czech insolvency court" },
    { fileNumber: "KSPH 0 INS 1234/2024", fragment: "positive" },
    { fileNumber: "KSPH 38 INS 2147483648/2024", fragment: "positive" },
    { fileNumber: "KSPH 38 INS 1234/2007", fragment: "2008 or later" },
    { fileNumber: "KSPH 38 ICm 1234/2024", fragment: "must contain" },
    { fileNumber: "KSPH 38 INS 1234/24", fragment: "four-digit year" },
    { fileNumber: "KSPH 38 INS 1234/2024-B-12", fragment: "must contain" },
  ])("rejects $fileNumber ($fragment)", ({ fragment, ...input }) => {
    const result = parseCzInsolvencyFileNumber(input);
    expect(result.isErr() && result.error.message).toContain(fragment);
  });
});
