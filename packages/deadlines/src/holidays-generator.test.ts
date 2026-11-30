import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { sha256Hex } from "@stll/sha256/node";

import {
  generateHolidaysSource,
  HOLIDAYS_OUTPUT_PATH,
  readHolidayInputFiles,
  validateHolidayInputs,
} from "../../../scripts/generate-holidays";
import type { HolidayInputFiles } from "../../../scripts/generate-holidays";
import { HOLIDAY_COVERAGE } from "./holiday-calendar";
import {
  HOLIDAY_SNAPSHOT,
  HOLIDAY_SNAPSHOT_SOURCE,
} from "./holidays.generated";

const JURISDICTIONS = ["CZ", "SK"] as const;

describe("the committed holiday table", () => {
  test("is what its committed snapshot generates, byte for byte, every time", async () => {
    const files = await readHolidayInputFiles();
    const first = await generateHolidaysSource(files);
    const second = await generateHolidaysSource(files);
    expect(second).toBe(first);
    expect(await readFile(HOLIDAYS_OUTPUT_PATH, "utf-8")).toBe(first);
  });

  test("records the snapshot hash that provenance.json records", async () => {
    const files = await readHolidayInputFiles();
    const { provenance } = validateHolidayInputs(files);
    const recorded: string = HOLIDAY_SNAPSHOT_SOURCE.snapshotSha256;
    const version: string = HOLIDAY_SNAPSHOT_SOURCE.version;
    expect(sha256Hex(files.snapshot)).toBe(provenance.snapshot.sha256);
    expect(recorded).toBe(provenance.snapshot.sha256);
    expect(version).toBe(provenance.holidays.version);
  });

  test("has data for every covered jurisdiction-year", () => {
    for (const jurisdiction of JURISDICTIONS) {
      const { firstYear, lastYear } = HOLIDAY_COVERAGE[jurisdiction];
      for (let year = firstYear; year <= lastYear; year++) {
        const days = HOLIDAY_SNAPSHOT[jurisdiction][year];
        expect(days, `${jurisdiction} ${year}`).toBeDefined();
        expect(
          Object.keys(days ?? {}).length,
          `${jurisdiction} ${year}`,
        ).toBeGreaterThan(0);
      }
    }
  });

  test("keeps holidays that share a date as separate non-blank names", () => {
    expect(HOLIDAY_SNAPSHOT.CZ[2027]?.["2027-01-01"]).toEqual([
      "Independent Czech State Restoration Day",
      "New Year's Day",
    ]);
    for (const years of Object.values(HOLIDAY_SNAPSHOT)) {
      for (const days of Object.values(years)) {
        for (const names of Object.values(days)) {
          for (const name of names) {
            expect(name.trim()).toBe(name);
            expect(name.length).toBeGreaterThan(0);
            expect(name).not.toContain("; ");
          }
        }
      }
    }
  });
});

describe("the holiday snapshot validation", () => {
  type Years = Record<string, Record<string, string[]>>;

  const withSnapshot = async (
    edit: (years: Years) => void,
  ): Promise<HolidayInputFiles> => {
    const files = await readHolidayInputFiles();
    const validated = validateHolidayInputs(files);
    const snapshot = structuredClone(validated.snapshot);
    edit(snapshot["CZ"] ?? {});
    const edited = `${JSON.stringify(snapshot, null, 2)}\n`;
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

  test.each([
    {
      name: "a date outside its year",
      edit: (years: Years) => {
        years["2020"] = { ...years["2020"], "2021-01-01": ["New Year's Day"] };
      },
      message: /not an ISO date in the year/u,
    },
    {
      name: "a blank name",
      edit: (years: Years) => {
        years["2020"] = { ...years["2020"], "2020-12-25": [" "] };
      },
      message: /blank or padded name/u,
    },
    {
      name: "a merged name",
      edit: (years: Years) => {
        years["2020"] = {
          ...years["2020"],
          "2020-12-25": ["Christmas Day; Boxing Day"],
        };
      },
      message: /merged name/u,
    },
    {
      name: "an empty year",
      edit: (years: Years) => {
        years["2020"] = {};
      },
      message: /empty year/u,
    },
    {
      name: "unsorted names",
      edit: (years: Years) => {
        years["2020"] = { ...years["2020"], "2020-01-01": ["B", "A"] };
      },
      message: /sorted and unique/u,
    },
    {
      name: "a missing exported year",
      edit: (years: Years) => {
        delete years["2020"];
      },
      message: /not the exported range/u,
    },
  ])("rejects $name", async ({ edit, message }) => {
    const files = await withSnapshot(edit);
    expect(() => validateHolidayInputs(files)).toThrow(message);
  });
});
