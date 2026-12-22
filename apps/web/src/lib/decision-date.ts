import type { createFormatter } from "use-intl/core";

import { parsePlainDate, Temporal } from "@stll/time";

import { parseDeterministicDate } from "@/lib/deterministic-date";

type IntlFormatter = ReturnType<typeof createFormatter>;

/** A decision's calendar date as the API's point-in-time query value. */
export const decisionDateToIso = (
  value: Date | string | null,
): string | null => {
  if (value === null) {
    return null;
  }
  const date = parseDeterministicDate(value);
  return date === null ? null : date.toISOString().slice(0, 10);
};

/** A legal decision date as a medium date in UTC, or null when none is stored. */
export const formatDecisionDate = (
  value: Date | string | null,
  format: IntlFormatter,
): string | null => {
  if (value === null) {
    return null;
  }
  const date = parseDeterministicDate(value);
  return date === null
    ? null
    : format.dateTime(date, { dateStyle: "medium", timeZone: "UTC" });
};

/** The calendar day a stored decision date names; null when none is stored. */
export const parseDecisionDate = (
  value: Date | string | null,
): Temporal.PlainDate | null => {
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    const plainDate = parsePlainDate(value);
    if (plainDate !== null) {
      return plainDate;
    }
  }
  const instantDate = parseDeterministicDate(value);
  return instantDate === null
    ? null
    : Temporal.Instant.fromEpochMilliseconds(instantDate.getTime())
        .toZonedDateTimeISO("UTC")
        .toPlainDate();
};

/**
 * A calendar year as the reader's locale writes it, never grouped: a year is
 * an identifier rather than a quantity, so "2 020" is wrong everywhere, while
 * Eastern Arabic-Indic digits are right in the locales that use them. Without
 * this a chart shows its counts in one numbering system and its axis in
 * another.
 */
export const formatYear = (format: IntlFormatter, year: number): string =>
  format.number(year, { useGrouping: false });

/** The calendar year a decision was handed down; null when undated. */
export const decisionYear = (value: string | null): number | null =>
  parseDecisionDate(value)?.year ?? null;
