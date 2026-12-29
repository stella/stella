import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  dayEntryNarrativePreview,
  DESKTOP_ACTIVITY_REVIEW_LIMIT,
  DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH,
  desktopDayEntriesResponseSchema,
  desktopMatterCandidatesQuerySchema,
  desktopMatterCandidatesResponseSchema,
  desktopMatterResolveBodySchema,
  desktopTimeEntryBatchReplySchema,
  desktopTimeEntryBatchSchema,
  desktopTimeEntryBatchStatusRequestSchema,
  desktopTimeEntryBatchStatusSchema,
} from "./desktop-time-entries";

const entry = {
  matterId: "00000000-0000-4000-8000-000000000001",
  dateWorked: "2026-10-09",
  timezoneId: "Europe/Prague",
  durationMinutes: 6,
  narrative: "Reviewed document",
  billable: true,
};

test.each([
  "0001-01-01",
  "0099-12-31",
  "2000-02-29",
  "2024-02-29",
  "9999-12-31",
])("desktop batch accepts the existing calendar day %s", (dateWorked) => {
  expect(
    v.safeParse(desktopTimeEntryBatchSchema, {
      idempotencyKey: "calendar-day",
      entries: [{ ...entry, dateWorked }],
    }).success,
  ).toBe(true);
});

test.each(["2026-02-30", "1900-02-29", "2026-04-31", "0000-01-01"])(
  "desktop batch rejects the nonexistent CE day %s",
  (dateWorked) => {
    expect(v.is(v.pipe(v.string(), v.isoDate()), dateWorked)).toBe(true);
    expect(
      v.safeParse(desktopTimeEntryBatchSchema, {
        idempotencyKey: "calendar-day",
        entries: [{ ...entry, dateWorked }],
      }).success,
    ).toBe(false);
  },
);

test("desktop batch permits only reviewed billing fields and bounded whole durations", () => {
  const body = { idempotencyKey: "day-review", entries: [entry] };
  expect(v.safeParse(desktopTimeEntryBatchSchema, body).success).toBe(true);
  for (const invalid of [
    { ...body, entries: [] },
    {
      ...body,
      entries: Array.from(
        { length: DESKTOP_ACTIVITY_REVIEW_LIMIT + 1 },
        () => entry,
      ),
    },
    { ...body, entries: [{ ...entry, durationMinutes: 1.5 }] },
    { ...body, entries: [{ ...entry, durationMinutes: 1441 }] },
    { ...body, entries: [{ ...entry, windowTitle: "private" }] },
    { ...body, organizationId: "untrusted" },
    { ...body, idempotencyKey: "" },
  ]) {
    expect(v.safeParse(desktopTimeEntryBatchSchema, invalid).success).toBe(
      false,
    );
  }
});
test("desktop candidates require complete local-matching signals, the billing default and unit and a bounded response", () => {
  const matter = {
    id: entry.matterId,
    name: "Matter",
    reference: "M-1",
    color: null,
    clientName: null,
    signals: {
      lastWorkedAt: null,
      newlyAssignedAt: null,
      upcomingDeadline: null,
    },
    billableByDefault: true,
  };
  const response = { matters: [matter], timeMinimumUnitMinutes: 6 };
  expect(
    v.safeParse(desktopMatterCandidatesResponseSchema, response).success,
  ).toBe(true);
  for (const invalid of [
    { ...response, matters: [{ ...matter, signals: { lastWorkedAt: null } }] },
    {
      ...response,
      matters: [{ ...matter, billableByDefault: undefined }],
    },
    {
      ...response,
      matters: Array.from(
        { length: DESKTOP_ACTIVITY_REVIEW_LIMIT + 1 },
        () => matter,
      ),
    },
    { matters: [matter] },
    // The unit is a whole divisor of an hour.
    { ...response, timeMinimumUnitMinutes: 0 },
    { ...response, timeMinimumUnitMinutes: 7 },
    { ...response, timeMinimumUnitMinutes: 2.5 },
  ]) {
    expect(
      v.safeParse(desktopMatterCandidatesResponseSchema, invalid).success,
    ).toBe(false);
  }
});

test("desktop matter lookups name the reviewed calendar day", () => {
  const ids = [entry.matterId];
  expect(
    v.safeParse(desktopMatterCandidatesQuerySchema, { date: "2026-10-07" })
      .success,
  ).toBe(true);
  expect(
    v.safeParse(desktopMatterResolveBodySchema, { date: "2026-10-07", ids })
      .success,
  ).toBe(true);
  for (const invalid of [{}, { date: "2026-02-30" }, { date: "07.10.2026" }]) {
    expect(
      v.safeParse(desktopMatterCandidatesQuerySchema, invalid).success,
    ).toBe(false);
    expect(
      v.safeParse(desktopMatterResolveBodySchema, { ...invalid, ids }).success,
    ).toBe(false);
  }
});

test("batch recovery accepts a key with or without the reviewed entries", () => {
  expect(
    v.safeParse(desktopTimeEntryBatchStatusRequestSchema, {
      idempotencyKey: "retry",
    }).success,
  ).toBe(true);
  expect(
    v.safeParse(desktopTimeEntryBatchStatusRequestSchema, {
      idempotencyKey: "retry",
      windowTitle: "private",
    }).success,
  ).toBe(false);
  expect(
    v.is(desktopTimeEntryBatchStatusRequestSchema, {
      idempotencyKey: "retry",
      entries: [entry],
    }),
  ).toBe(true);
  for (const entries of [[], [{ ...entry, windowTitle: "private" }]]) {
    expect(
      v.is(desktopTimeEntryBatchStatusRequestSchema, {
        idempotencyKey: "retry",
        entries,
      }),
    ).toBe(false);
  }
  for (const valid of [
    {
      type: "committed",
      verification: "entries_matched",
      entries: [
        {
          id: "entry",
          matterId: entry.matterId,
          updatedAt: "2026-10-09T15:00:00.123Z",
        },
      ],
    },
    { type: "cancelled" },
    { type: "committed", entries: [{ id: "entry", matterId: entry.matterId }] },
  ]) {
    expect(v.safeParse(desktopTimeEntryBatchStatusSchema, valid).success).toBe(
      true,
    );
  }
  for (const invalid of [
    { type: "missing" },
    {
      type: "committed",
      entries: [
        {
          id: "entry",
          matterId: entry.matterId,
          updatedAt: "2026-10-09T15:00:00.123Z",
        },
      ],
    },
    {
      type: "committed",
      verification: "entries_matched",
      entries: [
        {
          id: "entry",
          matterId: entry.matterId,
          updatedAt: "2026-10-09T15:00:00.1234Z",
        },
      ],
    },
    { type: "cancelled", verification: "entries_matched" },
    {
      type: "committed",
      entries: [
        { id: "entry", matterId: entry.matterId, updatedAt: "yesterday" },
      ],
    },
    { type: "committed", entries: [] },
    { type: "cancelled", entries: [] },
  ]) {
    expect(
      v.safeParse(desktopTimeEntryBatchStatusSchema, invalid).success,
    ).toBe(false);
  }
});

test("a day entry's narrative arrives as its start, on one line, within the schema's bound", () => {
  expect(dayEntryNarrativePreview("  Call with\n\tthe client  ")).toBe(
    "Call with the client",
  );
  const pieces = ["a", " ", "\n", "é", "😀", "語", "\uD800"];
  for (let length = 0; length < 700; length += 7) {
    const narrative = Array.from(
      { length },
      (_, index) => pieces[(index * 5 + length) % pieces.length],
    ).join("");
    const preview = dayEntryNarrativePreview(narrative);
    expect(preview.length).toBeLessThanOrEqual(
      DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH,
    );
    // Never half of a surrogate pair, never a line break.
    expect(preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(preview).not.toMatch(/\s{2}|\n/u);
    const whole = narrative.replaceAll(/\s+/gu, " ").trim();
    if (whole.length > DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH) {
      expect(preview.endsWith("…")).toBe(true);
    }
    expect(
      v.safeParse(desktopDayEntriesResponseSchema, {
        entries: [
          {
            id: "entry",
            matterId: "matter",
            matterName: "Lease",
            matterReference: "A/1",
            narrative: preview,
            durationMinutes: 45,
            billedMinutes: 48,
            splitFrom: null,
          },
        ],
      }).success,
    ).toBe(true);
  }
});

test("replay and status keep a partial removal distinct from a saved batch", () => {
  const survivor = { id: "second", matterId: entry.matterId };
  const removed = {
    type: "removed",
    removedEntryIds: ["first"],
    remaining: [{ ...survivor, index: 1 }],
  };
  for (const schema of [
    desktopTimeEntryBatchReplySchema,
    desktopTimeEntryBatchStatusSchema,
  ]) {
    expect(v.is(schema, removed)).toBe(true);
    expect(v.is(schema, { ...removed, remaining: [] })).toBe(true);
    expect(v.is(schema, { ...removed, entries: [survivor] })).toBe(false);
    expect(v.is(schema, { ...removed, verification: "entries_matched" })).toBe(
      false,
    );
    expect(v.is(schema, { ...removed, removedEntryIds: [] })).toBe(false);
  }
});
