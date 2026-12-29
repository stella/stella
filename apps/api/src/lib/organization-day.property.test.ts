import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { parseTimeZoneId, Temporal } from "@stll/time";
import type { TimeZoneId } from "@stll/time";

import { BILLING_STATUS, organizationSettings } from "@/api/db/schema";
import type { PracticeJurisdiction } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { updateOrganizationSettingsHandler } from "@/api/handlers/organization-settings/update";
import type { TimeEntryExportData } from "@/api/handlers/time-entries/export-query";
import { renderLedes } from "@/api/handlers/time-entries/ledes/export";
import { renderTimesheetPdf } from "@/api/handlers/time-entries/pdf/export";
import { toSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { daysUntilDate } from "@/api/lib/scouts/work-attention.logic";
import { resolveWorkAsOf } from "@/api/lib/work-obligations/at-risk";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Every path that decides "which day is it" for an organization must answer
// with the calendar day in the organization's zone, including the hours after
// local midnight when the UTC day is still the previous (or already the next)
// one, and on DST transition days.

const ZONES = [
  "UTC",
  "Europe/Prague",
  "America/New_York",
  "America/Los_Angeles",
  "America/St_Johns",
  "Pacific/Auckland",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Pacific/Kiritimati",
  "Pacific/Pago_Pago",
] as const;

const zoneId = (zone: string): TimeZoneId =>
  parseTimeZoneId(zone) ?? panic(`Runtime does not know ${zone}`);

const workspaceId = toSafeId<"workspace">("ws_property");

// Independent oracle: ICU's calendar fields for the zone, not Temporal.
const oracleFormats = new Map<string, Intl.DateTimeFormat>();
const localDateOracle = (zone: string, epochMilliseconds: number): string => {
  let format = oracleFormats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      calendar: "gregory",
      day: "2-digit",
      month: "2-digit",
      numberingSystem: "latn",
      timeZone: zone,
      year: "numeric",
    });
    oracleFormats.set(zone, format);
  }
  const parts = new Map(
    format
      .formatToParts(epochMilliseconds)
      .map((part) => [part.type, part.value] as const),
  );
  return `${parts.get("year") ?? "?"}-${parts.get("month") ?? "?"}-${parts.get("day") ?? "?"}`;
};

type Moment = { zone: TimeZoneId; at: Temporal.Instant; oracle: string };

/**
 * An instant within two hours of a local midnight (the first of a month half
 * of the time, where a lock month closes), or within two hours of one of the
 * zone's offset transitions.
 */
const moment: fc.Arbitrary<Moment> = fc
  .record({
    zone: fc.constantFrom(...ZONES),
    year: fc.integer({ min: 1995, max: 2039 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.oneof(fc.constant(1), fc.integer({ min: 1, max: 28 })),
    minutes: fc.integer({ min: -120, max: 120 }),
    nearTransition: fc.boolean(),
  })
  .map(({ zone, year, month, day, minutes, nearTransition }) => {
    const midnight = Temporal.PlainDate.from({ year, month, day })
      .toZonedDateTime({ timeZone: zone })
      .toInstant();
    const transition = nearTransition
      ? midnight
          .toZonedDateTimeISO(zone)
          .getTimeZoneTransition("next")
          ?.toInstant()
      : undefined;
    const at = (transition ?? midnight).add({ minutes });
    return {
      zone: zoneId(zone),
      at,
      oracle: localDateOracle(zone, at.epochMilliseconds),
    };
  });

const timeEntryRow: TimeEntryExportData["rows"][number] = {
  id: toSafeId<"timeEntry">("te_1"),
  activityGroup: "client",
  userId: "user_1",
  workItemId: null,
  dateWorked: "2026-06-14",
  durationMinutes: 60,
  billedMinutes: 60,
  rateAtEntry: cents(10_000),
  currency: "USD",
  narrative: "Work",
  invoiceNarrative: null,
  billable: true,
  noCharge: false,
  status: BILLING_STATUS.APPROVED,
  taskCode: null,
  activityCode: null,
};

const exportData = (zone: TimeZoneId): TimeEntryExportData => ({
  rows: [timeEntryRow],
  userMap: new Map([["user_1", "Alice"]]),
  timeZone: zone,
});

type SettingsRow = {
  timeZone: TimeZoneId | null;
  practiceJurisdictions: PracticeJurisdiction[];
};

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(database, ids);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const ownSettings = () => eq(organizationSettings.organizationId, ids.orgA);

/** Stores the organization's settings; answers a member's connection to them. */
const settingsDb = async (row: SettingsRow) => {
  await database
    .update(organizationSettings)
    .set({ ...row, timeLockedThroughMonth: null })
    .where(ownSettings());
  return createSafeDb(
    applicationRoleDatabase(database),
    [ids.wsA1],
    ids.orgA,
    ids.userA1,
  );
};

const lastDayOfMonth = (date: Temporal.PlainDate) =>
  date.with({ day: date.daysInMonth });

describe("organization day (properties)", () => {
  test(
    "the lock-month check closes a month once the organization's day has left it",
    async () => {
      await assertProperty(
        "the lock-month check closes a month once the organization's day has left it",
        fc.property(
          moment,
          fc.boolean(),
          async ({ zone, at, oracle }, previous) => {
            const today = Temporal.PlainDate.from(oracle);
            const lockedThrough = lastDayOfMonth(
              previous ? today.subtract({ days: 1 }) : today,
            );
            const safeDb = await settingsDb({
              timeZone: zone,
              practiceJurisdictions: [],
            });
            const result = await Result.gen(() =>
              updateOrganizationSettingsHandler({
                body: { timeLockedThroughMonth: lockedThrough.toString() },
                organizationId: ids.orgA,
                recordAuditEvent: async () => {},
                safeDb,
                now: at,
              }),
            );
            const closed = Temporal.PlainDate.compare(lockedThrough, today) < 0;
            expect(Result.isOk(result)).toBe(closed);
            expect(
              await database
                .select({ locked: organizationSettings.timeLockedThroughMonth })
                .from(organizationSettings)
                .where(ownSettings()),
            ).toEqual([{ locked: closed ? lockedThrough.toString() : null }]);
          },
        ),
        { numRuns: 100 },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "the LEDES invoice is dated on the organization's day",
    async () => {
      await assertProperty(
        "the LEDES invoice is dated on the organization's day",
        fc.property(moment, ({ zone, at, oracle }) => {
          const ledes = renderLedes({
            ...exportData(zone),
            workspaceId,
            at,
          }).unwrap().body;
          const invoiceDate = ledes.split("\n").at(2)?.split("|").at(0);
          expect(invoiceDate).toBe(oracle.replaceAll("-", ""));
        }),
        { numRuns: 100 },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "the PDF timesheet is generated on the organization's day",
    async () => {
      await assertProperty(
        "the PDF timesheet is generated on the organization's day",
        fc.property(moment, ({ zone, at, oracle }) => {
          const pdf = renderTimesheetPdf({
            ...exportData(zone),
            query: {},
            at,
          });
          expect(new TextDecoder().decode(pdf)).toContain(
            `Generated: ${oracle}`,
          );
        }),
        { numRuns: 100 },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "work without an asOf is due on the organization's day",
    async () => {
      await assertProperty(
        "work without an asOf is due on the organization's day",
        fc.property(moment, async ({ zone, at, oracle }) => {
          const asOf = await resolveWorkAsOf({
            asOf: undefined,
            safeDb: await settingsDb({
              timeZone: zone,
              practiceJurisdictions: [],
            }),
            organizationId: ids.orgA,
            at,
          });
          expect(asOf.unwrap()).toBe(oracle);
        }),
        { numRuns: 100 },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "the attention scout counts deadline days from the organization's day",
    async () => {
      await assertProperty(
        "the attention scout counts deadline days from the organization's day",
        fc.property(
          moment,
          fc.integer({ min: -3, max: 3 }),
          ({ zone, at, oracle }, shift) => {
            const date = Temporal.PlainDate.from(oracle)
              .add({ days: shift })
              .toString();
            const now = new Date(at.epochMilliseconds);
            expect(daysUntilDate({ date, now, zone })).toBe(shift);
          },
        ),
        { numRuns: 100 },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "an organization without a stored zone takes its primary jurisdiction's day",
    async () => {
      await assertProperty(
        "an organization without a stored zone takes its primary jurisdiction's day",
        fc.property(
          moment,
          fc.constantFrom(...(["CZ", "SK", "DE", "US", "GB", "PL"] as const)),
          async ({ at }, countryCode) => {
            const asOf = await resolveWorkAsOf({
              asOf: undefined,
              safeDb: await settingsDb({
                timeZone: null,
                practiceJurisdictions: [
                  { countryCode: "AT", isPrimary: false },
                  { countryCode, isPrimary: true },
                ],
              }),
              organizationId: ids.orgA,
              at,
            });
            // Independent examples for sole, primary and ambiguous zones.
            const expectedZone = {
              CZ: "Europe/Prague",
              SK: "Europe/Bratislava",
              DE: "Europe/Berlin",
              US: "UTC",
              GB: "Europe/London",
              PL: "Europe/Warsaw",
            }[countryCode];
            expect(asOf.unwrap()).toBe(
              localDateOracle(expectedZone, at.epochMilliseconds),
            );
          },
        ),
        { numRuns: 100 },
      );
    },
    propertyTestTimeout(20_000),
  );
});
