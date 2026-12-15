import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { ACTIVITY_TIME_OPTIONS } from "../src/activity/activity-time";

const ACTIVITY_ROOT = path.join(import.meta.dir, "../src/activity");
const OWNER = "activity-time.ts";

/**
 * A time-of-day format written outside the owner: an hour option with a
 * value, a forced clock, a time style, or a direct time-string call. Each
 * one would let a single Activity screen disagree with the window's
 * language about the 12- or 24-hour clock.
 */
const TIME_FORMAT =
  /\bhour:\s*["'`]|\bhourCycle\b|\bhour12\b|\btimeStyle\b|\btoLocaleTimeString\b|\bdateTimeRange\(/u;

const activitySources = async () => {
  const entries = await readdir(ACTIVITY_ROOT, {
    recursive: true,
    withFileTypes: true,
  });
  return Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          /\.tsx?$/u.test(entry.name) &&
          !/\.test\.tsx?$/u.test(entry.name),
      )
      .map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return {
          file: repoRelativePath(ACTIVITY_ROOT, file),
          source: await readFile(file, "utf-8"),
        };
      }),
  );
};

describe("Activity's time of day", () => {
  test("the guard catches each way of writing a time format", () => {
    for (const sample of [
      'format.dateTime(ms, { hour: "2-digit", minute: "2-digit" })',
      '{ hourCycle: "h23" }',
      "{ hour12: false }",
      '{ timeStyle: "short" }',
      "new Date(ms).toLocaleTimeString()",
      "format.dateTimeRange(startMs, endMs, options)",
    ]) {
      expect(sample).toMatch(TIME_FORMAT);
    }
    for (const sample of [
      "type WallClock = { hour: number; minute: number };",
      "const move = (time: { hour: number; minute: number }) => time;",
    ]) {
      expect(sample).not.toMatch(TIME_FORMAT);
    }
  });

  test("only the owner formats a time of day", async () => {
    const sources = await activitySources();
    expect(sources.map(({ file }) => file)).toContain(OWNER);
    const offenders = sources
      .filter(({ file }) => file !== OWNER)
      .filter(({ source }) => TIME_FORMAT.test(source))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  test("the window's language picks the clock", () => {
    const at = Date.UTC(2026, 9, 7, 13, 5);
    const czech = new Intl.DateTimeFormat("cs", {
      ...ACTIVITY_TIME_OPTIONS,
      timeZone: "UTC",
    });
    const english = new Intl.DateTimeFormat("en", {
      ...ACTIVITY_TIME_OPTIONS,
      timeZone: "UTC",
    });
    expect(czech.resolvedOptions().hourCycle).toBe("h23");
    expect(czech.format(at)).toBe("13:05");
    expect(english.resolvedOptions().hourCycle).toBe("h12");
    expect(english.format(at)).toBe("1:05 PM");
  });
});
