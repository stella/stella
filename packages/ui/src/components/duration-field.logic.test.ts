import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  durationParts,
  durationText,
  durationWords,
  MAX_BARE_HOURS,
  MAX_DAY_MINUTES,
  partsMinutes,
  readDuration,
} from "./duration-field.logic";
import type { DurationProblem } from "./duration-field.logic";

/** The interface languages, and regions that write numbers their own way. */
const LOCALES = [
  ...["ar", "cs", "de", "en", "es", "et", "fr", "hu", "it", "lt", "lv", "pl"],
  ...["pt-BR", "sk", "ar-EG", "de-AT", "en-GB", "fr-CA"],
];

const minutesOf = (text: string, locale = "en") => {
  const reading = readDuration(text, { locale });
  return reading.type === "minutes" ? reading.minutes : reading;
};

const anyLocale = fc.constantFrom(...LOCALES);
const anyMinutes = fc.integer({ min: 1, max: MAX_DAY_MINUTES });

describe("readDuration", () => {
  test("what the field shows reads back to the same minutes", async () => {
    await assertProperty(
      "what the field shows reads back to the same minutes",
      fc.property(anyLocale, anyMinutes, (locale, minutes) => {
        expect(minutesOf(durationText(minutes, locale), locale)).toBe(minutes);
        expect(minutesOf(durationWords(minutes, locale), locale)).toBe(minutes);
      }),
    );
  });

  test("the locale's own units read back at every length", async () => {
    await assertProperty(
      "the locale's own units read back at every length",
      fc.property(
        anyLocale,
        fc.constantFrom("narrow" as const, "short" as const, "long" as const),
        fc.integer({ min: 1, max: 23 }),
        fc.integer({ min: 1, max: 59 }),
        fc.constantFrom(" ", ", "),
        (locale, unitDisplay, hours, minutes, between) => {
          const write = (unit: "hour" | "minute", count: number) =>
            new Intl.NumberFormat(locale, {
              style: "unit",
              unit,
              unitDisplay,
            }).format(count);
          const text = [write("hour", hours), write("minute", minutes)];
          expect(minutesOf(text.join(between), locale)).toBe(
            hours * 60 + minutes,
          );
          expect(minutesOf(write("minute", minutes), locale)).toBe(minutes);
        },
      ),
    );
  });

  test("a decimal is read exactly or refused, never rounded", async () => {
    await assertProperty(
      "a decimal is read exactly or refused, never rounded",
      fc.property(
        anyLocale,
        fc.constantFrom(".", ","),
        fc.integer({ min: 1, max: MAX_BARE_HOURS * 100 }),
        (locale, mark, hundredths) => {
          const fraction = String(hundredths % 100).padStart(2, "0");
          const text = `${Math.floor(hundredths / 100)}${mark}${fraction}`;
          expect(minutesOf(text, locale)).toEqual(
            hundredths % 5 === 0
              ? (hundredths * 60) / 100
              : { type: "problem", problem: "notWhole" },
          );
        },
      ),
    );
  });

  test("a bare number is hours up to twelve and minutes above", () => {
    for (let count = 1; count <= MAX_DAY_MINUTES; count += 1) {
      expect(minutesOf(String(count))).toBe(
        count <= MAX_BARE_HOURS ? count * 60 : count,
      );
    }
  });

  test.each<[string, number]>([
    ["1:30", 90],
    ["0:06", 6],
    ["24:00", 1440],
    ["1,5", 90],
    ["1.5", 90],
    ["0,1", 6],
    ["1h30", 90],
    ["1h 30", 90],
    ["1 h, 30 min", 90],
    ["1H05", 65],
    ["1 h 30 min", 90],
    ["1.5h", 90],
    ["90 min", 90],
    ["90min.", 90],
    ["  45  m ", 45],
    ["1 hod. 30 min", 90],
    ["2 Std", 120],
    ["1 godz. 15 min", 75],
    ["1 óra 10 perc", 70],
    ["١:٣٠", 90],
    ["١٫٥", 90],
    ["۱:۳۰", 90],
  ])("%s is %i minutes, whatever the interface language", (text, minutes) => {
    for (const locale of LOCALES) {
      expect(minutesOf(text, locale)).toBe(minutes);
    }
  });

  test.each<[string, DurationProblem]>([
    ["abc", "unclear"],
    ["-1", "unclear"],
    ["h", "unclear"],
    ["1:", "unclear"],
    ["1:5", "unclear"],
    ["1:60", "unclear"],
    ["1:30:00", "unclear"],
    ["1h90", "unclear"],
    ["1h.5", "unclear"],
    ["1h,", "unclear"],
    ["1h,,30", "unclear"],
    ["1.5 h 30 min", "unclear"],
    ["30 min 1 h", "unclear"],
    ["1 h 2 h", "unclear"],
    ["30 min 5", "unclear"],
    ["1 30", "unclear"],
    ["1.500", "unclear"],
    ["1,5,5", "unclear"],
    ["1 day", "unclear"],
    ["0", "zero"],
    ["0:00", "zero"],
    ["1.33", "notWhole"],
    ["12,5", "notWhole"],
    ["0.5 min", "notWhole"],
    ["24:01", "tooLong"],
    ["1441", "tooLong"],
    ["25 h", "tooLong"],
  ])("%s is refused as %s", (text, problem) => {
    for (const locale of LOCALES) {
      expect(readDuration(text, { locale })).toEqual({
        type: "problem",
        problem,
      });
    }
  });

  test("no text is no duration, not a mistake", () => {
    expect(readDuration(" ", { locale: "en" })).toEqual({ type: "empty" });
    expect(durationText(0, "en")).toBe("");
  });

  test("any text gets an answer in range", async () => {
    await assertProperty(
      "any text gets an answer in range",
      fc.property(anyLocale, fc.string(), (locale, text) => {
        const reading = readDuration(text, { locale });
        if (reading.type === "minutes") {
          expect(Number.isInteger(reading.minutes)).toBe(true);
          expect(reading.minutes).toBeGreaterThan(0);
          expect(reading.minutes).toBeLessThanOrEqual(MAX_DAY_MINUTES);
        }
      }),
    );
  });
});

describe("hours and minutes in two boxes", () => {
  test("a duration put into the boxes comes back whole", async () => {
    await assertProperty(
      "a duration put into the boxes comes back whole",
      fc.property(anyMinutes, anyLocale, (minutes, locale) => {
        expect(partsMinutes(durationParts(minutes, locale), locale)).toBe(
          minutes,
        );
      }),
    );
  });

  test.each([
    [{ hours: "", minutes: "" }, 0],
    [{ hours: "", minutes: "90" }, 90],
    [{ hours: "٢", minutes: "٥" }, 125],
    [{ hours: "1,5", minutes: "" }, null],
    [{ hours: "-1", minutes: "" }, null],
  ])("%p comes to %p", (parts, minutes) => {
    expect(partsMinutes(parts, "en")).toBe(minutes);
  });
});
