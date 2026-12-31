import { describe, expect, test } from "bun:test";
import { Temporal } from "temporal-polyfill/full";

import { dateReader } from "./date-field.logic";

const today = "2026-12-31";
const day = (value: string) => ({ type: "date" as const, value });
describe("regional date entry", () => {
  test.each([
    ["en-GB", "3/4", "2027-04-03"],
    ["en-US", "3/4", "2027-03-04"],
    ["cs", "3.4.", "2027-04-03"],
    ["sk", "3. 4. 2025", "2025-04-03"],
    ["ar", "٣/٤", "2027-04-03"],
    ["hu", "2024. 2. 29.", "2024-02-29"],
    ["lt", "2024-02-29", "2024-02-29"],
  ])("%s reads %s in regional order", (locale, text, iso) => {
    const reader = dateReader(locale, locale);
    expect(reader.read(text, today)).toEqual(day(iso));
    expect(reader.read(reader.format(iso), today)).toEqual(day(iso));
  });
  test.each([
    ["ar", "اليوم", "غدا"],
    ["cs", "dnes", "zítra"],
    ["de", "heute", "morgen"],
    ["en", "today", "tomorrow"],
    ["es", "hoy", "mañana"],
    ["et", "täna", "homme"],
    ["fr", "aujourd'hui", "demain"],
    ["hu", "ma", "holnap"],
    ["it", "oggi", "domani"],
    ["lt", "šiandien", "rytoj"],
    ["lv", "šodien", "rīt"],
    ["pl", "dzisiaj", "jutro"],
    ["pt-BR", "hoje", "amanhã"],
    ["sk", "dnes", "zajtra"],
  ])(
    "%s words use the host day, not the formatting language or system clock",
    (language, now, next) => {
      const reader = dateReader("en-US", language);
      expect(reader.read(now, today)).toEqual(day(today));
      expect(reader.read(next, today)).toEqual(day("2027-01-01"));
      expect(reader.read("3/4", today)).toEqual(day("2027-03-04"));
    },
  );
  test("keeps an impossible day distinct from clearing or guessing", () => {
    const { read } = dateReader("en-GB", "en");
    expect(read("  ", today)).toEqual({ type: "empty" });
    for (const text of ["31/2", "2026-02-29"]) {
      expect(read(text, today)).toEqual({
        type: "monthLimit",
        days: "28",
        month: "February",
        year: "2026",
      });
    }
    for (const text of [
      "4/13",
      "02/01/03",
      "1.2/2024",
      "0/1",
      "2/3 extra",
      "2024-01-00",
      "2024-13-01",
    ]) {
      expect(read(text, today)).toEqual({ type: "invalid" });
    }
  });
});

describe("dates without a year", () => {
  for (const locale of ["en-GB", "en-US"]) {
    const { read } = dateReader(locale, "en");
    const text = (month: number, dayOfMonth: number) =>
      locale === "en-US" ? `${month}/${dayOfMonth}` : `${dayOfMonth}/${month}`;

    test(`${locale} chooses the adjacent occurrences for every day including leap day`, () => {
      const start = Temporal.PlainDate.from("2024-01-01");
      for (let offset = 0; offset < start.daysInYear; offset++) {
        const date = start.add({ days: offset });
        const entry = text(date.month, date.day);
        const iso = date.toString();
        for (const choice of ["next", "latest", "nearest"] as const) {
          expect(read(entry, iso, choice)).toEqual(day(iso));
        }
        // On either side of the day the other occurrence may be a leap year away.
        const years = date.month === 2 && date.day === 29 ? 4 : 1;
        const before = date.subtract({ days: 1 }).toString();
        const after = date.add({ days: 1 }).toString();
        expect(read(entry, before, "next")).toEqual(day(iso));
        expect(read(entry, before, "latest")).toEqual(
          day(date.subtract({ years }).toString()),
        );
        expect(read(entry, after, "latest")).toEqual(day(iso));
        expect(read(entry, after, "next")).toEqual(
          day(date.add({ years }).toString()),
        );
        expect(read(entry, before, "nearest")).toEqual(day(iso));
        expect(read(entry, after, "nearest")).toEqual(day(iso));
      }
    });

    test(`${locale} uses the supplied day across New Year and honors explicit years`, () => {
      expect(read(text(1, 3), "2026-12-28", "next")).toEqual(day("2027-01-03"));
      expect(read(text(1, 1), "2024-07-02", "nearest")).toEqual(
        day("2025-01-01"),
      );
      expect(read(text(1, 3), "2026-12-28", "latest")).toEqual(
        day("2026-01-03"),
      );
      expect(read(text(12, 28), "2027-01-03", "nearest")).toEqual(
        day("2026-12-28"),
      );
      expect(read(text(12, 28), "2027-01-03", "latest")).toEqual(
        day("2026-12-28"),
      );
      expect(read(`${text(1, 3)}/2020`, today, "next")).toEqual(
        day("2020-01-03"),
      );
      expect(read("2030-01-03", today, "latest")).toEqual(day("2030-01-03"));
      expect(read(text(2, 29), "2100-01-01", "next")).toEqual(
        day("2104-02-29"),
      );
      expect(read(text(2, 29), "2100-01-01", "latest")).toEqual(
        day("2096-02-29"),
      );
      expect(read(text(2, 29), "2027-01-01", "nearest")).toEqual(
        day("2028-02-29"),
      );
    });

    test(`${locale} reads a range end from its start even for an older period`, () => {
      const range = { onOrAfter: "2020-12-28" };
      expect(read(text(1, 3), today, range)).toEqual(day("2021-01-03"));
      expect(read(text(12, 28), today, range)).toEqual(day("2020-12-28"));
      expect(read(text(2, 29), today, range)).toEqual(day("2024-02-29"));
      expect(read("2019-10-12", today, range)).toEqual(day("2019-10-12"));
    });
  }
});
