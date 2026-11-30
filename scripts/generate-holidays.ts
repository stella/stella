#!/usr/bin/env bun
/**
 * Regenerates `packages/deadlines/src/holidays.generated.ts`, the public
 * holiday table behind `@stll/deadlines`, from the pinned snapshot under
 * `packages/deadlines/data/holidays/`:
 *
 * - `holidays.json`: public holidays per jurisdiction, year and ISO date,
 *   exported from the `holidays` package by
 *   `packages/deadlines/scripts/export-holidays.py`. MIT; notice in `LICENSE`.
 * - `provenance.json`: the exporter's package version and settings, and the
 *   SHA-256 of `holidays.json`.
 *
 * The snapshot must hash to the digest in `provenance.json`; its years must
 * be exactly the exported ranges; every date must be a real ISO date inside
 * its year; every name must be non-blank and free of the "; " list separator;
 * dates and names must be sorted and unique. Any violation fails generation.
 * A passing check shows the table is reproducible from the snapshot. The
 * statutory oracle in `holiday-calendar.test.ts` and the reviewed
 * `HOLIDAY_COVERAGE` bounds decide what is verified.
 *
 * Modes:
 *   (default)  regenerate and compare with the committed file; exit 1 on drift
 *   --check    the same, explicitly
 *   --write    overwrite the committed file
 *
 * Pure and offline. The snapshot itself is refreshed manually with
 * `uv run --script packages/deadlines/scripts/export-holidays.py`, never in CI.
 */
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/node";

import {
  formattedLikeRepository,
  writeOrCheckArtifacts,
} from "./generated-artifacts";

const REPO_ROOT = path.join(import.meta.dir, "..");
export const HOLIDAYS_DATA_DIR = path.join(
  REPO_ROOT,
  "packages/deadlines/data/holidays",
);
export const HOLIDAYS_OUTPUT_PATH = path.join(
  REPO_ROOT,
  "packages/deadlines/src/holidays.generated.ts",
);
export const HOLIDAYS_SNAPSHOT_FILE = "holidays.json";
export const HOLIDAYS_PROVENANCE_FILE = "provenance.json";

const namesSchema = v.array(v.string());
const snapshotSchema = v.record(
  v.string(),
  v.record(v.string(), v.record(v.string(), namesSchema)),
);
const yearRangeSchema = v.object({
  firstYear: v.pipe(v.number(), v.integer()),
  lastYear: v.pipe(v.number(), v.integer()),
});
const provenanceSchema = v.object({
  holidays: v.object({
    package: v.literal("holidays"),
    version: v.string(),
    license: v.literal("MIT"),
  }),
  settings: v.object({
    categories: v.array(v.string()),
    language: v.string(),
    years: v.record(v.string(), yearRangeSchema),
  }),
  snapshot: v.object({
    file: v.literal(HOLIDAYS_SNAPSHOT_FILE),
    sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  }),
});

type Snapshot = v.InferOutput<typeof snapshotSchema>;
type Provenance = v.InferOutput<typeof provenanceSchema>;

export type HolidayInputFiles = {
  readonly snapshot: string;
  readonly provenance: string;
};

export type ValidatedHolidays = {
  readonly provenance: Provenance;
  readonly snapshot: Snapshot;
  readonly snapshotSha256: string;
};

/** Code-unit order: independent of the machine's locale. */
const compareText = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

const isRealIsoDateIn = (isoDate: string, year: number): boolean => {
  const match = ISO_DATE.exec(isoDate);
  if (match === null || Number(match[1]) !== year) {
    return false;
  }
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === isoDate
  );
};

const requireSorted = (
  label: string,
  values: readonly string[],
  compare: (left: string, right: string) => number = compareText,
): void => {
  for (let at = 1; at < values.length; at++) {
    const previous = values[at - 1] ?? "";
    const current = values[at] ?? "";
    if (compare(previous, current) >= 0) {
      panic(`${label} must be sorted and unique: ${previous}, ${current}`);
    }
  }
};

const compareYears = (left: string, right: string): number =>
  Number(left) - Number(right);

export const readHolidayInputFiles = async (): Promise<HolidayInputFiles> => ({
  snapshot: await readFile(
    path.join(HOLIDAYS_DATA_DIR, HOLIDAYS_SNAPSHOT_FILE),
    "utf-8",
  ),
  provenance: await readFile(
    path.join(HOLIDAYS_DATA_DIR, HOLIDAYS_PROVENANCE_FILE),
    "utf-8",
  ),
});

export const validateHolidayInputs = (
  files: HolidayInputFiles,
): ValidatedHolidays => {
  const provenance = v.parse(provenanceSchema, JSON.parse(files.provenance));
  const snapshotSha256 = sha256Hex(files.snapshot);
  if (snapshotSha256 !== provenance.snapshot.sha256) {
    return panic(
      `${HOLIDAYS_SNAPSHOT_FILE} hashes to ${snapshotSha256}, not the ` +
        `${provenance.snapshot.sha256} that ${HOLIDAYS_PROVENANCE_FILE} records`,
    );
  }
  const snapshot = v.parse(snapshotSchema, JSON.parse(files.snapshot));

  const jurisdictions = Object.keys(snapshot);
  requireSorted("jurisdictions", jurisdictions);
  if (
    Object.keys(provenance.settings.years).toSorted(compareText).join(",") !==
    jurisdictions.join(",")
  ) {
    return panic("the exported jurisdictions differ from the provenance");
  }

  for (const [jurisdiction, years] of Object.entries(snapshot)) {
    const range = provenance.settings.years[jurisdiction];
    if (range === undefined || range.firstYear > range.lastYear) {
      return panic(`${jurisdiction} has no valid exported year range`);
    }
    const yearKeys = Object.keys(years);
    const expected = Array.from(
      { length: range.lastYear - range.firstYear + 1 },
      (_, at) => String(range.firstYear + at),
    );
    if (yearKeys.join(",") !== expected.join(",")) {
      return panic(
        `${jurisdiction} years ${yearKeys.join(",")} are not the exported ` +
          `range ${String(range.firstYear)}-${String(range.lastYear)}`,
      );
    }
    for (const [yearKey, days] of Object.entries(years)) {
      const label = `${jurisdiction} ${yearKey}`;
      const dates = Object.keys(days);
      if (dates.length === 0) {
        return panic(`${label} has no holidays; an empty year is not data`);
      }
      requireSorted(`${label} dates`, dates);
      for (const [isoDate, names] of Object.entries(days)) {
        if (!isRealIsoDateIn(isoDate, Number(yearKey))) {
          return panic(`${label} has ${isoDate}, not an ISO date in the year`);
        }
        if (names.length === 0) {
          return panic(`${label} ${isoDate} has no holiday names`);
        }
        for (const name of names) {
          if (name.trim() === "" || name !== name.trim()) {
            return panic(`${label} ${isoDate} has a blank or padded name`);
          }
          if (name.includes("; ")) {
            return panic(`${label} ${isoDate} has a merged name: ${name}`);
          }
        }
        requireSorted(`${label} ${isoDate} names`, names);
      }
    }
  }
  return { provenance, snapshot, snapshotSha256 };
};

const quote = (text: string): string => JSON.stringify(text);

/**
 * The unformatted source; `generateHolidaysSource` lays it out as the
 * repository formatter does.
 */
export const renderHolidays = ({
  provenance,
  snapshot,
  snapshotSha256,
}: ValidatedHolidays): string => {
  const jurisdictions = Object.keys(snapshot)
    .map((jurisdiction) => quote(jurisdiction))
    .join(" | ");
  const body = Object.entries(snapshot)
    .map(([jurisdiction, years]) => {
      const renderedYears = Object.entries(years)
        .toSorted(([left], [right]) => compareYears(left, right))
        .map(([year, days]) => {
          const renderedDays = Object.entries(days)
            .map(
              ([isoDate, names]) =>
                `${quote(isoDate)}: [${names.map(quote).join(", ")}],`,
            )
            .join("\n");
          return `${year}: {\n${renderedDays}\n},`;
        })
        .join("\n");
      return `${quote(jurisdiction)}: {\n${renderedYears}\n},`;
    })
    .join("\n");
  return [
    "// Generated by scripts/generate-holidays.ts from the pinned snapshot in",
    "// packages/deadlines/data/holidays (see provenance.json there).",
    "// Do not edit by hand. Derived from the holidays package (MIT); see",
    "// ../data/holidays/LICENSE.",
    "",
    "export const HOLIDAY_SNAPSHOT_SOURCE = {",
    `  package: ${quote(provenance.holidays.package)},`,
    `  version: ${quote(provenance.holidays.version)},`,
    `  language: ${quote(provenance.settings.language)},`,
    `  snapshotSha256: ${quote(snapshotSha256)},`,
    "} as const;",
    "",
    `export type HolidaySnapshotJurisdiction = ${jurisdictions};`,
    "",
    "/** ISO date to the names of the public holidays on it, per year. */",
    "export type HolidaySnapshotYear = Readonly<",
    "  Record<string, readonly string[]>",
    ">;",
    "",
    "export const HOLIDAY_SNAPSHOT: Readonly<",
    "  Record<",
    "    HolidaySnapshotJurisdiction,",
    "    Readonly<Record<number, HolidaySnapshotYear>>",
    "  >",
    "> = {",
    body,
    "};",
    "",
  ].join("\n");
};

export const generateHolidaysSource = async (
  files: HolidayInputFiles,
): Promise<string> =>
  await formattedLikeRepository(
    renderHolidays(validateHolidayInputs(files)),
    "ts",
  );

const main = async (): Promise<number> =>
  await writeOrCheckArtifacts(
    [
      {
        path: HOLIDAYS_OUTPUT_PATH,
        contents: await generateHolidaysSource(await readHolidayInputFiles()),
      },
    ],
    { write: process.argv.includes("--write"), matched: "their inputs" },
  );

if (import.meta.main) {
  process.exit(await main());
}
