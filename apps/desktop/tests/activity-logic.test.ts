import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import contract from "../fixtures/activity-contract.json" with { type: "json" };
import {
  apportionWhole,
  appTotals,
  documentName,
  shiftDate,
  timedSegments,
  totalDurationMs,
} from "../src/activity/activity-logic";
import { STOP_REASON_KEYS } from "../src/activity/activity-outages";
import {
  ACTIVITY_CALENDAR_SOURCES,
  ACTIVITY_CHANGED_EVENT,
  ACTIVITY_DETAILS_ACCESS,
  ACTIVITY_RECORDING_STATUSES,
  ACTIVITY_RETENTIONS,
  isActivityDaySnapshot,
  isActivityDeletionOutcome,
  isActivitySettingsSnapshot,
  MAX_ACTIVITY_METADATA_BYTES,
} from "../src/activity/activity-types";
import english from "../src/i18n/langs/en.json" with { type: "json" };

const MINUTE = 60_000;
const BASE_INSTANT = Temporal.Instant.from("2026-03-10T08:00:00Z");

const at = (minute: number) => BASE_INSTANT.add({ minutes: minute }).toString();

const segment = (app: string, startMinute: number, endMinute: number) => ({
  appIdentifier: app,
  appName: app.toUpperCase(),
  end: at(endMinute),
  start: at(startMinute),
});

describe("activity contract", () => {
  test("the frontend lists the values the native side serializes", () => {
    expect(contract.retentions).toEqual([...ACTIVITY_RETENTIONS]);
    expect(contract.recordingStatuses).toEqual([
      ...ACTIVITY_RECORDING_STATUSES,
    ]);
    expect(contract.detailsAccess).toEqual([...ACTIVITY_DETAILS_ACCESS]);
    expect(contract.calendarSources).toEqual([...ACTIVITY_CALENDAR_SOURCES]);
    expect(contract.maxMetadataBytes).toBe(MAX_ACTIVITY_METADATA_BYTES);
    expect(contract.changedEvent).toBe(ACTIVITY_CHANGED_EVENT);
  });

  test("every native stop reason has a day-view label", () => {
    expect(Object.keys(STOP_REASON_KEYS).toSorted()).toEqual(
      Object.keys(contract.stopReasons).toSorted(),
    );
    const labels = Object.keys(english.activity.stopReason);
    for (const [reason, key] of Object.entries(STOP_REASON_KEYS)) {
      // The one reason each system words its own way.
      const wordings =
        reason === "keychainNotAnswering"
          ? [`${reason}Mac`, `${reason}Pc`]
          : [reason];
      expect(wordings.map((name) => `stopReason.${name}`)).toContain(key);
      expect(labels).toEqual(expect.arrayContaining(wordings));
    }
    expect(labels).toHaveLength(Object.keys(contract.stopReasons).length + 1);
    expect(english.activity.stopReason.samplerStalled).toBe(
      "Activity stopped responding",
    );
  });

  test("a snapshot is validated before use", () => {
    const snapshot = {
      date: "2026-03-10",
      pendingBatch: null,
      deletionStatus: "available",
      manualAssignments: [],
      skipped: [],
      draftedEntries: [],
      earliestDate: "2026-02-09",
      latestDate: "2026-03-10",
      excludedApps: [{ identifier: "com.example.app", name: "App" }],
      otherAccountHistoryDays: 0,
      captureDetails: false,
      detectCalls: true,
      calendarSource: "off",
      appNameOnlyApps: [],
      browserApps: [],
      sourceAppVisuals: [],
      browserTitleApps: [],
      browserTitlesManaged: false,
      detailsAccess: "disabled",
      persistence: "encrypted",
      recordingStatus: "recording",
      retention: "month",
      segments: [segment("word", 0, 5)],
      today: "2026-03-10",
      unreadable: false,
      newerFormatDay: false,
      gaps: [],
      outages: { status: "read", outages: [] },
      stoppedReason: null,
    };
    expect(isActivityDaySnapshot(snapshot)).toBe(true);
    expect(isActivityDaySnapshot({ ...snapshot, latestDate: undefined })).toBe(
      false,
    );
    expect(isActivityDaySnapshot({ ...snapshot, skipped: [1] })).toBe(false);
    expect(isActivityDaySnapshot({ ...snapshot, latestDate: 123 })).toBe(false);
    for (const deletionStatus of Object.keys(contract.deletionStatuses)) {
      expect(isActivityDaySnapshot({ ...snapshot, deletionStatus })).toBe(true);
    }
    for (const deletionStatus of [undefined, null, "unknown", "__proto__"]) {
      expect(isActivityDaySnapshot({ ...snapshot, deletionStatus })).toBe(
        false,
      );
    }
    const missingDeletionStatus = { ...snapshot };
    Reflect.deleteProperty(missingDeletionStatus, "deletionStatus");
    expect(isActivityDaySnapshot(missingDeletionStatus)).toBe(false);
    expect(
      isActivityDaySnapshot({
        ...snapshot,
        sourceAppVisuals: [
          {
            key: "word",
            color: null,
            iconDataUrl: "https://example.com/icon.png",
          },
        ],
      }),
    ).toBe(false);
    expect(
      isActivityDaySnapshot({
        ...snapshot,
        sourceAppVisuals: [
          {
            key: "word",
            color: "#123abc",
            iconDataUrl: "data:image/png;base64,QUJD",
          },
        ],
      }),
    ).toBe(true);
    for (const days of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2",
      undefined,
    ]) {
      expect(
        isActivityDaySnapshot({ ...snapshot, otherAccountHistoryDays: days }),
      ).toBe(false);
    }
    expect(isActivityDaySnapshot({ ...snapshot, captureDetails: "yes" })).toBe(
      false,
    );
    expect(isActivityDaySnapshot({ ...snapshot, detectCalls: undefined })).toBe(
      false,
    );
    for (const calendarSource of [undefined, "google", true]) {
      expect(isActivityDaySnapshot({ ...snapshot, calendarSource })).toBe(
        false,
      );
    }
    expect(
      isActivityDaySnapshot({ ...snapshot, calendarSource: "microsoft365" }),
    ).toBe(true);
    expect(
      isActivityDaySnapshot({
        ...snapshot,
        segments: [{ ...segment("teams", 0, 5), call: true }],
      }),
    ).toBe(true);
    expect(
      isActivityDaySnapshot({
        ...snapshot,
        segments: [{ ...segment("teams", 0, 5), call: "yes" }],
      }),
    ).toBe(false);
    expect(
      isActivityDaySnapshot({ ...snapshot, detailsAccess: "unknown" }),
    ).toBe(false);
    for (const invalid of [
      "a".repeat(MAX_ACTIVITY_METADATA_BYTES + 1),
      "é".repeat(MAX_ACTIVITY_METADATA_BYTES / 2 + 1),
      "line\nfeed",
      "null\u0000byte",
      123,
    ]) {
      for (const field of ["windowTitle", "document"]) {
        expect(
          isActivityDaySnapshot({
            ...snapshot,
            segments: [{ ...segment("word", 0, 5), [field]: invalid }],
          }),
        ).toBe(false);
      }
    }
    expect(
      isActivityDaySnapshot({
        ...snapshot,
        segments: [
          {
            ...segment("word", 0, 5),
            windowTitle: "é".repeat(MAX_ACTIVITY_METADATA_BYTES / 2),
            document: null,
          },
        ],
      }),
    ).toBe(true);
    expect(isActivityDaySnapshot({ ...snapshot, retention: "year" })).toBe(
      false,
    );
    expect(
      isActivityDaySnapshot({ ...snapshot, segments: [{ appName: "x" }] }),
    ).toBe(false);
    for (const reason of Object.keys(contract.stopReasons)) {
      expect(
        isActivityDaySnapshot({
          ...snapshot,
          stoppedReason: reason,
          outages: {
            status: "read",
            outages: [{ start: at(0), end: at(5), reason }],
          },
        }),
      ).toBe(true);
    }
    expect(
      isActivityDaySnapshot({
        ...snapshot,
        outages: { status: "unreadable" },
      }),
    ).toBe(true);
    for (const display of Object.keys(contract.gapDisplays)) {
      for (const endedBy of Object.keys(contract.gapEnds)) {
        expect(
          isActivityDaySnapshot({
            ...snapshot,
            gaps: [{ start: at(5), end: at(20), endedBy, display }],
          }),
        ).toBe(true);
      }
    }
    for (const invalid of [
      { gaps: undefined },
      { gaps: [{ start: at(5), end: at(20), endedBy: "input" }] },
      {
        gaps: [
          {
            start: at(5),
            end: at(20),
            endedBy: "__proto__",
            display: "locked",
          },
        ],
      },
      { newerFormatDay: "yes" },
      { newerFormatDay: undefined },
      { stoppedReason: "unknown" },
      { stoppedReason: undefined },
      { outages: [] },
      { outages: { status: "read" } },
      {
        outages: {
          status: "read",
          outages: [{ start: at(0), end: at(5), reason: "__proto__" }],
        },
      },
    ]) {
      expect(isActivityDaySnapshot({ ...snapshot, ...invalid })).toBe(false);
    }
    expect(isActivityDaySnapshot({ ...snapshot, newerFormatDay: true })).toBe(
      true,
    );
    expect(isActivityDaySnapshot({ ...snapshot, newerFormatDay: false })).toBe(
      true,
    );
    for (const outcome of Object.keys(contract.deletionOutcomes)) {
      expect(isActivityDeletionOutcome(outcome)).toBe(true);
    }
    expect(isActivityDeletionOutcome("unknown")).toBe(false);
  });

  test("a settings snapshot is validated before use", () => {
    const settings = {
      date: "2026-03-10",
      today: "2026-03-10",
      earliestDate: "2026-02-09",
      latestDate: "2026-03-10",
      deletionStatus: "available",
      persistence: "encrypted",
      recordingStatus: "recording",
      stoppedReason: null,
      retention: "month",
      excludedApps: [],
      scopedExclusions: [
        {
          app: {
            identifier: "com.microsoft.outlook",
            name: "Microsoft Outlook",
          },
          keyword: "Osobní",
        },
      ],
      otherAccountHistoryDays: 0,
      captureDetails: false,
      detectCalls: true,
      calendarSource: "off",
      appNameOnlyApps: [],
      detailsAccess: "disabled",
      browserApps: [],
      browserTitleApps: [],
      browserTitlesManaged: false,
      apps: [{ identifier: "com.example.app", name: "App" }],
      sourceAppVisuals: [],
    };
    expect(isActivitySettingsSnapshot(settings)).toBe(true);
    const pause = { type: "timed", resumeAt: "2026-03-10T12:15:00Z" };
    expect(isActivitySettingsSnapshot({ ...settings, pause })).toBe(false);
    expect(
      isActivitySettingsSnapshot({
        ...settings,
        pause,
        recordingStatus: "paused",
      }),
    ).toBe(true);
    expect(
      isActivitySettingsSnapshot({
        ...settings,
        pause: { ...pause, resumeAt: "invalid" },
        recordingStatus: "paused",
      }),
    ).toBe(false);
    expect(isActivitySettingsSnapshot({ ...settings, apps: undefined })).toBe(
      false,
    );
    expect(
      isActivitySettingsSnapshot({ ...settings, apps: [{ name: "App" }] }),
    ).toBe(false);
    for (const scopedExclusions of [
      undefined,
      [{ app: settings.scopedExclusions[0]?.app, keyword: "  " }],
      [{ keyword: "Osobní" }],
    ]) {
      expect(
        isActivitySettingsSnapshot({ ...settings, scopedExclusions }),
      ).toBe(false);
    }
    expect(
      isActivitySettingsSnapshot({ ...settings, deletionStatus: "gone" }),
    ).toBe(false);
  });
});

describe("activity day logic", () => {
  test("segments are parsed, ordered and empty ones dropped", () => {
    const segments = timedSegments([
      segment("mail", 30, 40),
      segment("word", 0, 10),
      segment("empty", 50, 50),
    ]);
    expect(segments.map((item) => item.appIdentifier)).toEqual([
      "word",
      "mail",
    ]);
    expect(totalDurationMs(segments)).toBe(20 * MINUTE);
  });

  test("a call segment keeps its flag and others default to no call", () => {
    const segments = timedSegments([
      segment("word", 0, 10),
      { ...segment("teams", 10, 40), call: true },
    ]);
    expect(segments.map((item) => item.call)).toEqual([false, true]);
  });

  test("app totals add up per app, longest first", () => {
    const totals = appTotals(
      timedSegments([
        segment("word", 0, 10),
        segment("mail", 10, 35),
        segment("word", 35, 40),
      ]),
    );
    expect(totals).toEqual([
      { durationMs: 25 * MINUTE, identifier: "mail", name: "MAIL" },
      { durationMs: 15 * MINUTE, identifier: "word", name: "WORD" },
    ]);
  });

  test("legacy app-only segments still parse and path display uses only the file name", () => {
    const parsed = timedSegments([segment("word", 0, 5)]);
    expect(parsed.at(0)?.document).toBeNull();
    expect(parsed.at(0)?.windowTitle).toBeNull();
    expect(documentName("/private/folder/memo.docx")).toBe("memo.docx");
    expect(documentName("C:\\private\\folder\\memo.docx")).toBe("memo.docx");
  });

  test("apportioning keeps a fixed total and refuses one outside the values' range", () => {
    expect(apportionWhole([0.5, 0.5, 0.5], 2)).toEqual([1, 1, 0]);
    expect(apportionWhole([1.2, 2.9], 4)).toEqual([1, 3]);
    expect(() => apportionWhole([1.2, 2.9], 6)).toThrow("outside the values");
    expect(() => apportionWhole([1.2, 2.9], 2)).toThrow("outside the values");
  });

  test("calendar dates shift across month and year boundaries", () => {
    expect(shiftDate("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDate("2028-02-28", 1)).toBe("2028-02-29");
  });
});
