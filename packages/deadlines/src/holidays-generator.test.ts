import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { sha256Hex } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import {
  generateHolidaysSource,
  HOLIDAYS_OUTPUT_PATH,
  HOLIDAYS_TSV_HEADER,
  readHolidayInputFiles,
  validateHolidayInputs,
} from "../../../scripts/generate-holidays";
import type { HolidayInputFiles } from "../../../scripts/generate-holidays";
import {
  createHolidayCalendar,
  HOLIDAY_COVERAGE,
  VERIFIED_HOLIDAY_COVERAGE,
} from "./holiday-calendar";
import {
  HOLIDAY_DATA_BY_JURISDICTION,
  HOLIDAY_JURISDICTION_CODES,
  HOLIDAY_NAMES_TEXT,
  HOLIDAY_SNAPSHOT_SOURCE,
} from "./holidays.generated";

describe("the committed global holiday table", () => {
  test("is what its committed snapshot generates, byte for byte, every time", async () => {
    const files = await readHolidayInputFiles();
    const first = await generateHolidaysSource(files);
    const second = await generateHolidaysSource(files);
    expect(second).toBe(first);
    expect(await readFile(HOLIDAYS_OUTPUT_PATH, "utf-8")).toBe(first);
  });

  test("records the snapshot hash and counts that provenance.json records", async () => {
    const files = await readHolidayInputFiles();
    const { provenance } = validateHolidayInputs(files);
    const recorded: string = HOLIDAY_SNAPSHOT_SOURCE.snapshotSha256;
    const version: string = HOLIDAY_SNAPSHOT_SOURCE.version;
    expect(sha256Hex(files.snapshot)).toBe(provenance.snapshot.sha256);
    expect(recorded).toBe(provenance.snapshot.sha256);
    expect(version).toBe(provenance.holidays.version);
    expect(HOLIDAY_SNAPSHOT_SOURCE.countriesCount).toBe(
      HOLIDAY_JURISDICTION_CODES.length,
    );
    expect(HOLIDAY_JURISDICTION_CODES.length).toBeGreaterThanOrEqual(240);
    expect(HOLIDAY_SNAPSHOT_SOURCE.subdivisionsCount).toBeGreaterThanOrEqual(
      600,
    );
  });

  test("was exported by the holidays version the exporter pins", async () => {
    const exporter = await readFile(
      new URL("../scripts/export-holidays.py", import.meta.url),
      "utf-8",
    );
    const pins = [
      ...exporter.matchAll(/^# dependencies = \["holidays==([^"]+)"\]$/gmu),
    ].map((match) => match[1]);
    const { provenance } = validateHolidayInputs(await readHolidayInputFiles());
    expect(pins).toEqual([provenance.holidays.version]);
  });

  test("has data for every covered jurisdiction-year and every verified bound", () => {
    for (const jurisdiction of HOLIDAY_JURISDICTION_CODES) {
      const { firstYear, lastYear } = HOLIDAY_COVERAGE[jurisdiction];
      const raw = HOLIDAY_DATA_BY_JURISDICTION[jurisdiction];
      expect(raw.length, jurisdiction).toBeGreaterThan(0);
      const presentYears = new Set(
        raw
          .split("\n")
          .filter((line) => !line.startsWith("@"))
          .map((line) => Number(line.slice(0, line.indexOf(":")))),
      );
      for (let year = firstYear; year <= lastYear; year++) {
        expect(presentYears.has(year), `${jurisdiction} ${year}`).toBe(true);
      }
    }
    const verifiedCodes = Object.keys(VERIFIED_HOLIDAY_COVERAGE).filter(
      (code): code is keyof typeof VERIFIED_HOLIDAY_COVERAGE =>
        Object.hasOwn(VERIFIED_HOLIDAY_COVERAGE, code),
    );
    for (const jurisdiction of verifiedCodes) {
      const verified = VERIFIED_HOLIDAY_COVERAGE[jurisdiction];
      const coverage = HOLIDAY_COVERAGE[jurisdiction];
      expect(verified.firstYear).toBeGreaterThanOrEqual(coverage.firstYear);
      expect(verified.lastYear).toBeLessThanOrEqual(coverage.lastYear);
    }
  });

  test("keeps holidays that share a date as separate non-blank names", () => {
    const calendar = createHolidayCalendar();
    const jan1 = calendar
      .getPublicHoliday({
        jurisdiction: "CZ",
        date: Temporal.PlainDate.from("2027-01-01"),
      })
      .unwrap();
    expect(jan1?.names).toEqual([
      "Independent Czech State Restoration Day",
      "New Year's Day",
    ]);
    for (const name of HOLIDAY_NAMES_TEXT.split("\n")) {
      expect(name.trim()).toBe(name);
      expect(name.length).toBeGreaterThan(0);
      expect(name).not.toContain("; ");
    }
  });
});

describe("the holiday snapshot validation", () => {
  const withEditedTsv = async (
    edit: (lines: string[]) => string[],
  ): Promise<HolidayInputFiles> => {
    const files = await readHolidayInputFiles();
    const validated = validateHolidayInputs(files);
    const lines = files.snapshot.replace(/\n$/u, "").split("\n");
    const edited = `${edit([...lines]).join("\n")}\n`;
    const provenance = structuredClone(validated.provenance);
    provenance.snapshot.sha256 = sha256Hex(edited);
    return { snapshot: edited, provenance: JSON.stringify(provenance) };
  };

  test("accepts the committed snapshot", async () => {
    expect(validateHolidayInputs(await readHolidayInputFiles())).toBeDefined();
  });

  test("rejects a snapshot that does not match its recorded hash", async () => {
    const files = await readHolidayInputFiles();
    expect(() =>
      validateHolidayInputs({ ...files, snapshot: `${files.snapshot} ` }),
    ).toThrow(/hashes to/u);
  });

  test("rejects a snapshot with no jurisdictions", async () => {
    const files = await readHolidayInputFiles();
    const provenance = structuredClone(validateHolidayInputs(files).provenance);
    const snapshot = `${HOLIDAYS_TSV_HEADER}\n`;
    provenance.snapshot.sha256 = sha256Hex(snapshot);
    expect(() =>
      validateHolidayInputs({
        snapshot,
        provenance: JSON.stringify(provenance),
      }),
    ).toThrow(/no jurisdictions/u);
  });

  test.each([
    {
      name: "a date outside its year",
      edit: (lines: string[]) =>
        lines.map((line) =>
          line.startsWith("N\tCZ\t\t2020\t2020-01-01\t")
            ? "N\tCZ\t\t2020\t2021-01-01\tNew Year's Day"
            : line,
        ),
      message: /not an ISO date in the year/u,
    },
    {
      name: "a blank name",
      edit: (lines: string[]) =>
        lines.map((line) =>
          line.startsWith("N\tCZ\t\t2020\t2020-12-25\t")
            ? "N\tCZ\t\t2020\t2020-12-25\t "
            : line,
        ),
      message: /blank or padded name/u,
    },
    {
      name: "a merged name",
      edit: (lines: string[]) =>
        lines.map((line) =>
          line.startsWith("N\tCZ\t\t2020\t2020-12-25\t")
            ? "N\tCZ\t\t2020\t2020-12-25\tChristmas Day; Boxing Day"
            : line,
        ),
      message: /merged name/u,
    },
    {
      name: "unsorted names",
      edit: (lines: string[]) =>
        lines.map((line) =>
          line.startsWith("N\tCZ\t\t2020\t2020-01-01\t")
            ? "N\tCZ\t\t2020\t2020-01-01\tB|A"
            : line,
        ),
      message: /sorted and unique/u,
    },
    {
      name: "a missing exported year",
      edit: (lines: string[]) =>
        lines.filter((line) => !line.startsWith("N\tCZ\t\t2020\t")),
      message: /not the exported range/u,
    },
    {
      name: "a subdivision removal carrying names",
      edit: (lines: string[]) => [
        ...lines,
        "S-\tUS\tCA\t2026\t2026-01-01\tUnexpected Name",
      ],
      message: /removal must not carry names/u,
    },
  ])("rejects $name", async ({ edit, message }) => {
    const files = await withEditedTsv(edit);
    expect(() => validateHolidayInputs(files)).toThrow(message);
  });
});
