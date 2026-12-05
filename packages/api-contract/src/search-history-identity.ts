import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import { parseCaseLawDecisionPath } from "./case-law-decision-route";
import type { PublicCountry } from "./public-country-capability";
import { parseStatutePath } from "./statute-route";

/** Codes supported by the persisted search-history country checks. */
export const SEARCH_HISTORY_COUNTRIES = [
  "AUT",
  "BRA",
  "CZE",
  "EU",
  "GBR",
  "HUN",
  "POL",
  "SVK",
  "USA",
] as const satisfies readonly PublicCountry[];

export type SearchHistoryCountry = (typeof SEARCH_HISTORY_COUNTRIES)[number];

export const isSearchHistoryCountry = (
  country: string,
): country is SearchHistoryCountry =>
  SEARCH_HISTORY_COUNTRIES.some((supported) => supported === country);

type SearchHistoryIdentity =
  | { kind: "search"; query: string }
  | { kind: "decision" | "statute"; documentId: string };

/** Repeated searches ignore case, canonical Unicode, and whitespace. */
export const searchHistoryEntryMatch = (entry: SearchHistoryIdentity) => {
  switch (entry.kind) {
    case "search":
      return normalizeUnicode(entry.query, "NFC")
        .trim()
        .replaceAll(/\s+/gu, " ")
        .toLowerCase();
    case "decision":
    case "statute":
      return entry.documentId.trim();
    default:
      entry satisfies never;
      return panic("Unhandled search history identity");
  }
};

/** The country whose law page a recorded decision or statute path opens. */
export const searchHistoryPathCountry = (
  path: string,
): SearchHistoryCountry | null => {
  const country = (
    parseCaseLawDecisionPath(path) ?? parseStatutePath(path)
  )?.country.toUpperCase();
  return country !== undefined && isSearchHistoryCountry(country)
    ? country
    : null;
};
