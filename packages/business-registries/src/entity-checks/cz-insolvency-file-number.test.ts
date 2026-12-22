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

  // A counterparty check reports the court by the name the register prints,
  // beside a file number without its prefix; the pair reads as given.
  test.each([
    { courtCode: "Krajský soud v Ostravě", expected: "KSOS" },
    { courtCode: "krajský soud v ostravě", expected: "KSOS" },
    {
      courtCode: "Krajský soud v Ostravě – pobočka v Olomouci",
      expected: "KSOL",
    },
    {
      courtCode: "Krajský soud v Ostravě   -pobočka v Olomouci",
      expected: "KSOL",
    },
    { courtCode: "Městský soud v Praze", expected: "MSPH" },
    { courtCode: "KSLU", expected: "KSUL" },
  ])("reads the court $courtCode", ({ courtCode, expected }) => {
    expect(
      parseCzInsolvencyFileNumber({
        fileNumber: "25 INS 61432/2016",
        courtCode,
      }).unwrap(),
    ).toMatchObject({ courtCode: expected, senate: 25, serial: 61_432 });
  });

  test.each([
    {
      fileNumber: "38 INS 1234/2024",
      fragment: "needs a court code",
      input: "courtCode",
      reason: "missing",
    },
    {
      fileNumber: "KSPH 38 INS 1234/2024",
      courtCode: "MSPH",
      fragment: "different courts",
      input: "courtCode",
      reason: "conflict",
    },
    {
      fileNumber: "KSPH 38 INS 1234/2024",
      courtCode: "Krajský soud v Ostravě",
      fragment: "different courts",
      input: "courtCode",
      reason: "conflict",
    },
    {
      fileNumber: "38 INS 1234/2024",
      courtCode: "Okresní soud v Kladně",
      fragment: "code or name",
      input: "courtCode",
      reason: "unrecognized",
    },
    {
      fileNumber: "XXXX 38 INS 1234/2024",
      fragment: "Czech insolvency court",
      input: "fileNumber",
      reason: "unrecognized",
    },
    {
      fileNumber: "XXXX 38 INS 1234/2024",
      courtCode: "KSPH",
      fragment: "Czech insolvency court",
      input: "fileNumber",
      reason: "unrecognized",
    },
    {
      fileNumber: "KSPH 0 INS 1234/2024",
      fragment: "positive",
      input: "fileNumber",
      reason: "out_of_range",
    },
    {
      fileNumber: "KSPH 38 INS 2147483648/2024",
      fragment: "positive",
      input: "fileNumber",
      reason: "out_of_range",
    },
    {
      fileNumber: "KSPH 38 INS 1234/2007",
      fragment: "2008 or later",
      input: "fileNumber",
      reason: "out_of_range",
    },
    {
      fileNumber: "KSPH 38 ICm 1234/2024",
      fragment: "must contain",
      input: "fileNumber",
      reason: "unrecognized",
    },
    {
      fileNumber: "KSPH 38 INS 1234/24",
      fragment: "four-digit year",
      input: "fileNumber",
      reason: "unrecognized",
    },
    {
      fileNumber: "KSPH 38 INS 1234/2024-B-12",
      fragment: "must contain",
      input: "fileNumber",
      reason: "unrecognized",
    },
  ])(
    "rejects $fileNumber ($fragment)",
    ({ fragment, input, reason, ...fileNumber }) => {
      const result = parseCzInsolvencyFileNumber(fileNumber);
      expect(result.isErr() && result.error.message).toContain(fragment);
      expect(result.isErr() && result.error).toMatchObject({ input, reason });
    },
  );
});
