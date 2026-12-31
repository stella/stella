import { NS_CASE_TYPES } from "./constants.js";
import {
  classifyCourtCode,
  isCourtCode,
  resolveCourtCodeAlias,
} from "./courts.js";
import { InfoSoudParseError } from "./errors.js";
import type { SpisZn } from "./types.js";

const SPIS_ZN_START = String.raw`(?<cisloSenatu>\d{1,15})\s*(?<druhVeci>[A-Za-z]+)\s*(?<bcVec>\d{1,15})`;
const SPIS_ZN_YEAR = String.raw`(?<rocnik>[1-9]\d{3})`;

// The blanks stand inside each choice, so a run of them is read in one way.
const SPIS_ZN_BODY = String.raw`${SPIS_ZN_START}(?:\s*[/_]\s*|\s+)${SPIS_ZN_YEAR}`;

/**
 * For inputs that carry the court in a separate field. Published in a tool's
 * input schema, where another spelling of the same rule counts as another
 * rule, so it keeps its own. It reads a run of blanks in several ways: check
 * the length of a text first.
 */
export const SPIS_ZN_WITHOUT_COURT_PATTERN: RegExp = new RegExp(
  String.raw`^${SPIS_ZN_START}\s*(?:[/_]\s*|\s+)${SPIS_ZN_YEAR}$`,
  "u",
);

const SPIS_ZN_PATTERN = new RegExp(
  String.raw`^${SPIS_ZN_BODY}(?:\s+(?<courtCode>[A-Z][A-Z0-9]{1,9}))?$`,
  "u",
);

const SPIS_ZN_WITH_TAIL_PATTERN = new RegExp(
  String.raw`^(?<spis>${SPIS_ZN_BODY})(?:\s+(?<tail>\S.*))?$`,
  "u",
);

export const parseSpisZn = (value: string): SpisZn => {
  const match = SPIS_ZN_PATTERN.exec(value.trim());
  if (!match?.groups) {
    throw new InfoSoudParseError(
      `Cannot parse spisová značka: ${JSON.stringify(value)}`,
    );
  }

  const druhVeciGroup = match.groups["druhVeci"];
  if (!druhVeciGroup) {
    throw new InfoSoudParseError("Missing druhVeci in spisová značka");
  }

  const druhVeci = druhVeciGroup.toUpperCase();
  const explicitCourtCode = match.groups["courtCode"]?.toUpperCase();
  if (explicitCourtCode && !isCourtCode(explicitCourtCode)) {
    throw new InfoSoudParseError(
      `Invalid embedded court code in spisová značka: ${JSON.stringify(explicitCourtCode)}`,
    );
  }

  const courtCode =
    explicitCourtCode ?? (NS_CASE_TYPES.has(druhVeci) ? "NS" : undefined);

  return {
    bcVec: Number(match.groups["bcVec"]),
    cisloSenatu: Number(match.groups["cisloSenatu"]),
    courtCode,
    druhVeci,
    rocnik: Number(match.groups["rocnik"]),
  };
};

export const splitSpisZnAndCourtQuery = (
  value: string,
): { courtQuery?: string | undefined; spisZn: string } => {
  const match = SPIS_ZN_WITH_TAIL_PATTERN.exec(value.trim());
  if (!match?.groups) {
    return { spisZn: value.trim() };
  }

  const spisZn = match.groups["spis"];
  if (!spisZn) {
    return { spisZn: value.trim() };
  }

  return {
    courtQuery: match.groups["tail"]?.trim(),
    spisZn: spisZn.trim(),
  };
};

export const formatSpisZnCanonical = ({
  bcVec,
  cisloSenatu,
  druhVeci,
  rocnik,
}: SpisZn): string => `${cisloSenatu} ${druhVeci} ${bcVec}/${rocnik}`;

export const formatSpisZnCompact = ({
  bcVec,
  cisloSenatu,
  druhVeci,
  rocnik,
}: SpisZn): string => `${cisloSenatu}${druhVeci}${bcVec}_${rocnik}`;

export const toInfoSoudRequestBody = (
  spisZn: SpisZn,
  courtCode?: string,
): Record<string, string> => {
  const resolvedCourtCode = courtCode ?? spisZn.courtCode;
  const requestBody: Record<string, string> = {
    bcVec: String(spisZn.bcVec),
    cisloSenatu: String(spisZn.cisloSenatu),
    druhVeci: spisZn.druhVeci,
    rocnik: String(spisZn.rocnik),
  };

  if (!resolvedCourtCode) {
    return requestBody;
  }

  const normalizedCode = resolveCourtCodeAlias(resolvedCourtCode);
  const courtType = classifyCourtCode(normalizedCode);

  if (courtType === "NS") {
    requestBody["typOrganizace"] = "NEJVYSSI";
    return requestBody;
  }

  if (courtType === "KS" || courtType === "MS" || courtType === "VS") {
    requestBody["druhOrganizace"] = normalizedCode;
    return requestBody;
  }

  requestBody["okresniSoud"] = normalizedCode;
  return requestBody;
};
