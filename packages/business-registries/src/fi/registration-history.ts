import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  hasOptionalString,
  isOptionalArrayOf,
  isRecord,
} from "../shared/guards.js";

// https://avoindata.prh.fi/en/info/swagger-ui — PRH does return some
// earlier rows, but does not publish coverage for that period.
export const PUBLICATION_START = "2014-11-07";

type Notice = {
  registrationDate: string;
  recordNumber: string;
  typeOfRegistration?: string;
  entryCodes?: string[];
};

type RegisteredNotices = {
  businessId: { value: string };
  lastModified: string;
  publicNotices: Notice[];
};

const isDate = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  Result.isOk(Result.try(() => Temporal.PlainDate.from(value)));

const isNotice = (value: unknown): boolean =>
  isRecord(value) &&
  isDate(value["registrationDate"]) &&
  typeof value["recordNumber"] === "string" &&
  value["recordNumber"].trim() !== "" &&
  hasOptionalString(value, "typeOfRegistration") &&
  isOptionalArrayOf(value["entryCodes"], (code) => typeof code === "string");

export const isRegisteredNotices = (
  value: unknown,
): value is RegisteredNotices =>
  isRecord(value) &&
  isRecord(value["businessId"]) &&
  typeof value["businessId"]["value"] === "string" &&
  typeof value["lastModified"] === "string" &&
  isDate(value["lastModified"].slice(0, 10)) &&
  Array.isArray(value["publicNotices"]) &&
  value["publicNotices"].every(isNotice);

export type RegistrationHistory = {
  sourceUrl: string;
  retrievedAt: string;
  coverageFrom: string;
  excludesPrivateTraders: true;
} & (
  | { status: "ok"; asOf: string; notices: Notice[] }
  | {
      status: "outside-publication-window" | "no-covered-notices";
      asOf: string;
    }
  | { status: "unavailable"; asOf: null }
);

export const coveredNotices = (rows: Notice[]): Notice[] => {
  // PRH can repeat a notice verbatim. Preserve distinct entries sharing a
  // record number, and return only the published notification metadata.
  const notices = new Map<string, Notice>();
  for (const {
    registrationDate,
    recordNumber,
    typeOfRegistration,
    entryCodes,
  } of rows) {
    if (registrationDate < PUBLICATION_START) {
      continue;
    }
    const notice = {
      registrationDate,
      recordNumber,
      ...(typeOfRegistration === undefined ? {} : { typeOfRegistration }),
      ...(entryCodes === undefined ? {} : { entryCodes }),
    };
    notices.set(JSON.stringify(notice), notice);
  }
  return [...notices.values()].toSorted((a, b) =>
    b.registrationDate.localeCompare(a.registrationDate),
  );
};
