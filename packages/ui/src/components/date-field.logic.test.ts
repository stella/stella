import { describe, expect, test } from "bun:test";

import { dateReader } from "./date-field.logic";

const today = "2026-12-31";
const day = (value: string) => ({ type: "date" as const, value });
describe("regional date entry", () => {
  test.each([
    ["en-GB", "3/4", "2026-04-03"],
    ["en-US", "3/4", "2026-03-04"],
    ["cs", "3.4.", "2026-04-03"],
    ["sk", "3. 4. 2025", "2025-04-03"],
    ["ar", "٣/٤", "2026-04-03"],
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
      expect(reader.read("3/4", today)).toEqual(day("2026-03-04"));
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
