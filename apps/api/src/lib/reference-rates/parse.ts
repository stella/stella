import { Result, TaggedError } from "better-result";

import { load } from "@stll/html";
import { Temporal } from "@stll/time";

import { REFERENCE_RATE_MAX_CHANGES } from "@/api/lib/reference-rates/series";
import type { ReferenceRateSeriesDefinition } from "@/api/lib/reference-rates/series";

/** One published rate change: the rate applies from this day until the next. */
export type ParsedRateChange = {
  /** ISO date (YYYY-MM-DD). */
  effectiveFrom: string;
  /** Percent per year in canonical decimal form (`4`, `3.65`, `-0.1`). */
  ratePercent: string;
};

export class ReferenceRateParseError extends TaggedError(
  "ReferenceRateParseError",
)<{
  message: string;
}> {}

const fail = (message: string) =>
  Result.err(new ReferenceRateParseError({ message }));

const PERCENT = /^(?<sign>-?)(?<whole>\d{1,2})(?:[.,](?<fraction>\d{1,4}))?$/u;

/** Drops a decimal fraction's trailing zeros, in one pass. */
export const trimTrailingZeros = (digits: string): string => {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") {
    end -= 1;
  }
  return digits.slice(0, end);
};

/**
 * The canonical form of a published percentage: a dot, no trailing fraction
 * zeros, no negative zero. Returns null for anything that is not a plain
 * percentage below 100 with at most four decimals.
 */
export const canonicalPercent = (text: string): string | null => {
  const groups = PERCENT.exec(text.trim())?.groups;
  if (groups === undefined) {
    return null;
  }
  const digits = groups["whole"] ?? "";
  // At most two digits: a leading zero before another digit is dropped.
  const whole =
    digits.length === 2 && digits.startsWith("0") ? digits.slice(1) : digits;
  const fraction = trimTrailingZeros(groups["fraction"] ?? "");
  const magnitude = fraction === "" ? whole : `${whole}.${fraction}`;
  return magnitude === "0" || groups["sign"] === ""
    ? magnitude
    : `-${magnitude}`;
};

const isoDate = (text: string): string | null => {
  const parsed = Result.try(() => Temporal.PlainDate.from(text));
  return Result.isError(parsed) ? null : parsed.value.toString();
};

/** Dates strictly ascending and enough of them for a complete history. */
const checkHistory = (
  changes: readonly ParsedRateChange[],
  definition: Pick<ReferenceRateSeriesDefinition, "minimumChanges">,
): Result<readonly ParsedRateChange[], ReferenceRateParseError> => {
  if (changes.length > REFERENCE_RATE_MAX_CHANGES) {
    return fail(
      `The history lists ${String(changes.length)} changes; at most ${String(REFERENCE_RATE_MAX_CHANGES)} are expected`,
    );
  }
  if (changes.length < definition.minimumChanges) {
    return fail(
      `The history lists ${String(changes.length)} changes; at least ${String(definition.minimumChanges)} are expected`,
    );
  }
  for (const [index, change] of changes.entries()) {
    const previous = changes[index - 1];
    if (
      previous !== undefined &&
      previous.effectiveFrom >= change.effectiveFrom
    ) {
      return fail(
        `The history is not in date order at ${change.effectiveFrom}`,
      );
    }
  }
  return Result.ok(changes);
};

/**
 * ČNB's repo history: a header line, then `YYYYMMDD|rate` with a decimal
 * comma, one line per change.
 */
export const parseCnbRepoHistory = (
  text: string,
  definition: Pick<ReferenceRateSeriesDefinition, "minimumChanges">,
): Result<readonly ParsedRateChange[], ReferenceRateParseError> => {
  const lines = text
    .replace(/^﻿/u, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const [header, ...rows] = lines;
  if (header === undefined || !header.startsWith("PLATNA_OD|")) {
    return fail("The ČNB repo history has no PLATNA_OD header");
  }
  const changes: ParsedRateChange[] = [];
  for (const row of rows) {
    const match = /^(?<y>\d{4})(?<m>\d{2})(?<d>\d{2})\|(?<rate>[^|]+)$/u.exec(
      row,
    );
    const groups = match?.groups;
    const effectiveFrom =
      groups === undefined
        ? null
        : isoDate(
            `${groups["y"] ?? ""}-${groups["m"] ?? ""}-${groups["d"] ?? ""}`,
          );
    const ratePercent =
      groups === undefined ? null : canonicalPercent(groups["rate"] ?? "");
    if (effectiveFrom === null || ratePercent === null) {
      return fail(`The ČNB repo history has an unreadable line: ${row}`);
    }
    changes.push({ effectiveFrom, ratePercent });
  }
  return checkHistory(changes, definition);
};

/**
 * The ECB Data Portal's SDMX CSV: a header naming the columns, then one
 * observation per line. Only TIME_PERIOD and OBS_VALUE are read.
 */
export const parseEcbSeriesCsv = (
  text: string,
  definition: Pick<ReferenceRateSeriesDefinition, "minimumChanges">,
): Result<readonly ParsedRateChange[], ReferenceRateParseError> => {
  const lines = text
    .replace(/^﻿/u, "")
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "");
  const [header, ...rows] = lines;
  if (header === undefined) {
    return fail("The ECB series is empty");
  }
  const columns = header.split(",");
  const dateColumn = columns.indexOf("TIME_PERIOD");
  const valueColumn = columns.indexOf("OBS_VALUE");
  if (dateColumn === -1 || valueColumn === -1) {
    return fail("The ECB series has no TIME_PERIOD or OBS_VALUE column");
  }
  const changes: ParsedRateChange[] = [];
  for (const row of rows) {
    // SDMX CSV quotes nothing in these numeric series; a quoted cell would
    // shift columns, so it is refused rather than split.
    if (row.includes('"')) {
      return fail(`The ECB series has a quoted line: ${row}`);
    }
    const cells = row.split(",");
    const effectiveFrom = isoDate(cells[dateColumn] ?? "");
    const ratePercent = canonicalPercent(cells[valueColumn] ?? "");
    if (
      cells.length !== columns.length ||
      effectiveFrom === null ||
      ratePercent === null
    ) {
      return fail(`The ECB series has an unreadable line: ${row}`);
    }
    changes.push({ effectiveFrom, ratePercent });
  }
  return checkHistory(changes, definition);
};

/** A table cell's text without the typographic spaces and joiners around it. */
const cellText = (text: string): string =>
  text.replace(/[\s\u2060]/gu, "").replace("\u2212", "-");

/** The first half-year the Bundesbank's table lists. */
const BASE_RATE_FIRST_LISTED = "2002-07-01";

/**
 * The Bundesbank's base-rate page: a table headed `aktueller Stand` and
 * `gültig ab`, newest first, one `1,27 %` and `01.07.2025` row per calendar
 * half-year. A negative rate carries a typographic minus sign. A half-year
 * missing from the table is refused: its rate cannot be told from the page.
 */
export const parseBundesbankBaseRate = (
  text: string,
  definition: Pick<ReferenceRateSeriesDefinition, "minimumChanges">,
): Result<readonly ParsedRateChange[], ReferenceRateParseError> => {
  const $ = load(text);
  const tables = $("table")
    .toArray()
    .map((table) =>
      $(table)
        .find("tr")
        .toArray()
        .map((row) =>
          $(row)
            .find("th, td")
            .toArray()
            .map((cell) => cellText($(cell).text())),
        ),
    )
    .filter(([header]) => header?.join("|") === "aktuellerStand|gültigab");
  const [table, ...others] = tables;
  if (table === undefined || others.length > 0) {
    return fail(
      `The Bundesbank page has ${String(tables.length)} base-rate tables; one is expected`,
    );
  }
  const changes: ParsedRateChange[] = [];
  for (const cells of table.slice(1).toReversed()) {
    const [rate, date] = cells;
    const groups = /^(?<d>\d{2})\.(?<m>\d{2})\.(?<y>\d{4})$/u.exec(
      date ?? "",
    )?.groups;
    const effectiveFrom =
      groups === undefined
        ? null
        : isoDate(
            `${groups["y"] ?? ""}-${groups["m"] ?? ""}-${groups["d"] ?? ""}`,
          );
    const ratePercent =
      rate?.endsWith("%") === true ? canonicalPercent(rate.slice(0, -1)) : null;
    if (cells.length !== 2 || effectiveFrom === null || ratePercent === null) {
      return fail(
        `The Bundesbank table has an unreadable row: ${cells.join("|")}`,
      );
    }
    const previous = changes.at(-1);
    const expected =
      previous === undefined
        ? Temporal.PlainDate.from(BASE_RATE_FIRST_LISTED)
        : Temporal.PlainDate.from(previous.effectiveFrom).add({ months: 6 });
    if (effectiveFrom !== expected.toString()) {
      return fail(
        `The Bundesbank table lists ${effectiveFrom} where ${expected.toString()} is expected`,
      );
    }
    changes.push({ effectiveFrom, ratePercent });
  }
  return checkHistory(changes, definition);
};
