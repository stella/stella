import { Result } from "better-result";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import type { AgentInputRefusalReason } from "@stll/agent-input";
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { normalizeUnicode } from "@stll/text-normalize";

import { getAresCourtName } from "../ares/court-names.js";
import { EntityCheckInputError } from "./result.js";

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
const FILE_NUMBER_PART_RANGE = {
  sign: "unsigned",
  min: 1,
  max: MAX_ISIR_INTEGER,
} as const;

// The eISIR user guide also prints KSLU for the court abbreviated KSUL
// in the official court directory.
const canonicalCourtCode = (code: string) => {
  const upper = code.trim().toUpperCase();
  return upper === "KSLU" ? "KSUL" : upper;
};

/** A court's name with case, dash style and spacing read away. */
export const normalizeIsirCourtName = (name: string | null): string | null =>
  name === null
    ? null
    : normalizeUnicode(name, "NFC")
        .toLowerCase()
        .replaceAll(/[-–—]/gu, " – ")
        .replaceAll(/\s+/gu, " ")
        .trim();

/**
 * The insolvency court a court input names: its code, or its name as the
 * register prints it (the court a counterparty check reports).
 */
const readCourtCode = (court: string): string | undefined => {
  const code = canonicalCourtCode(court);
  const name = normalizeIsirCourtName(court);
  return COURT_CODES.find(
    (candidate) =>
      candidate === code ||
      normalizeIsirCourtName(getAresCourtName(candidate)) === name,
  );
};

export type CzInsolvencyFileNumber = {
  type: "file-number";
  courtCode: string;
  senate: number;
  serial: number;
  year: number;
};

type FileNumberInput = { fileNumber: string; courtCode?: string | undefined };

const invalidFileNumber = (
  message: string,
  input: "fileNumber" | "courtCode",
  reason: AgentInputRefusalReason,
) => Result.err(new EntityCheckInputError({ message, input, reason }));

export const parseCzInsolvencyFileNumber = ({
  fileNumber,
  courtCode,
}: FileNumberInput): Result<CzInsolvencyFileNumber, EntityCheckInputError> => {
  const parts =
    fileNumber.length <= MAX_FILE_NUMBER_LENGTH
      ? FILE_NUMBER.exec(fileNumber.trim())
      : null;
  if (parts === null) {
    return invalidFileNumber(
      "The file number must contain the senate, INS, number and four-digit year",
      "fileNumber",
      AGENT_INPUT_REFUSAL_REASON.unrecognized,
    );
  }

  const prefix =
    parts[1] === undefined ? undefined : canonicalCourtCode(parts[1]);
  if (prefix !== undefined && !COURT_CODES.some((code) => prefix === code)) {
    return invalidFileNumber(
      "The court code must identify a Czech insolvency court",
      "fileNumber",
      AGENT_INPUT_REFUSAL_REASON.unrecognized,
    );
  }
  const suppliedCourt =
    courtCode === undefined ? undefined : readCourtCode(courtCode);
  if (courtCode !== undefined && suppliedCourt === undefined) {
    return invalidFileNumber(
      "The court must be a Czech insolvency court's code or name",
      "courtCode",
      AGENT_INPUT_REFUSAL_REASON.unrecognized,
    );
  }
  if (
    prefix !== undefined &&
    suppliedCourt !== undefined &&
    prefix !== suppliedCourt
  ) {
    return invalidFileNumber(
      "The court code and the prefix of the file number name different courts",
      "courtCode",
      AGENT_INPUT_REFUSAL_REASON.conflict,
    );
  }
  const court = prefix ?? suppliedCourt;
  if (court === undefined) {
    return invalidFileNumber(
      "The insolvency file number needs a court code",
      "courtCode",
      AGENT_INPUT_REFUSAL_REASON.missing,
    );
  }
  const senate = parseIntegerToken(parts[2], FILE_NUMBER_PART_RANGE);
  const serial = parseIntegerToken(parts[3], FILE_NUMBER_PART_RANGE);
  if (senate.isErr() || serial.isErr()) {
    return invalidFileNumber(
      "The senate and case number must be positive 32-bit integers",
      "fileNumber",
      AGENT_INPUT_REFUSAL_REASON.outOfRange,
    );
  }
  const year = parseIntegerToken(parts[4], {
    sign: "unsigned",
    min: FIRST_INSOLVENCY_YEAR,
  });
  if (year.isErr()) {
    return invalidFileNumber(
      "Use a four-digit insolvency year of 2008 or later",
      "fileNumber",
      AGENT_INPUT_REFUSAL_REASON.outOfRange,
    );
  }
  return Result.ok({
    type: "file-number",
    courtCode: court,
    senate: senate.value,
    serial: serial.value,
    year: year.value,
  });
};
