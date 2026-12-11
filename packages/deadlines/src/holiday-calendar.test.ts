import { expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import { DeadlineError } from "./deadline-error";
import {
  createHolidayCalendar,
  getHolidayCoverageTier,
  HOLIDAY_COVERAGE,
  VERIFIED_HOLIDAY_COVERAGE,
} from "./holiday-calendar";
import {
  HOLIDAY_DATA_BY_JURISDICTION,
  HOLIDAY_NAMES_TEXT,
} from "./holidays.generated";

// Gregorian computus (Meeus/Jones/Butcher), independent of the holiday provider.
const easterSunday = (year: number) => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const offset = h + l - 7 * m + 114;
  return Temporal.PlainDate.from({
    year,
    month: Math.floor(offset / 31),
    day: (offset % 31) + 1,
  });
};

// CZ: Act 245/2000 §§1–3; Good Friday added by 359/2015, effective
// 2015-12-21, so every Easter in the verified interval includes it.
// https://ppropo.mpsv.cz/zakon_245_2000
// https://www.psp.cz/sqw/sbirka.sqw?cz=359&r=2015
// SK: Act 241/1993 §§1–2, §4b. The 2024 text excludes September 1;
// the November 2025 text additionally excludes November 17. §4b removes
// May 8 and September 15 from days of rest only in 2026.
// https://static.slov-lex.sk/static/SK/ZZ/1993/241/20240101.print.html
// https://www.slov-lex.sk/ezbierky-fe/pravne-predpisy/SK/ZZ/1993/241/20251101
// DE: national set = the holidays observed in every Land: New Year's Day,
// Good Friday, Easter Monday, 1 May, Ascension (Easter + 39), Whit Monday
// (Easter + 50), 3 October, 25 and 26 December. Land-only days (e.g. 6 January
// in BY) are covered by the subdivision tests.
// AT: New Year's Day, Epiphany, Easter Monday, 1 May, Ascension, Whit Monday,
// Corpus Christi (Easter + 60), 15 August, 26 October, 1 November, 8 December,
// 25 and 26 December. Good Friday is not a public holiday in AT.
const statutoryHolidays = (
  jurisdiction: "AT" | "CZ" | "DE" | "SK",
  year: number,
) => {
  const easter = easterSunday(year);
  expect(easter.dayOfWeek).toBe(7);
  expect(
    Temporal.PlainDate.compare(easter, `${year}-03-22`),
  ).toBeGreaterThanOrEqual(0);
  expect(
    Temporal.PlainDate.compare(easter, `${year}-04-25`),
  ).toBeLessThanOrEqual(0);
  const relative = (...offsets: number[]) =>
    offsets.map((days) => easter.add({ days }).toString());
  if (jurisdiction === "DE") {
    return new Set([
      ...["01-01", "05-01", "10-03", "12-25", "12-26"].map(
        (day) => `${year}-${day}`,
      ),
      ...relative(-2, 1, 39, 50),
    ]);
  }
  if (jurisdiction === "AT") {
    return new Set([
      ...[
        "01-01",
        "01-06",
        "05-01",
        "08-15",
        "10-26",
        "11-01",
        "12-08",
        "12-25",
        "12-26",
      ].map((day) => `${year}-${day}`),
      ...relative(1, 39, 50, 60),
    ]);
  }
  const fixed =
    jurisdiction === "CZ"
      ? [
          "01-01",
          "05-01",
          "05-08",
          "07-05",
          "07-06",
          "09-28",
          "10-28",
          "11-17",
          "12-24",
          "12-25",
          "12-26",
        ]
      : [
          "01-01",
          "01-06",
          "05-01",
          "07-05",
          "08-29",
          "11-01",
          "12-24",
          "12-25",
          "12-26",
        ];
  if (jurisdiction === "SK") {
    if (year < 2024) {
      fixed.push("09-01");
    }
    if (year < 2025) {
      fixed.push("11-17");
    }
    if (year !== 2026) {
      fixed.push("05-08", "09-15");
    }
  }
  return new Set([...fixed.map((day) => `${year}-${day}`), ...relative(-2, 1)]);
};

for (const jurisdiction of ["AT", "CZ", "DE", "SK"] as const) {
  const { firstYear, lastYear } = VERIFIED_HOLIDAY_COVERAGE[jurisdiction];
  for (let year = firstYear; year <= lastYear; year++) {
    test(`${jurisdiction} ${year} classifies every date according to statutory public holidays`, () => {
      const calendar = createHolidayCalendar();
      const expected = statutoryHolidays(jurisdiction, year);
      let date = Temporal.PlainDate.from({ year, month: 1, day: 1 });
      while (date.year === year) {
        const result = calendar.getPublicHoliday({ jurisdiction, date });
        expect(result.isOk(), date.toString()).toBe(true);
        if (result.isErr()) {
          throw result.error;
        }
        expect(result.value !== null, date.toString()).toBe(
          expected.has(date.toString()),
        );
        if (result.value) {
          expect(result.value.names.length).toBeGreaterThan(0);
          for (const name of result.value.names) {
            expect(name.trim().length).toBeGreaterThan(0);
          }
        }
        date = date.add({ days: 1 });
      }
    });
  }

  const fullCoverage = HOLIDAY_COVERAGE[jurisdiction];
  test(`${jurisdiction} rejects dates immediately outside coverage`, () => {
    const calendar = createHolidayCalendar();
    for (const isoDate of [
      `${fullCoverage.firstYear - 1}-12-31`,
      `${fullCoverage.lastYear + 1}-01-01`,
    ]) {
      const result = calendar.getPublicHoliday({
        jurisdiction,
        date: Temporal.PlainDate.from(isoDate),
      });
      expect(result.isErr()).toBe(true);
      if (result.isOk()) {
        continue;
      }
      expect(result.error).toBeInstanceOf(DeadlineError);
      expect(result.error.reason).toBe("unsupported_date");
      expect(result.error.date).toBe(isoDate);
      expect(result.error.jurisdiction).toBe(jurisdiction);
    }
  });
}

test("global countries and subnational subdivisions resolve regional deltas accurately", () => {
  const calendar = createHolidayCalendar();

  // Germany: Epiphany (Jan 6) is a public holiday in Bavaria (BY) but not nationally.
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "DE",
        date: Temporal.PlainDate.from("2026-01-06"),
      })
      .unwrap(),
  ).toBeNull();
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "DE",
        subdivision: "BY",
        date: Temporal.PlainDate.from("2026-01-06"),
      })
      .unwrap()?.names,
  ).toEqual(["Epiphany"]);

  // United States: Cesar Chavez Day (Mar 31) is a California (CA) holiday, not federal.
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "US",
        date: Temporal.PlainDate.from("2026-03-31"),
      })
      .unwrap(),
  ).toBeNull();
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "US",
        subdivision: "CA",
        date: Temporal.PlainDate.from("2026-03-31"),
      })
      .unwrap()?.names,
  ).toEqual(["Cesar Chavez Day"]);

  // United Kingdom: St. Andrew's Day (Nov 30) is observed in Scotland (SCT), not England (ENG).
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "GB",
        subdivision: "ENG",
        date: Temporal.PlainDate.from("2026-11-30"),
      })
      .unwrap(),
  ).toBeNull();
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "GB",
        subdivision: "SCT",
        date: Temporal.PlainDate.from("2026-11-30"),
      })
      .unwrap(),
  ).not.toBeNull();

  // France: Good Friday is a public holiday in Alsace (6AE), not nationally.
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "FR",
        date: Temporal.PlainDate.from("2026-04-03"),
      })
      .unwrap(),
  ).toBeNull();
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "FR",
        subdivision: "6AE",
        date: Temporal.PlainDate.from("2026-04-03"),
      })
      .unwrap(),
  ).not.toBeNull();

  // Japan & Israel national public holidays work out of the box.
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "JP",
        date: Temporal.PlainDate.from("2026-05-03"),
      })
      .unwrap(),
  ).not.toBeNull();
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "IL",
        date: Temporal.PlainDate.from("2026-09-21"),
      })
      .unwrap(),
  ).not.toBeNull();
});

test("coverage tiers distinguish statutory-oracle-verified and upstream jurisdictions", () => {
  expect(getHolidayCoverageTier("CZ", 2027)).toBe("verified");
  expect(getHolidayCoverageTier("SK", 2027)).toBe("verified");
  expect(getHolidayCoverageTier("CZ", 2028)).toBe("upstream");
  expect(getHolidayCoverageTier("SK", 2028)).toBe("upstream");
  expect(getHolidayCoverageTier("DE", 2030)).toBe("verified");
  expect(getHolidayCoverageTier("AT", 2026)).toBe("verified");
  expect(getHolidayCoverageTier("DE", 2031)).toBeNull();
  expect(getHolidayCoverageTier("PL", 2026)).toBe("upstream");
  expect(getHolidayCoverageTier("US", 2026)).toBe("upstream");
  expect(getHolidayCoverageTier("DE", 2015)).toBeNull();
  expect(getHolidayCoverageTier("XX", 2026)).toBeNull();
  expect(HOLIDAY_COVERAGE.US.subdivisions).toContain("CA");
  expect(HOLIDAY_COVERAGE.DE.subdivisions).toContain("BY");
  expect(HOLIDAY_COVERAGE.GB.subdivisions).toContain("SCT");
  expect(HOLIDAY_COVERAGE.CH.subdivisions).toContain("ZH");
});

test("a covered year missing from the table is calendar_failure, never an empty year", () => {
  const without2020 = HOLIDAY_DATA_BY_JURISDICTION.CZ.split("\n")
    .filter((line) => !line.startsWith("2020:"))
    .join("\n");
  const calendar = createHolidayCalendar({
    namesText: HOLIDAY_NAMES_TEXT,
    dataByJurisdiction: {
      ...HOLIDAY_DATA_BY_JURISDICTION,
      CZ: without2020,
    },
  });
  const date = Temporal.PlainDate.from("2020-12-25");
  const result = calendar.getPublicHoliday({ jurisdiction: "CZ", date });
  expect(result.isErr()).toBe(true);
  if (result.isOk()) {
    return;
  }
  expect(result.error).toBeInstanceOf(DeadlineError);
  expect(result.error.reason).toBe("calendar_failure");
  expect(result.error.jurisdiction).toBe("CZ");
  expect(result.error.date).toBe("2020-12-25");
  // Years that remain in the table are unaffected.
  expect(
    calendar
      .getPublicHoliday({
        jurisdiction: "CZ",
        date: Temporal.PlainDate.from("2021-12-25"),
      })
      .unwrap(),
  ).toEqual({ names: ["Christmas Day"] });
});

test("names are separate frozen copies", () => {
  const calendar = createHolidayCalendar();
  const holiday = calendar
    .getPublicHoliday({
      jurisdiction: "CZ",
      date: Temporal.PlainDate.from("2027-01-01"),
    })
    .unwrap();
  expect(holiday?.names).toEqual([
    "Independent Czech State Restoration Day",
    "New Year's Day",
  ]);
  expect(Object.isFrozen(holiday?.names)).toBe(true);
});

test("unsupported jurisdictions, subdivisions, and non-ISO calendars are refused", () => {
  const calendar = createHolidayCalendar();
  const unknown = calendar.getPublicHoliday({
    jurisdiction: "XX",
    date: Temporal.PlainDate.from("2024-01-01"),
  });
  expect(unknown.isErr() && unknown.error.reason).toBe(
    "unsupported_jurisdiction",
  );
  const badSubdiv = calendar.getPublicHoliday({
    jurisdiction: "US",
    subdivision: "ZZ",
    date: Temporal.PlainDate.from("2026-01-01"),
  });
  expect(badSubdiv.isErr() && badSubdiv.error.reason).toBe(
    "unsupported_subdivision",
  );
  const subdivOnNationalOnly = calendar.getPublicHoliday({
    jurisdiction: "CZ",
    subdivision: "PRG",
    date: Temporal.PlainDate.from("2026-01-01"),
  });
  expect(
    subdivOnNationalOnly.isErr() && subdivOnNationalOnly.error.reason,
  ).toBe("unsupported_subdivision");
  const hebrew = calendar.getPublicHoliday({
    jurisdiction: "CZ",
    date: Temporal.PlainDate.from("2024-01-01").withCalendar("hebrew"),
  });
  expect(hebrew.isErr() && hebrew.error.reason).toBe("unsupported_date");
});
