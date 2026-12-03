import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { isRecord } from "../shared/guards.js";
import type { KrsEntity } from "./types.js";

export type KrsSection<T> =
  | { status: "ok"; value: T }
  | { status: "not-registered" }
  | { status: "not-covered" }
  | {
      status: "unavailable";
      reason: "invalid-response" | "request-failed" | "request-budget";
    };

type Representative = {
  name: string;
  role: string | null;
  suspendedUntil: string | null;
  status: "suspended" | "registered" | null;
};

type Representation = {
  governingBody: string | null;
  signingRule: string | null;
  members: Representative[];
  proxies: Representative[];
};

type FilingMention = {
  sourceType: string;
  scope: "company" | "group";
  filedOn: string | null;
  period: string | null;
};

type ChangeEntry = {
  entryNumber: number;
  enteredOn: string;
  description: string;
  court: string | null;
  fileNumber: string | null;
};

type VersionedName = {
  name: string;
  introducedByEntry: number;
  removedByEntry: number | null;
};

type History = {
  totalEntries: number;
  recentEntries: ChangeEntry[];
  registeredNames: VersionedName[];
};

export type KrsFullDetails = {
  representation: KrsSection<Representation>;
  filingMentions: KrsSection<FilingMention[]>;
  history: KrsSection<History> & { sourceUrl: string };
};

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

// KRS sometimes repeats a PESEL in free-text proxy powers. The structured
// identifier fields are never read, and these fields also omit inline IDs.
const representationText = (value: unknown) =>
  text(value)?.replaceAll(/\b\d(?:[ -]?\d){10}\b/gu, "[identifier omitted]") ??
  null;

const date = (value: unknown): string | null => {
  if (typeof value !== "string" || !/^\d{2}\.\d{2}\.\d{4}$/u.test(value)) {
    return null;
  }
  return Result.try(() =>
    Temporal.PlainDate.from(value.split(".").toReversed().join("-")).toString(),
  ).unwrapOr(null);
};

const invalidResponse = {
  status: "unavailable",
  reason: "invalid-response",
} as const;

const isRepresentationMember = (
  value: unknown,
): value is Record<string, unknown> =>
  isRecord(value) &&
  (text(value["nazwa"]) !== null ||
    (isRecord(value["nazwisko"]) &&
      text(value["nazwisko"]["nazwiskoICzlon"]) !== null &&
      isRecord(value["imiona"]) &&
      text(value["imiona"]["imie"]) !== null));

const representativeName = (value: Record<string, unknown>): string => {
  const givenNames = isRecord(value["imiona"]) ? value["imiona"] : {};
  const surnames = isRecord(value["nazwisko"]) ? value["nazwisko"] : {};
  return (
    text(value["nazwa"]) ??
    [
      text(givenNames["imie"]),
      text(givenNames["imieDrugie"]),
      text(surnames["nazwiskoICzlon"]),
      text(surnames["nazwiskoIICzlon"]),
    ]
      .filter((part) => part !== null)
      .join(" ")
  );
};

const parseRepresentation = (division: unknown): KrsSection<Representation> => {
  if (division === undefined) {
    return { status: "not-covered" };
  }
  if (!isRecord(division)) {
    return invalidResponse;
  }
  const body = division["reprezentacja"];
  const proxies = division["prokurenci"] ?? [];
  if (
    (body !== undefined && !isRecord(body)) ||
    !Array.isArray(proxies) ||
    !proxies.every(isRepresentationMember)
  ) {
    return invalidResponse;
  }
  const members = body?.["sklad"] ?? [];
  if (!Array.isArray(members) || !members.every(isRepresentationMember)) {
    return invalidResponse;
  }
  const governingBody = text(body?.["nazwaOrganu"]);
  const signingRule = representationText(body?.["sposobReprezentacji"]);
  if (
    governingBody === null &&
    signingRule === null &&
    members.length === 0 &&
    proxies.length === 0
  ) {
    return { status: "not-registered" };
  }
  return {
    status: "ok",
    value: {
      governingBody,
      signingRule,
      members: members.map((member): Representative => {
        const suspended = member["czyZawieszona"];
        let status: Representative["status"] = null;
        if (typeof suspended === "boolean") {
          status = suspended ? "suspended" : "registered";
        }
        return {
          name: representativeName(member),
          role: text(member["funkcjaWOrganie"]),
          suspendedUntil: date(member["dataZawieszeniaDo"]),
          status,
        };
      }),
      proxies: proxies.map((proxy): Representative => ({
        name: representativeName(proxy),
        role: representationText(proxy["rodzajProkury"]),
        suspendedUntil: null,
        status: null,
      })),
    },
  };
};

const parseFilingGroup = (
  group: unknown,
  scope: FilingMention["scope"],
): FilingMention[] | null => {
  if (group === undefined) {
    return [];
  }
  if (!isRecord(group)) {
    return null;
  }
  const filings: FilingMention[] = [];
  for (const [sourceType, rows] of Object.entries(group)) {
    if (!sourceType.startsWith("wzmiankaOZlozeniu") || !Array.isArray(rows)) {
      return null;
    }
    for (const row of rows) {
      if (!isRecord(row)) {
        return null;
      }
      const filedOn = date(row["dataZlozenia"]);
      const period = text(row["zaOkresOdDo"]);
      if (filedOn === null && period === null) {
        return null;
      }
      filings.push({ sourceType, scope, filedOn, period });
    }
  }
  return filings;
};

const parseFilingMentions = (
  division: unknown,
): KrsSection<FilingMention[]> => {
  if (division === undefined) {
    return { status: "not-covered" };
  }
  if (!isRecord(division)) {
    return invalidResponse;
  }
  const companyFilings = parseFilingGroup(
    division["wzmiankiOZlozonychDokumentach"],
    "company",
  );
  const groupFilings = parseFilingGroup(
    division["sprawozdaniaGrupyKapitalowej"],
    "group",
  );
  if (companyFilings === null || groupFilings === null) {
    return invalidResponse;
  }
  const value = [...companyFilings, ...groupFilings];
  return value.length === 0
    ? { status: "not-registered" }
    : { status: "ok", value };
};

export const parseKrsCurrentSections = (
  data: unknown,
  entity: KrsEntity,
): Pick<KrsFullDetails, "representation" | "filingMentions"> =>
  isRecord(data)
    ? {
        representation: parseRepresentation(data["dzial2"]),
        filingMentions:
          entity.register === "RejP"
            ? parseFilingMentions(data["dzial3"])
            : ({ status: "not-covered" } as const),
      }
    : { representation: invalidResponse, filingMentions: invalidResponse };

const parseEntryNumber = (value: unknown): number | null => {
  if (typeof value === "string") {
    return parseIntegerToken(value, { sign: "unsigned", min: 1 }).unwrapOr(
      null,
    );
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
};

const readEntries = (value: unknown): ChangeEntry[] | null => {
  if (!Array.isArray(value)) {
    return null;
  }
  const entries: ChangeEntry[] = [];
  const seen = new Set<number>();
  for (const row of value) {
    if (!isRecord(row)) {
      return null;
    }
    const number = parseEntryNumber(row["numerWpisu"]);
    const enteredOn = date(row["dataWpisu"]);
    const description = text(row["opis"]);
    if (
      number === null ||
      seen.has(number) ||
      enteredOn === null ||
      description === null
    ) {
      return null;
    }
    seen.add(number);
    entries.push({
      entryNumber: number,
      enteredOn,
      description,
      court: text(row["oznaczenieSaduDokonujacegoWpisu"]),
      fileNumber: text(row["sygnaturaAktSprawyDotyczacejWpisu"]),
    });
  }
  return entries;
};

const readNames = (value: unknown): VersionedName[] | null => {
  if (!Array.isArray(value)) {
    return null;
  }
  const names: VersionedName[] = [];
  for (const row of value) {
    if (!isRecord(row)) {
      return null;
    }
    const name = text(row["nazwa"]);
    const introducedByEntry = parseEntryNumber(row["nrWpisuWprow"]);
    const removedByEntry = parseEntryNumber(row["nrWpisuWykr"]);
    if (
      name === null ||
      introducedByEntry === null ||
      (row["nrWpisuWykr"] !== undefined &&
        (removedByEntry === null || removedByEntry < introducedByEntry))
    ) {
      return null;
    }
    names.push({ name, introducedByEntry, removedByEntry });
  }
  return names;
};

const HISTORY_ENTRY_LIMIT = 50;

export const parseKrsHistory = (
  response: unknown,
  entity: KrsEntity,
): KrsSection<History> => {
  if (!isRecord(response) || !isRecord(response["odpis"])) {
    return invalidResponse;
  }
  const extract = response["odpis"];
  const header = extract["naglowekP"];
  const data = extract["dane"];
  const division = isRecord(data) ? data["dzial1"] : null;
  const identity = isRecord(division) ? division["danePodmiotu"] : null;
  if (
    !isRecord(header) ||
    header["numerKRS"] !== entity.krsNumber ||
    header["rejestr"] !== entity.register ||
    !isRecord(identity)
  ) {
    return invalidResponse;
  }
  const entries = readEntries(header["wpis"]);
  const names = readNames(identity["nazwa"]);
  if (entries === null || names === null) {
    return invalidResponse;
  }
  const numbers = new Set(entries.map(({ entryNumber }) => entryNumber));
  if (
    names.some(
      ({ introducedByEntry, removedByEntry }) =>
        !numbers.has(introducedByEntry) ||
        (removedByEntry !== null && !numbers.has(removedByEntry)),
    )
  ) {
    return invalidResponse;
  }
  if (entries.length === 0) {
    return { status: "not-registered" };
  }
  return {
    status: "ok",
    value: {
      totalEntries: entries.length,
      recentEntries: entries
        .toSorted((a, b) => b.entryNumber - a.entryNumber)
        .slice(0, HISTORY_ENTRY_LIMIT),
      registeredNames: names,
    },
  };
};
