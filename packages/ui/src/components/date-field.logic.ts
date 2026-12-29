import { Temporal } from "temporal-polyfill/full";

import { createDigits, digitValue, withPlainDigits } from "./field-digits";

export type YearlessDate =
  "next" | "latest" | "nearest" | { onOrAfter: string };

type DateReading =
  | { type: "date"; value: string }
  | { type: "empty" }
  | { type: "invalid" }
  | { type: "monthLimit"; month: string; year: string; days: string };

const normalText = (text: string, language: string) =>
  text
    .trim()
    .toLocaleLowerCase(language)
    .replace(/[ً-ْ]/gu, "")
    .replaceAll("’", "'")
    .replace(/[\u061c\u200e\u200f]/gu, "")
    .replace(/\s+/gu, " ");

const dateReading = (day: Temporal.PlainDate): DateReading => ({
  type: "date",
  value: day.toString(),
});

/** Resolve only the omitted year. Explicit dates and the field's bounds
 * keep their usual validation. A skipped century can separate leap days
 * by eight years. Never let a short month clamp the day the person typed. */
const inferredYear = (
  today: Temporal.PlainDate,
  month: number,
  day: number,
  choice: YearlessDate,
) => {
  const anchor =
    typeof choice === "object"
      ? Temporal.PlainDate.from(choice.onOrAfter)
      : today;
  const occurrence = (step: 1 | -1) => {
    for (let offset = 0; offset <= 8; offset++) {
      const candidate = Temporal.PlainDate.from({
        year: anchor.year + step * offset,
        month,
        day,
      });
      if (
        candidate.day === day &&
        Temporal.PlainDate.compare(candidate, anchor) * step >= 0
      ) {
        return candidate;
      }
    }
    return undefined;
  };
  if (choice === "latest") {
    return occurrence(-1)?.year;
  }
  const next = occurrence(1);
  if (choice !== "nearest" || !next) {
    return next?.year;
  }
  const previous = occurrence(-1);
  // On an exact tie prefer the upcoming day.
  return previous && previous.until(anchor).days < anchor.until(next).days
    ? previous.year
    : next.year;
};

/** The app's language supplies words. The person's region supplies the order
 * of the numbers, even when those two preferences differ. */
export const dateReader = (locale: string, language: string) => {
  const relative = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  const digits = createDigits(locale);
  const normalize = (text: string) =>
    normalText(withPlainDigits(text, digits), language);
  const { compare } = new Intl.Collator(language, { usage: "search" });
  const todayWord = normalize(relative.format(0, "day"));
  const tomorrowWord = normalize(relative.format(1, "day"));
  const format = new Intl.DateTimeFormat(locale, {
    calendar: "gregory",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  const numeric = new Intl.DateTimeFormat(locale, {
    calendar: "gregory",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });
  const order = numeric
    .formatToParts(0)
    .map(({ type }) => type)
    .filter((type) => type === "day" || type === "month" || type === "year");
  const short = order.filter((type) => type !== "year");
  const display = (day: Temporal.PlainDate) =>
    format.format(day.toZonedDateTime("UTC").epochMilliseconds);
  const date = (year: number, month: number, day: number): DateReading => {
    if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) {
      return { type: "invalid" };
    }
    const start = Temporal.PlainDate.from({ year, month, day: 1 });
    if (day > start.daysInMonth) {
      const monthName = new Intl.DateTimeFormat(language, {
        month: "long",
        calendar: "gregory",
        timeZone: "UTC",
      });
      const numbers = new Intl.NumberFormat(locale, { useGrouping: false });
      return {
        type: "monthLimit",
        month: monthName.format(start.toZonedDateTime("UTC").epochMilliseconds),
        days: numbers.format(start.daysInMonth),
        year: numbers.format(year),
      };
    }
    return dateReading(start.with({ day }));
  };
  const read = (
    input: string,
    today: string,
    yearlessDate: YearlessDate = "nearest",
  ): DateReading => {
    const text = normalize(input);
    if (!text) {
      return { type: "empty" };
    }
    const current = Temporal.PlainDate.from(today);
    if (compare(text, todayWord) === 0) {
      return dateReading(current);
    }
    if (compare(text, tomorrowWord) === 0) {
      return dateReading(current.add({ days: 1 }));
    }
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text);
    if (iso) {
      return date(digitValue(iso[1]), digitValue(iso[2]), digitValue(iso[3]));
    }
    const pieces =
      /^(\d{1,4})\s*([./-])\s*(\d{1,2})(?:\s*\2\s*(\d{1,4}))?\.?$/u.exec(text);
    if (pieces) {
      const parts = [pieces[1], pieces[3], pieces[4]];
      const keys = pieces[4] === undefined ? short : order;
      const day = parts[keys.indexOf("day")];
      const month = parts[keys.indexOf("month")];
      const year = parts[order.indexOf("year")];
      if (
        !day ||
        !month ||
        day.length > 2 ||
        month.length > 2 ||
        (pieces[4] !== undefined && year?.length !== 4)
      ) {
        return { type: "invalid" };
      }
      const m = digitValue(month);
      const d = digitValue(day);
      if (pieces[4] !== undefined) {
        return date(digitValue(year), m, d);
      }
      if (m < 1 || m > 12 || d < 1 || d > 31) {
        return date(current.year, m, d);
      }
      return date(
        inferredYear(current, m, d, yearlessDate) ?? current.year,
        m,
        d,
      );
    }
    // A formatted value can be pasted back, or edited in place. Compare
    // complete spellings so that extra text never disappears on blur.
    const numbers = text.match(/\d+/gu);
    if (numbers?.length === 2) {
      const year = digitValue(numbers.find((n) => n.length === 4));
      const day = digitValue(numbers.find((n) => n.length <= 2));
      if (year >= 1000 && day >= 1 && day <= 31) {
        for (let month = 1; month <= 12; month++) {
          const candidate = Temporal.PlainDate.from({ year, month, day });
          if (compare(normalize(display(candidate)), text) === 0) {
            return dateReading(candidate);
          }
        }
      }
    }
    return { type: "invalid" };
  };
  return {
    read,
    format: (iso: string) => display(Temporal.PlainDate.from(iso)),
  };
};
