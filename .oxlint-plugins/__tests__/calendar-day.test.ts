import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const PLUGIN = "calendar-day";

describe.serial("calendar-day/no-utc-user-day", () => {
  const RULE = "no-utc-user-day";

  test("rejects UTC calendar-day reads outside the ledger", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          'import { Temporal, todayFor } from "@stll/time";',
          "declare const createdAt: Date;",
          'export const a = Temporal.Now.plainDateISO("UTC");',
          'export const b = todayFor("UTC");',
          "export const c = createdAt.toISOString().slice(0, 10);",
          "export const d = createdAt.getUTCDate();",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([3, 4, 5, 6]);
  });

  test("permits the user's zone", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          'import { Temporal, todayFor } from "@stll/time";',
          "declare const viewerZone: string;",
          "export const a = todayFor(viewerZone);",
          "export const b = Temporal.Now.plainDateISO(viewerZone);",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([]);
  });
});

describe.serial("calendar-day/no-viewer-day-comparison", () => {
  const RULE = "no-viewer-day-comparison";

  test("rejects a stored date compared with the device's day", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          'import { Temporal, todayFor } from "@stll/time";',
          "declare const localISODate: (date?: Date) => string;",
          "declare const dueDate: string;",
          "const today = localISODate();",
          "export const a = dueDate < localISODate();",
          "export const b = dueDate < today;",
          "export const c = todayFor(Temporal.Now.timeZoneId()).toString() > dueDate;",
          "export const d = Temporal.PlainDate.compare(dueDate, Temporal.Now.plainDateISO());",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([5, 6, 7, 8]);
  });

  test("permits the day of a named zone and the day of an instant", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          'import { todayFor } from "@stll/time";',
          "declare const localISODate: (date?: Date) => string;",
          "declare const createdAt: Date;",
          "declare const dueDate: string;",
          "declare const zone: string;",
          "export const a = dueDate < todayFor(zone).toString();",
          "export const b = localISODate(createdAt) === dueDate;",
          "export const c = [localISODate()];",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([]);
  });
});

describe.serial("calendar-day/no-local-day-format", () => {
  const RULE = "no-local-day-format";
  const declarations = [
    'import { MEDIUM_DATE_FORMAT, UTC_MEDIUM_DATE_FORMAT } from "@/lib/relative-time";',
    'import { MEDIUM_DATE } from "./dates";',
    "declare const format: { dateTime: (...args: unknown[]) => string };",
    "declare const plainDateEpoch: (date: string) => number;",
    "declare const row: { dueAt: string; dueDate: string; paidOn: string; sentAt: string };",
    'const LONG = { dateStyle: "long" } as const;',
  ];

  test("rejects a stored day formatted in the reader's zone", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          ...declarations,
          "format.dateTime(new Date(row.dueAt), LONG);",
          'format.dateTime(new Date(row.dueDate), { dateStyle: "long" });',
          "format.dateTime(new Date(row.paidOn));",
          "format.dateTime(plainDateEpoch(row.dueDate), { ...LONG });",
          `format.dateTime(new Date(\`\${row.dueDate}T00:00:00Z\`), LONG);`,
          "format.dateTime(new Date(row.dueDate), MEDIUM_DATE_FORMAT);",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([7, 8, 9, 10, 11, 12]);
  });

  test("follows the day through names, fields and the platform's formatters", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          ...declarations,
          "const { dueDate, paidOn: paid } = row;",
          "const due = new Date(row.dueDate);",
          "const stored = row.dueAt;",
          "const maybe = stored === null ? null : parseDeterministicDate(stored);",
          'const formatter = new Intl.DateTimeFormat("en", LONG);',
          "format.dateTime(due, LONG);",
          "format.dateTime(new Date(dueDate), LONG);",
          "format.dateTime(new Date(paid), LONG);",
          "format.dateTime(maybe, LONG);",
          'due.toLocaleDateString("en", LONG);',
          "new Date(row.dueDate).toLocaleString();",
          "formatter.format(due);",
          'new Intl.DateTimeFormat("en").formatToParts(new Date(row.paidOn));',
          "const show = ({ dueDate: day }: typeof row) => format.dateTime(new Date(day), LONG);",
          "format.dateTime(due, { ...LONG, timeZone: undefined });",
          'format.dateTime(due, { ...LONG, timeZone: "Europe/Prague" });',
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
  });

  test("permits the same spellings in UTC and of an instant", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          ...declarations,
          "declare const zone: string;",
          "const { sentAt } = row;",
          "const sent = new Date(sentAt);",
          "const due = new Date(row.dueDate);",
          'const formatter = new Intl.DateTimeFormat("en", { ...LONG, timeZone: "UTC" });',
          "format.dateTime(sent, LONG);",
          'sent.toLocaleDateString("en", LONG);',
          "formatter.format(due);",
          'due.toLocaleDateString("en", { timeZone: "UTC" });',
          "format.dateTime(due, { ...LONG, timeZone: zone });",
          "[1200].map((amount) => amount.toLocaleString());",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([]);
  });

  test("permits a day in a named zone, an instant and options it cannot read", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          ...declarations,
          "format.dateTime(new Date(row.dueAt), UTC_MEDIUM_DATE_FORMAT);",
          'format.dateTime(new Date(row.dueDate), { ...LONG, timeZone: "UTC" });',
          "format.dateTime(plainDateEpoch(row.dueDate), MEDIUM_DATE);",
          "format.dateTime(new Date(row.sentAt), LONG);",
          `format.dateTime(new Date(\`\${row.dueDate}T09:00:00Z\`), LONG);`,
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([]);
  });
});

describe.serial("calendar-day/no-wall-clock-scheduler-decision", () => {
  const RULE = "no-wall-clock-scheduler-decision";

  test("rejects wall-clock reads outside the ledger", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          'import { Temporal } from "@stll/time";',
          "export const a = new Date();",
          "export const b = Date.now();",
          "export const c = Temporal.Now.instant();",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([2, 3, 4]);
  });

  test("permits decisions on the due slot", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          'import { Temporal } from "@stll/time";',
          "declare const viewerZone: string;",
          "declare const dueAt: { instant: Temporal.Instant; dayIn: (zone: string) => Temporal.PlainDate };",
          "export const a = dueAt.dayIn(viewerZone);",
          "export const b = new Date(dueAt.instant.epochMilliseconds);",
        ].join("\n"),
        { plugin: PLUGIN },
      ),
    ).toEqual([]);
  });
});
