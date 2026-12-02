import { Result, TaggedError, type TaggedErrorClass } from "better-result";

import { getAresCourtName } from "../ares/court-names.js";

export const CZ_INSOLVENCY_CASE_TYPE = "INS";
const MAX_FILE_NUMBER_LENGTH = 64;

const FILE_NUMBER =
  /^(?:([A-Z]{4})\s+)?([0-9]{1,10})\s+INS\s+([0-9]{1,10})\s*\/\s*([0-9]{4})$/iu;
// Regional courts and branches in the Ministry's court abbreviation directory.
const COURT_CODES = [
  "MSPH",
  "KSPH",
  "KSCB",
  "KSTB",
  "KSPL",
  "KSKV",
  "KSUL",
  "KSLB",
  "KSHK",
  "KSPA",
  "KSBR",
  "KSJI",
  "KSZL",
  "KSOS",
  "KSOL",
] as const;
export const CZ_INSOLVENCY_COURT_NAMES: readonly string[] =
  COURT_CODES.map(getAresCourtName);
export const MAX_ISIR_INTEGER = 2_147_483_647;
const FIRST_INSOLVENCY_YEAR = 2008;

// The eISIR user guide also prints KSLU for the court abbreviated KSUL
// in the official court directory.
const canonicalCourtCode = (code: string) => {
  const upper = code.trim().toUpperCase();
  return upper === "KSLU" ? "KSUL" : upper;
};

export type CzInsolvencyFileNumber = {
  type: "file-number";
  courtCode: string;
  senate: number;
  serial: number;
  year: number;
};

type FileNumberInput = { fileNumber: string; courtCode?: string | undefined };

const FileNumberErrorBase: TaggedErrorClass<"CzInsolvencyFileNumberError"> =
  TaggedError("CzInsolvencyFileNumberError");

export class CzInsolvencyFileNumberError extends FileNumberErrorBase<{
  message: string;
}> {}

const invalidFileNumber = (message: string) =>
  Result.err(new CzInsolvencyFileNumberError({ message }));

export const parseCzInsolvencyFileNumber = ({
  fileNumber,
  courtCode,
}: FileNumberInput): Result<
  CzInsolvencyFileNumber,
  CzInsolvencyFileNumberError
> => {
  const parts =
    fileNumber.length <= MAX_FILE_NUMBER_LENGTH
      ? FILE_NUMBER.exec(fileNumber.trim())
      : null;
  if (parts === null) {
    return invalidFileNumber(
      "The file number must contain the senate, INS, number and four-digit year",
    );
  }

  const prefix =
    parts[1] === undefined ? undefined : canonicalCourtCode(parts[1]);
  const suppliedCourt =
    courtCode === undefined ? undefined : canonicalCourtCode(courtCode);
  if (
    prefix !== undefined &&
    suppliedCourt !== undefined &&
    prefix !== suppliedCourt
  ) {
    return invalidFileNumber(
      "The court code and the prefix of the file number name different courts",
    );
  }
  const court = prefix ?? suppliedCourt;
  if (court === undefined) {
    return invalidFileNumber("The insolvency file number needs a court code");
  }
  if (!COURT_CODES.some((code) => court === code)) {
    return invalidFileNumber(
      "The court code must identify a Czech insolvency court",
    );
  }
  const senate = Number(parts[2]);
  const serial = Number(parts[3]);
  const year = Number(parts[4]);
  if (
    senate === 0 ||
    senate > MAX_ISIR_INTEGER ||
    serial === 0 ||
    serial > MAX_ISIR_INTEGER
  ) {
    return invalidFileNumber(
      "The senate and case number must be positive 32-bit integers",
    );
  }
  if (year < FIRST_INSOLVENCY_YEAR) {
    return invalidFileNumber(
      "Use a four-digit insolvency year of 2008 or later",
    );
  }
  return Result.ok({
    type: "file-number",
    courtCode: court,
    senate,
    serial,
    year,
  });
};
