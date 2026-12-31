import { Result } from "better-result";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import {
  API_STORABLE_INSTANT_CHECK,
  apiDateSchema,
  apiDateTimeSchema,
} from "./api-date";
import {
  TIME_ENTRY_ACTIVITY_GROUPS,
  TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "./billing";
import { truncateEntityName } from "./entity-options";

export { DESKTOP_DAY_ENTRIES_TOO_MANY_CODE } from "./desktop-time-entries-codes";

export const desktopMatterSchema = v.strictObject({
  id: v.pipe(v.string(), v.maxLength(200)),
  name: v.pipe(v.string(), v.maxLength(1024)),
  reference: v.nullable(v.pipe(v.string(), v.maxLength(256))),
  color: v.nullable(v.pipe(v.string(), v.maxLength(64))),
});

export type DesktopMatter = v.InferOutput<typeof desktopMatterSchema>;

export const desktopMattersResponseSchema = v.strictObject({
  matters: v.pipe(v.array(desktopMatterSchema), v.maxLength(20)),
});

export type DesktopMattersResponse = v.InferOutput<
  typeof desktopMattersResponseSchema
>;

export const DESKTOP_ACTIVITY_REVIEW_LIMIT = 100;
export const DESKTOP_TIME_ENTRY_NARRATIVE_MAX_LENGTH =
  TIME_ENTRY_NARRATIVE_MAX_LENGTH;
export const DESKTOP_TIME_ENTRY_CODE_MAX_LENGTH = 20;

const codeSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_TIME_ENTRY_CODE_MAX_LENGTH),
);

/** UTBMS task and activity codes for clients billed electronically (LEDES),
 * otherwise the firm's activity group. */
export const desktopTimeEntryClassificationSchema = v.union([
  v.strictObject({
    type: v.literal("ledes"),
    taskCode: codeSchema,
    activityCode: codeSchema,
  }),
  v.strictObject({
    type: v.literal("activity_group"),
    activityGroup: v.picklist(TIME_ENTRY_ACTIVITY_GROUPS),
  }),
]);
export type DesktopTimeEntryClassification = v.InferOutput<
  typeof desktopTimeEntryClassificationSchema
>;
export const desktopMatterCandidateSchema = v.strictObject({
  ...desktopMatterSchema.entries,
  clientName: v.nullable(v.pipe(v.string(), v.maxLength(1024))),
  signals: v.strictObject({
    lastWorkedAt: v.nullable(v.pipe(v.string(), v.maxLength(64))),
    newlyAssignedAt: v.nullable(v.pipe(v.string(), v.maxLength(64))),
    upcomingDeadline: v.nullable(v.pipe(v.string(), v.maxLength(64))),
  }),
  /** Whether time on the matter that day bills by default, by the rule web
   * suggestions follow: the member has a rate there, or the matter has a
   * billing arrangement. */
  billableByDefault: v.boolean(),
});
export type DesktopTimeEntryMatterCandidate = v.InferOutput<
  typeof desktopMatterCandidateSchema
>;
/** The reviewed day, which decides each matter's billing default. */
export const desktopMatterCandidatesQuerySchema = v.strictObject({
  date: apiDateSchema,
});

export const desktopMatterCandidatesResponseSchema = v.strictObject({
  matters: v.pipe(
    v.array(desktopMatterCandidateSchema),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
  ),
  /** The organization's minimum billing unit, a divisor of an hour; the
   * review shows what an entry bills under it before it is created. */
  timeMinimumUnitMinutes: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(60),
    v.check((minutes) => 60 % minutes === 0),
  ),
});
export type DesktopMatterCandidatesResponse = v.InferOutput<
  typeof desktopMatterCandidatesResponseSchema
>;

const desktopMatterIdSchema = v.pipe(v.string(), v.maxLength(36), v.uuid());

/** Whether a matter the day's records name is one the member can open. */
export const DESKTOP_MATTER_ACCESS = ["accessible", "inaccessible"] as const;

/** Matters named by id: one `id` parameter per matter, each answered once,
 * in the order asked. */
/**
 * The matters a review names, up to a review's worth: more ids than a URL
 * carries, so the request is a POST with them in its body.
 */
export const desktopMatterResolveBodySchema = v.strictObject({
  /** The reviewed day, which decides each matter's billing default. */
  date: apiDateSchema,
  ids: v.pipe(
    v.array(desktopMatterIdSchema),
    v.minLength(1),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
    v.check(
      (ids) => new Set(ids).size === ids.length,
      "Each matter is named once",
    ),
  ),
});
export const isDesktopMatterId = (id: string) =>
  v.is(desktopMatterIdSchema, id);

const desktopMatterResolutionSchema = v.variant("type", [
  v.strictObject({
    type: v.literal(DESKTOP_MATTER_ACCESS[0]),
    matter: desktopMatterCandidateSchema,
  }),
  v.strictObject({
    type: v.literal(DESKTOP_MATTER_ACCESS[1]),
    id: desktopMatterIdSchema,
  }),
]);
export type DesktopMatterResolution = v.InferOutput<
  typeof desktopMatterResolutionSchema
>;
export const desktopMatterResolveResponseSchema = v.strictObject({
  matters: v.pipe(
    v.array(desktopMatterResolutionSchema),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
  ),
});

export const desktopTimeEntryBatchItemSchema = v.strictObject({
  matterId: v.pipe(v.string(), v.uuid()),
  dateWorked: apiDateSchema,
  timezoneId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  durationMinutes: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(1440),
  ),
  narrative: v.pipe(
    v.string(),
    v.maxLength(DESKTOP_TIME_ENTRY_NARRATIVE_MAX_LENGTH),
  ),
  billable: v.boolean(),
  /** What a guided stella AI draft classified the entry as; checked against
   * the matter's billing format when the entry is created. */
  classification: v.optional(desktopTimeEntryClassificationSchema),
});
export const desktopTimeEntryBatchSchema = v.strictObject({
  idempotencyKey: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  entries: v.pipe(
    v.array(desktopTimeEntryBatchItemSchema),
    v.minLength(1),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
  ),
});
export type DesktopTimeEntryBatch = v.InferOutput<
  typeof desktopTimeEntryBatchSchema
>;
const receiptIds = v.strictObject({
  id: v.pipe(v.string(), v.maxLength(200)),
  matterId: v.pipe(v.string(), v.maxLength(200)),
});
const receiptEntry = v.strictObject({
  ...receiptIds.entries,
  /** Undo is offered only for a receipt issued with server support. */
  undo: v.optional(v.picklist(["available", "removed"])),
  /** Original version for a conditional undo. Older receipts have none. */
  updatedAt: v.optional(v.pipe(apiDateTimeSchema, v.maxLength(24))),
});
const receiptEntries = <T extends typeof receiptEntry | typeof receiptIds>(
  entry: T,
) =>
  v.pipe(
    v.array(entry),
    v.minLength(1),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
  );
export const desktopTimeEntryBatchResponseSchema = v.strictObject({
  entries: receiptEntries(receiptEntry),
});
export type DesktopTimeEntryBatchResponse = v.InferOutput<
  typeof desktopTimeEntryBatchResponseSchema
>;

const removedBatch = v.strictObject({
  type: v.literal("removed"),
  remaining: v.pipe(
    v.array(
      v.strictObject({
        ...receiptEntry.entries,
        index: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(0),
          v.maxValue(DESKTOP_ACTIVITY_REVIEW_LIMIT - 1),
        ),
      }),
    ),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
  ),
  removedEntryIds: v.pipe(
    v.array(receiptIds.entries.id),
    v.minLength(1),
    v.maxLength(DESKTOP_ACTIVITY_REVIEW_LIMIT),
  ),
});
export const desktopTimeEntryBatchReplySchema = v.union([
  desktopTimeEntryBatchResponseSchema,
  removedBatch,
]);
export const desktopTimeEntryBatchUndoResponseSchema = v.strictObject({
  type: v.picklist(["removed", "already_removed"]),
});

export const desktopTimeEntryBatchStatusRequestSchema = v.strictObject({
  idempotencyKey: desktopTimeEntryBatchSchema.entries.idempotencyKey,
  entries: v.optional(desktopTimeEntryBatchSchema.entries.entries),
});
export const DESKTOP_TIME_ENTRY_BATCH_STATUSES = [
  "committed",
  "cancelled",
] as const;
export const desktopTimeEntryBatchStatusSchema = v.variant("type", [
  removedBatch,
  v.strictObject({
    type: v.literal(DESKTOP_TIME_ENTRY_BATCH_STATUSES[0]),
    entries: receiptEntries(receiptIds),
  }),
  v.strictObject({
    type: v.literal(DESKTOP_TIME_ENTRY_BATCH_STATUSES[0]),
    ...desktopTimeEntryBatchResponseSchema.entries,
    /** Only after comparing the original entries. A key alone cannot verify them. */
    verification: v.literal("entries_matched"),
  }),
  v.strictObject({
    type: v.literal(DESKTOP_TIME_ENTRY_BATCH_STATUSES[1]),
  }),
]);
export type DesktopTimeEntryBatchStatus = v.InferOutput<
  typeof desktopTimeEntryBatchStatusSchema
>;

/** Calendar events the Activity day review shows beside recorded time. */
export const DESKTOP_CALENDAR_EVENTS_LIMIT = 100;
export const DESKTOP_CALENDAR_TITLE_MAX_LENGTH = 256;

const isTimeZoneId = (zone: string) =>
  Result.isOk(
    Result.try(() =>
      Temporal.PlainDate.from("2000-01-01").toZonedDateTime({ timeZone: zone }),
    ),
  );

export const desktopCalendarEventsQuerySchema = v.strictObject({
  date: apiDateSchema,
  timeZone: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(64),
    v.check(isTimeZoneId, "Expected an IANA time zone"),
  ),
});

/** The member's own answer to an event; declined events are never sent. */
export const DESKTOP_CALENDAR_RESPONSES = [
  "organizer",
  "accepted",
  "tentative",
  "notAnswered",
] as const;
export type DesktopCalendarResponse =
  (typeof DESKTOP_CALENDAR_RESPONSES)[number];

const calendarTitleSchema = v.pipe(
  v.string(),
  v.maxLength(DESKTOP_CALENDAR_TITLE_MAX_LENGTH),
);
const calendarInstantSchema = v.pipe(
  v.string(),
  v.maxLength(64),
  v.isoTimestamp(),
  API_STORABLE_INSTANT_CHECK,
);

export const desktopCalendarEventSchema = v.variant("timing", [
  v.strictObject({
    timing: v.literal("timed"),
    title: calendarTitleSchema,
    start: calendarInstantSchema,
    end: calendarInstantSchema,
    response: v.picklist(DESKTOP_CALENDAR_RESPONSES),
  }),
  v.strictObject({
    timing: v.literal("allDay"),
    title: calendarTitleSchema,
    response: v.picklist(DESKTOP_CALENDAR_RESPONSES),
  }),
]);
export type DesktopCalendarEvent = v.InferOutput<
  typeof desktopCalendarEventSchema
>;

/**
 * One day of the member's own calendar, or why it cannot be read:
 * `turnedOff` when the deployment or the organization does not allow
 * calendar reads, `notConnected` when the member has no Microsoft 365
 * connection, `needsReconnect` when the connection lacks calendar access or
 * must be renewed.
 */
export const desktopCalendarEventsResponseSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("ready"),
    events: v.pipe(
      v.array(desktopCalendarEventSchema),
      v.maxLength(DESKTOP_CALENDAR_EVENTS_LIMIT),
    ),
    /** More events exist than the limit read. */
    truncated: v.boolean(),
  }),
  v.strictObject({ status: v.literal("turnedOff") }),
  v.strictObject({ status: v.literal("notConnected") }),
  v.strictObject({ status: v.literal("needsReconnect") }),
]);
export type DesktopCalendarEventsResponse = v.InferOutput<
  typeof desktopCalendarEventsResponseSchema
>;

/** The most of a member's own entries one work date returns; a day with
 * more is refused rather than read in part. */
export const DESKTOP_DAY_ENTRIES_LIMIT = 500;

export const desktopDayEntriesQuerySchema = v.strictObject({
  /** The member's local calendar date, as entries record `dateWorked`. */
  date: apiDateSchema,
});

/** How much of an entry's narrative the day's list shows, in characters. */
export const DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH = 280;

/** The start of a narrative, on one line, ending in an ellipsis where it was
 * cut; never half of a surrogate pair. */
export const dayEntryNarrativePreview = (narrative: string): string => {
  const line = narrative.replaceAll(/\s+/gu, " ").trim();
  const whole = truncateEntityName(
    line,
    DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH,
  );
  return whole.length === line.length
    ? whole
    : `${truncateEntityName(line, DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH - 1).trimEnd()}…`;
};

/**
 * The member's own client time entries on one work date, as the timesheet
 * holds them now: matter, the start of the narrative, worked and billed
 * minutes, nothing about when in the day. The desktop tells the entries it
 * created from those made elsewhere by the entry ids it keeps for the day,
 * and by `splitFrom`, the entry a split one replaced.
 */
export const desktopDayEntriesResponseSchema = v.strictObject({
  entries: v.pipe(
    v.array(
      v.strictObject({
        id: v.pipe(v.string(), v.maxLength(200)),
        matterId: v.pipe(v.string(), v.maxLength(200)),
        matterName: desktopMatterSchema.entries.name,
        /** Every matter has one. */
        matterReference: v.pipe(v.string(), v.maxLength(256)),
        narrative: v.pipe(
          v.string(),
          v.maxLength(DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH),
        ),
        durationMinutes: v.pipe(v.number(), v.integer(), v.minValue(0)),
        /** What the entry bills: none when it is not billable or carries no
         * charge. */
        billedMinutes: v.pipe(v.number(), v.integer(), v.minValue(0)),
        /** The entry this one was split from, the first one when a part
         * was split again; `null` for an entry never split. */
        splitFrom: v.nullable(v.pipe(v.string(), v.maxLength(200))),
      }),
    ),
    v.maxLength(DESKTOP_DAY_ENTRIES_LIMIT),
  ),
});
export type DesktopDayEntriesResponse = v.InferOutput<
  typeof desktopDayEntriesResponseSchema
>;
