#!/usr/bin/env bun
/**
 * Regenerates `packages/deadlines/src/holidays.generated.ts`, the global
 * public holiday table behind `@stll/deadlines`, from the pinned snapshot
 * under `packages/deadlines/data/holidays/`:
 *
 * - `holidays.tsv`: national public holidays and subnational subdivision
 *   deltas per jurisdiction, year and ISO date, exported from the `holidays`
 *   package by `packages/deadlines/scripts/export-holidays.py`. MIT; notice in
 *   `LICENSE`.
 * - `provenance.json`: the exporter's package version, coverage metadata, and
 *   the SHA-256 of `holidays.tsv`.
 *
 * The snapshot must hash to the digest in `provenance.json`; its years must
 * be exactly the exported ranges; every date must be a real ISO date inside
 * its year; every name must be non-blank and free of the "; " list separator;
 * dates and names must be sorted and unique. Any violation fails generation.
 * A passing check shows the table is reproducible from the snapshot.
 *
 * Modes:
 *   (default)  regenerate and compare with the committed file; exit 1 on drift
 *   --check    the same, explicitly
 *   --write    overwrite the committed file
 *
 * Pure and offline. The snapshot itself is refreshed with
 * `uv run --python 3.12 --script packages/deadlines/scripts/export-holidays.py`,
 * by hand or by the weekly upstream pin refresh, never by the required checks.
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
export const HOLIDAYS_SNAPSHOT_FILE = "holidays.tsv";
export const HOLIDAYS_PROVENANCE_FILE = "provenance.json";
export const HOLIDAYS_TSV_HEADER =
  "kind\tjurisdiction\tsubdivision\tyear\tdate\tnames";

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
    countriesCount: v.pipe(v.number(), v.integer(), v.minValue(1)),
    language: v.string(),
    subdivisionsCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
    years: v.record(v.string(), yearRangeSchema),
  }),
  snapshot: v.object({
    file: v.literal(HOLIDAYS_SNAPSHOT_FILE),
    sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  }),
});

type Provenance = v.InferOutput<typeof provenanceSchema>;

export type HolidayInputFiles = {
  readonly snapshot: string;
  readonly provenance: string;
};

type SubdivisionYearDelta = {
  readonly add: Map<string, readonly string[]>;
  readonly remove: Set<string>;
};

type CountrySnapshot = {
  readonly years: Map<number, Map<string, readonly string[]>>;
  readonly subdivisions: Map<string, Map<number, SubdivisionYearDelta>>;
};

export type ValidatedHolidays = {
  readonly provenance: Provenance;
  readonly countries: ReadonlyMap<string, CountrySnapshot>;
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
const YEAR_TEXT = /^\d{4}$/u;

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

const validateNames = (label: string, rawNames: string): readonly string[] => {
  if (rawNames === "") {
    return panic(`${label} has no holiday names`);
  }
  const names = rawNames.split("|");
  for (const name of names) {
    if (name.trim() === "" || name !== name.trim()) {
      return panic(`${label} has a blank or padded name`);
    }
    if (name.includes("; ")) {
      return panic(`${label} has a merged name: ${name}`);
    }
  }
  requireSorted(`${label} names`, names);
  return names;
};

const parseYear = (label: string, yearText: string): number => {
  if (!YEAR_TEXT.test(yearText)) {
    return panic(`${label} has invalid year: ${yearText}`);
  }
  return Number(yearText);
};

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

const getOrCreateCountry = (
  countries: Map<string, CountrySnapshot>,
  jurisdiction: string,
): CountrySnapshot => {
  let country = countries.get(jurisdiction);
  if (!country) {
    country = { years: new Map(), subdivisions: new Map() };
    countries.set(jurisdiction, country);
  }
  return country;
};

const getOrCreateSubdivision = (
  country: CountrySnapshot,
  subdivision: string,
): Map<number, SubdivisionYearDelta> => {
  let years = country.subdivisions.get(subdivision);
  if (!years) {
    years = new Map();
    country.subdivisions.set(subdivision, years);
  }
  return years;
};

const getOrCreateDelta = (
  subdivYears: Map<number, SubdivisionYearDelta>,
  year: number,
): SubdivisionYearDelta => {
  let delta = subdivYears.get(year);
  if (!delta) {
    delta = { add: new Map(), remove: new Set() };
    subdivYears.set(year, delta);
  }
  return delta;
};

type ParsedRow = {
  readonly lineNumber: number;
  readonly kind: string;
  readonly jurisdiction: string;
  readonly subdivision: string;
  readonly yearText: string;
  readonly isoDate: string;
  readonly rawNames: string;
};

const applySubdivisionRow = (
  country: CountrySnapshot,
  row: ParsedRow,
): void => {
  const {
    lineNumber,
    kind,
    jurisdiction,
    subdivision,
    yearText,
    isoDate,
    rawNames,
  } = row;
  if (subdivision === "" || subdivision !== subdivision.trim()) {
    panic(`line ${String(lineNumber)} subdivision row must set subdivision`);
  }
  const subdivYears = getOrCreateSubdivision(country, subdivision);
  if (kind === "S=") {
    if (yearText !== "" || isoDate !== "" || rawNames !== "") {
      panic(
        `line ${String(lineNumber)} subdivision marker must leave year/date/names blank`,
      );
    }
    return;
  }
  const year = parseYear(
    `${jurisdiction}-${subdivision} line ${String(lineNumber)}`,
    yearText,
  );
  const label = `${jurisdiction}-${subdivision} ${String(year)}`;
  if (!isRealIsoDateIn(isoDate, year)) {
    panic(`${label} has ${isoDate}, not an ISO date in the year`);
  }
  const delta = getOrCreateDelta(subdivYears, year);
  if (delta.add.has(isoDate) || delta.remove.has(isoDate)) {
    panic(`${label} has duplicate subdivision entry: ${isoDate}`);
  }
  if (kind === "S+") {
    delta.add.set(isoDate, validateNames(`${label} ${isoDate}`, rawNames));
    return;
  }
  if (rawNames !== "") {
    panic(`${label} ${isoDate} removal must not carry names`);
  }
  delta.remove.add(isoDate);
};

const parseSnapshotRows = (
  lines: readonly string[],
): Map<string, CountrySnapshot> => {
  const countries = new Map<string, CountrySnapshot>();

  for (let index = 1; index < lines.length; index++) {
    const lineNumber = index + 1;
    const columns = (lines[index] ?? "").split("\t");
    if (columns.length !== 6) {
      return panic(
        `line ${String(lineNumber)} must have 6 tab-separated columns`,
      );
    }
    const [
      kind = "",
      jurisdiction = "",
      subdivision = "",
      yearText = "",
      isoDate = "",
      rawNames = "",
    ] = columns;
    if (jurisdiction === "" || jurisdiction !== jurisdiction.trim()) {
      return panic(`line ${String(lineNumber)} has an invalid jurisdiction`);
    }
    const country = getOrCreateCountry(countries, jurisdiction);

    if (kind === "N") {
      if (subdivision !== "") {
        return panic(
          `line ${String(lineNumber)} national row must not set subdivision`,
        );
      }
      const year = parseYear(
        `${jurisdiction} line ${String(lineNumber)}`,
        yearText,
      );
      const label = `${jurisdiction} ${String(year)}`;
      if (!isRealIsoDateIn(isoDate, year)) {
        return panic(`${label} has ${isoDate}, not an ISO date in the year`);
      }
      const names = validateNames(`${label} ${isoDate}`, rawNames);
      let yearMap = country.years.get(year);
      if (!yearMap) {
        yearMap = new Map();
        country.years.set(year, yearMap);
      }
      if (yearMap.has(isoDate)) {
        return panic(`${label} dates must be sorted and unique: ${isoDate}`);
      }
      yearMap.set(isoDate, names);
      continue;
    }
    if (kind === "S+" || kind === "S-" || kind === "S=") {
      applySubdivisionRow(country, {
        lineNumber,
        kind,
        jurisdiction,
        subdivision,
        yearText,
        isoDate,
        rawNames,
      });
      continue;
    }
    return panic(`line ${String(lineNumber)} has unknown row kind: ${kind}`);
  }

  return countries;
};

export const validateHolidayInputs = (
  files: HolidayInputFiles,
): ValidatedHolidays => {
  const provenance = v.parse(provenanceSchema, JSON.parse(files.provenance));
  const snapshotSha256 = sha256Hex(files.snapshot);
  if (snapshotSha256 !== provenance.snapshot.sha256) {
    return panic(
      `${HOLIDAYS_SNAPSHOT_FILE} hashes to ${snapshotSha256}, not ` +
        `${provenance.snapshot.sha256} as ${HOLIDAYS_PROVENANCE_FILE} records`,
    );
  }

  const lines = files.snapshot.replace(/\n$/u, "").split("\n");
  if (lines.at(0) !== HOLIDAYS_TSV_HEADER) {
    return panic(
      `${HOLIDAYS_SNAPSHOT_FILE} header must be "${HOLIDAYS_TSV_HEADER}"`,
    );
  }

  const countries = parseSnapshotRows(lines);

  const jurisdictions = [...countries.keys()];
  if (jurisdictions.length === 0) {
    return panic(
      `${HOLIDAYS_SNAPSHOT_FILE} has no jurisdictions; an empty snapshot is not data`,
    );
  }
  requireSorted("jurisdictions", jurisdictions);
  const provenanceJurisdictions = Object.keys(
    provenance.settings.years,
  ).toSorted(compareText);
  if (provenanceJurisdictions.join(",") !== jurisdictions.join(",")) {
    return panic("the exported jurisdictions differ from the provenance");
  }
  if (jurisdictions.length !== provenance.settings.countriesCount) {
    return panic(
      `countriesCount ${String(provenance.settings.countriesCount)} does not match ${String(jurisdictions.length)}`,
    );
  }

  let totalSubdivisions = 0;
  for (const [jurisdiction, country] of countries.entries()) {
    const range = provenance.settings.years[jurisdiction];
    if (range === undefined || range.firstYear > range.lastYear) {
      return panic(`${jurisdiction} has no valid exported year range`);
    }
    const expectedYears = Array.from(
      { length: range.lastYear - range.firstYear + 1 },
      (_, at) => range.firstYear + at,
    );
    const actualYears = [...country.years.keys()].toSorted((a, b) => a - b);
    if (actualYears.join(",") !== expectedYears.join(",")) {
      return panic(
        `${jurisdiction} years ${actualYears.join(",")} are not the exported ` +
          `range ${String(range.firstYear)}-${String(range.lastYear)}`,
      );
    }
    for (const year of expectedYears) {
      const days = country.years.get(year);
      if (!days || days.size === 0) {
        return panic(
          `${jurisdiction} ${String(year)} has no holidays; an empty year is not data`,
        );
      }
      requireSorted(`${jurisdiction} ${String(year)} dates`, [...days.keys()]);
    }

    const subdivCodes = [...country.subdivisions.keys()];
    requireSorted(`${jurisdiction} subdivisions`, subdivCodes);
    totalSubdivisions += subdivCodes.length;
    for (const [subdivision, subdivYears] of country.subdivisions.entries()) {
      for (const [year, delta] of subdivYears.entries()) {
        if (year < range.firstYear || year > range.lastYear) {
          return panic(
            `${jurisdiction}-${subdivision} year ${String(year)} is outside ${String(range.firstYear)}-${String(range.lastYear)}`,
          );
        }
        requireSorted(
          `${jurisdiction}-${subdivision} ${String(year)} added dates`,
          [...delta.add.keys()],
        );
        requireSorted(
          `${jurisdiction}-${subdivision} ${String(year)} removed dates`,
          [...delta.remove.values()],
        );
      }
    }
  }

  if (totalSubdivisions !== provenance.settings.subdivisionsCount) {
    return panic(
      `subdivisionsCount ${String(provenance.settings.subdivisionsCount)} does not match ${String(totalSubdivisions)}`,
    );
  }

  return { provenance, countries, snapshotSha256 };
};

const quote = (text: string): string => JSON.stringify(text);

const escapeTemplateLiteral = (text: string): string =>
  text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");

/**
 * The unformatted source; `generateHolidaysSource` lays it out as the
 * repository formatter does.
 */
export const renderHolidays = ({
  provenance,
  countries,
  snapshotSha256,
}: ValidatedHolidays): string => {
  const uniqueNames = new Set<string>();
  for (const country of countries.values()) {
    for (const days of country.years.values()) {
      for (const names of days.values()) {
        for (const name of names) {
          uniqueNames.add(name);
        }
      }
    }
    for (const subdivYears of country.subdivisions.values()) {
      for (const delta of subdivYears.values()) {
        for (const names of delta.add.values()) {
          for (const name of names) {
            uniqueNames.add(name);
          }
        }
      }
    }
  }
  const sortedNames = [...uniqueNames].toSorted(compareText);
  const nameIndex = new Map<string, number>(
    sortedNames.map((name, index) => [name, index]),
  );

  const jurisdictionCodes = [...countries.keys()];
  const coverageEntries = jurisdictionCodes.map((jurisdiction) => {
    const range = provenance.settings.years[jurisdiction];
    const country = countries.get(jurisdiction);
    if (!range || !country) {
      return panic(`missing validated coverage for ${jurisdiction}`);
    }
    const subdivisions = [...country.subdivisions.keys()];
    return `  ${quote(jurisdiction)}: { firstYear: ${String(range.firstYear)}, lastYear: ${String(range.lastYear)}, subdivisions: [${subdivisions.map(quote).join(", ")}] },`;
  });

  const dataEntries = jurisdictionCodes.map((jurisdiction) => {
    const country = countries.get(jurisdiction);
    if (!country) {
      return panic(`missing validated data for ${jurisdiction}`);
    }
    const lines: string[] = [];
    const sortedYears = [...country.years.keys()].toSorted((a, b) => a - b);
    for (const year of sortedYears) {
      const days = country.years.get(year);
      if (!days) {
        continue;
      }
      const parts: string[] = [];
      for (const [isoDate, names] of days.entries()) {
        const mmdd = isoDate.slice(5);
        const indices = names.map((name) => {
          const idx = nameIndex.get(name);
          if (idx === undefined) {
            return panic(`missing name index for ${name}`);
          }
          return String(idx);
        });
        parts.push(`${mmdd}=${indices.join(",")}`);
      }
      lines.push(`${String(year)}:${parts.join(";")}`);
    }
    for (const [subdivision, subdivYears] of country.subdivisions.entries()) {
      const sortedSubdivYears = [...subdivYears.keys()].toSorted(
        (a, b) => a - b,
      );
      for (const year of sortedSubdivYears) {
        const delta = subdivYears.get(year);
        if (!delta) {
          continue;
        }
        const parts: string[] = [];
        for (const [isoDate, names] of delta.add.entries()) {
          const mmdd = isoDate.slice(5);
          const indices = names.map((name) => {
            const idx = nameIndex.get(name);
            if (idx === undefined) {
              return panic(`missing name index for ${name}`);
            }
            return String(idx);
          });
          parts.push(`+${mmdd}=${indices.join(",")}`);
        }
        for (const isoDate of delta.remove.values()) {
          parts.push(`-${isoDate.slice(5)}`);
        }
        lines.push(`@${subdivision}|${String(year)}:${parts.join(";")}`);
      }
    }
    return `  ${quote(jurisdiction)}: \`${escapeTemplateLiteral(lines.join("\n"))}\`,`;
  });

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
    `  countriesCount: ${String(provenance.settings.countriesCount)},`,
    `  subdivisionsCount: ${String(provenance.settings.subdivisionsCount)},`,
    "} as const;",
    "",
    "export const HOLIDAY_JURISDICTION_CODES = [",
    ...jurisdictionCodes.map((code) => `  ${quote(code)},`),
    "] as const;",
    "",
    "export type HolidaySnapshotJurisdiction =",
    "  (typeof HOLIDAY_JURISDICTION_CODES)[number];",
    "",
    "export type HolidaySnapshotCoverageEntry = {",
    "  readonly firstYear: number;",
    "  readonly lastYear: number;",
    "  readonly subdivisions: readonly string[];",
    "};",
    "",
    "export const HOLIDAY_SNAPSHOT_COVERAGE: Readonly<",
    "  Record<HolidaySnapshotJurisdiction, HolidaySnapshotCoverageEntry>",
    "> = {",
    ...coverageEntries,
    "};",
    "",
    "/**",
    " * Sorted unique holiday names, one per line. Stored as text so the type",
    " * checker reads one string instead of thousands of literal entries.",
    " */",
    "// prettier-ignore",
    `export const HOLIDAY_NAMES_TEXT: string = \`${escapeTemplateLiteral(sortedNames.join("\n"))}\`;`,
    "",
    "/**",
    " * Compact per-country holiday data: national years (`YYYY:MM-DD=i,j;...`)",
    " * and subdivision deltas (`@SUB|YYYY:+MM-DD=i,j;-MM-DD`). Parsed lazily per",
    " * country-year on first lookup.",
    " */",
    "// prettier-ignore",
    "export const HOLIDAY_DATA_BY_JURISDICTION: Readonly<",
    "  Record<HolidaySnapshotJurisdiction, string>",
    "> = {",
    ...dataEntries,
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
