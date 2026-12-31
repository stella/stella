import { panic } from "better-result";

import { TIME_ENTRY_BILLABLE_DEFAULT } from "@stll/api-contract/billing";
import type { DesktopTimeEntryMatterCandidate } from "@stll/api-contract/desktop-time-entries";
import { maxOf, minOf } from "@stll/collections";
import { Temporal } from "@stll/time";
import {
  DAY_CALENDAR_ONE_LINE_BLOCK_MIN_PX,
  DAY_CALENDAR_SLOT_HEIGHT_PX,
  getDayBounds,
  granularityMs,
} from "@stll/ui/day-calendar.logic";
import type {
  DayCalendarGranularity,
  DayCalendarRange,
} from "@stll/ui/day-calendar.logic";

import {
  apportionWhole,
  appTotals,
  MINUTE_MS,
  totalDurationMs,
} from "./activity-logic";
import type { AppTotal } from "./activity-logic";
import {
  appEvidence,
  cleanSharedContext,
  leadingMatter,
  matterShare,
  SUGGESTION_RUN_GAP_MS,
  withoutAppSuffix,
} from "./day-review-logic";
import type { DayReviewGroup, MatchedSegment } from "./day-review-logic";

/** Working hours the calendar always shows. */
const DEFAULT_HOURS = { endHour: 18, startHour: 8 } as const;

type CalendarHoursOptions = {
  date: string;
  instants: readonly number[];
  timeZone: string;
};

/** Whole wall-clock hours that cover the working day and every instant on
 * `date`; instants on other days stretch the view to that edge. */
export const calendarHours = ({
  date,
  instants,
  timeZone,
}: CalendarHoursOptions) => {
  const day = Temporal.PlainDate.from(date);
  let startHour: number = DEFAULT_HOURS.startHour;
  let endHour: number = DEFAULT_HOURS.endHour;
  for (const ms of instants) {
    const zoned =
      Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timeZone);
    startHour = Math.min(startHour, hourOnDay(zoned, day, "floor"));
    endHour = Math.max(endHour, hourOnDay(zoned, day, "ceil"));
  }
  return { endHour, startHour };
};

/** The hour row of a day's grid that holds `ms`. Rows follow one per elapsed
 * hour from the grid's first, so on a daylight-saving day a wall-clock hour
 * repeats or is missing and only the instant tells the rows apart. Before
 * the grid is its first row. */
export const hourRowAt = ({
  date,
  hours,
  ms,
  timeZone,
}: {
  date: string;
  hours: { endHour: number; startHour: number };
  ms: number;
  timeZone: string;
}) =>
  Math.max(
    0,
    Math.floor(
      (ms - getDayBounds({ date, ...hours, timeZone }).startMs) /
        (60 * MINUTE_MS),
    ),
  );

/** The wall-clock hour an instant falls in on `day`, rounded to a whole hour;
 * before the day is 0 and after it is 24. */
function hourOnDay(
  zoned: Temporal.ZonedDateTime,
  day: Temporal.PlainDate,
  rounding: "ceil" | "floor",
) {
  const order = Temporal.PlainDate.compare(zoned.toPlainDate(), day);
  if (order < 0) {
    return 0;
  }
  if (order > 0) {
    return 24;
  }
  const partial = zoned.minute > 0 || zoned.second > 0 || zoned.millisecond > 0;
  return rounding === "ceil" && partial ? zoned.hour + 1 : zoned.hour;
}

/** A segment drawn shorter than one line cannot hold its own label. */
export const shortSegmentThresholdMs = (granularity: DayCalendarGranularity) =>
  (granularityMs(granularity) * DAY_CALENDAR_ONE_LINE_BLOCK_MIN_PX) /
  DAY_CALENDAR_SLOT_HEIGHT_PX[granularity];

/** Pauses up to this long do not split one topic's block. */
export const TOPIC_BRIDGE_GAP_MS = 2 * MINUTE_MS;

/** The one topic of all time filed under matters the member can no longer
 * open: it never names them, nor tells them apart. */
export const UNAVAILABLE_MATTER_TOPIC = "matter-unavailable";

/**
 * One topic's stretch of the day in the Activity column: a matter's time, or,
 * where nothing matched a matter, one document or window's time. The apps it
 * moved through are its details, not blocks of their own.
 */
export type ActivityBlock = DayCalendarRange & {
  apps: AppTotal[];
  /** Where the block is drawn to: at least one label line tall, so a brief
   * block can still be read, hovered and clicked, and never past the next
   * block's start. */
  drawnEndMs: number;
  /** The recorded time the block states. A matter block states only its
   * matter's own time, as the matter's suggestion counts it, and lists the
   * stretches it took in as {@link joined}; any other block states all of
   * its recorded time. */
  durationMs: number;
  id: string;
  /** Stretches with no matter that a matter block took in because each was
   * too short for a block of its own; empty for any other block. */
  joined: MatchedSegment[];
  matter: DesktopTimeEntryMatterCandidate | null;
  /** Every recorded segment in the block, in time order. */
  sources: MatchedSegment[];
  /** The title the block's topic spent longest on; `null` when its topic
   * recorded none, or the block has no topic. The block is named by the same
   * topic that sets its colour, never by another stretch it took in. */
  title: string | null;
  /** The topic holding at least half the block's recorded time: its matter,
   * call, document or window title, or app. `null` when no topic does, as in
   * quick switching between unrelated windows. */
  topic: string | null;
  /** The one app the topic was held in, and whether all of it was a call
   * there; `null` when the topic spans apps or the block has none. */
  topicApp: ActivityTopicApp | null;
};

type ActivityTopicApp = {
  appIdentifier: string;
  appName: string;
  call: boolean;
};

type TopicDraft = DayCalendarRange & {
  /** Recorded time in the stretch, pauses left out. */
  durationMs: number;
  matter: DesktopTimeEntryMatterCandidate | null;
  /** In time order: stretches only ever join their neighbours in time order. */
  sources: MatchedSegment[];
  topic: string;
};

/** Appends a later stretch to an earlier one, in place and without a sort; the
 * earlier one keeps its topic. */
const appendDraft = (earlier: TopicDraft, later: TopicDraft) => {
  for (const source of later.sources) {
    earlier.sources.push(source);
  }
  earlier.endMs = Math.max(earlier.endMs, later.endMs);
  earlier.durationMs += later.durationMs;
};

/** A later stretch takes in the earlier, short one before it and keeps its own
 * topic. */
const prependDraft = (later: TopicDraft, earlier: TopicDraft) => {
  later.sources = [...earlier.sources, ...later.sources];
  later.startMs = Math.min(later.startMs, earlier.startMs);
  later.durationMs += earlier.durationMs;
};

/** Neighbouring drafts of one topic, a pause apart at most, as one. */
const joinSameTopic = (drafts: readonly TopicDraft[]): TopicDraft[] => {
  const joined: TopicDraft[] = [];
  for (const draft of drafts) {
    const last = joined.at(-1);
    if (
      last !== undefined &&
      last.topic === draft.topic &&
      draft.startMs - last.endMs <= TOPIC_BRIDGE_GAP_MS
    ) {
      appendDraft(last, draft);
      continue;
    }
    joined.push(draft);
  }
  return joined;
};

/** The topic a stretch spent longest on. */
const dominantTopic = (
  sources: readonly MatchedSegment[],
  topicOf: (segment: MatchedSegment) => string,
): string => {
  const totals = new Map<string, number>();
  for (const segment of sources) {
    const topic = topicOf(segment);
    totals.set(
      topic,
      (totals.get(topic) ?? 0) + segment.endMs - segment.startMs,
    );
  }
  let topic = "";
  let longestMs = Number.NEGATIVE_INFINITY;
  for (const [candidate, durationMs] of totals) {
    if (durationMs > longestMs) {
      topic = candidate;
      longestMs = durationMs;
    }
  }
  return topic;
};

/**
 * Which neighbour a stretch too short for a label joins: one a pause apart at
 * most, of its own topic first, then one with no matter, then the longer.
 */
const preferredNeighbour = (
  draft: TopicDraft,
  before: TopicDraft | undefined,
  after: TopicDraft | undefined,
): "before" | "after" | null => {
  const rank = (other: TopicDraft | undefined, gapMs: number) =>
    other === undefined || gapMs > TOPIC_BRIDGE_GAP_MS
      ? null
      : (other.topic === draft.topic ? 4 : 0) +
        (other.matter === null ? 2 : 0) +
        other.durationMs / Number.MAX_SAFE_INTEGER;
  const beforeRank = rank(before, draft.startMs - (before?.endMs ?? 0));
  const afterRank = rank(
    after,
    (after?.startMs ?? Number.POSITIVE_INFINITY) - draft.endMs,
  );
  if (beforeRank === null && afterRank === null) {
    return null;
  }
  if (afterRank === null) {
    return "before";
  }
  return beforeRank === null || afterRank > beforeRank ? "after" : "before";
};

/**
 * The Activity column, one block per topic: consecutive time on one matter is
 * one block whatever apps it moved through, and time no matter claimed groups
 * by the document or window title it was on. A stretch too short to hold a
 * label line joins its neighbour unless it is a matter's own time, and
 * brief stretches with no matter less than a label line apart are one, so
 * quick switching never draws slivers and a matter's time always shows. A
 * pause is
 * time with nothing recorded: one of up to {@link TOPIC_BRIDGE_GAP_MS} does
 * not split a block, so a matter's time around a quick look at another app is
 * one block as long as each pause on either side of that look is short. Every
 * segment lands in exactly one block.
 */
export const activityBlocks = (
  segments: readonly MatchedSegment[],
  granularity: DayCalendarGranularity,
): ActivityBlock[] => {
  const titleOf = segmentTitles(segments);
  const topicOf = (segment: MatchedSegment) => {
    if (segment.matter !== null) {
      return `matter:${segment.matter.id}`;
    }
    if (segment.recordedMatter === "unavailable") {
      return UNAVAILABLE_MATTER_TOPIC;
    }
    if (segment.call) {
      return segment.browserHost === null
        ? `call:${segment.appIdentifier}`
        : `call:${segment.appIdentifier}:${segment.appName}`;
    }
    const title = titleOf(segment);
    return title === null
      ? `app:${segment.appIdentifier}`
      : `title:${title.toLocaleLowerCase()}`;
  };
  const thresholdMs = shortSegmentThresholdMs(granularity);
  const isLoose = (draft: TopicDraft) =>
    draft.matter === null && draft.endMs - draft.startMs < thresholdMs;
  // A copy sorted in place: older WebViews lack `toSorted`.
  const drafts = joinSameTopic(
    [...segments]
      .sort(
        (left, right) =>
          left.startMs - right.startMs || left.endMs - right.endMs,
      )
      .map((segment) => ({
        durationMs: segment.endMs - segment.startMs,
        endMs: segment.endMs,
        matter: segment.matter,
        sources: [segment],
        startMs: segment.startMs,
        topic: topicOf(segment),
      })),
  );
  // Quick switching: stretches with no matter, each too short for a label and
  // less than a label line apart, are one stretch named by the topic it spent
  // longest on.
  const runs: { draft: TopicDraft; loose: boolean; merged: boolean }[] = [];
  for (const draft of drafts) {
    const last = runs.at(-1);
    const loose = isLoose(draft);
    if (
      loose &&
      last?.loose === true &&
      draft.startMs - last.draft.endMs <= thresholdMs
    ) {
      appendDraft(last.draft, draft);
      last.merged = true;
      continue;
    }
    runs.push({ draft, loose, merged: false });
  }
  for (const run of runs) {
    if (run.merged) {
      run.draft.topic = dominantTopic(run.draft.sources, topicOf);
    }
  }
  // A stretch still too short for a label joins a neighbour a pause apart at
  // most; one left alone is drawn a label line tall where there is room.
  const placed: TopicDraft[] = [];
  let carried: TopicDraft | null = null;
  for (const [index, run] of runs.entries()) {
    const { draft } = run;
    if (carried !== null) {
      prependDraft(draft, carried);
      carried = null;
    }
    if (!run.loose || !isLoose(draft)) {
      placed.push(draft);
      continue;
    }
    const before = placed.at(-1);
    const side = preferredNeighbour(draft, before, runs[index + 1]?.draft);
    switch (side) {
      case "before":
        if (before === undefined) {
          return panic("A short activity stretch has no earlier neighbour");
        }
        appendDraft(before, draft);
        break;
      case "after":
        carried = draft;
        break;
      case null:
        placed.push(draft);
        break;
      default:
        side satisfies never;
        return panic("Unhandled activity neighbour");
    }
  }
  const blocks = joinSameTopic(placed);
  return blocks.map((draft, index) => {
    const topic = majorityTopic(draft, topicOf);
    const topicSources =
      topic === null
        ? []
        : draft.sources.filter((segment) => topicOf(segment) === topic);
    const titleTotals = new Map<string, number>();
    for (const segment of topicSources) {
      const title = titleOf(segment);
      if (title !== null) {
        titleTotals.set(
          title,
          (titleTotals.get(title) ?? 0) + segment.endMs - segment.startMs,
        );
      }
    }
    let title: string | null = null;
    let longestMs = 0;
    for (const [candidate, durationMs] of titleTotals) {
      if (durationMs > longestMs) {
        title = candidate;
        longestMs = durationMs;
      }
    }
    const first = draft.sources.at(0);
    const nextStartMs = blocks[index + 1]?.startMs ?? Number.POSITIVE_INFINITY;
    const { matter } = draft;
    return {
      apps: appTotals(draft.sources),
      drawnEndMs: Math.min(
        Math.max(draft.endMs, draft.startMs + thresholdMs),
        Math.max(draft.endMs, nextStartMs),
      ),
      durationMs:
        matter === null
          ? totalDurationMs(draft.sources)
          : totalDurationMs(topicSources),
      endMs: draft.endMs,
      id:
        first === undefined
          ? draft.topic
          : `${draft.topic}:${String(first.startMs)}:${first.appIdentifier}`,
      joined:
        matter === null
          ? []
          : draft.sources.filter((segment) => segment.matter === null),
      matter,
      sources: draft.sources,
      startMs: draft.startMs,
      title,
      topic,
      topicApp: topicAppOf(topicSources),
    };
  });
};

/** The app a topic's segments were all in, if one. */
const topicAppOf = (
  topicSources: readonly MatchedSegment[],
): ActivityTopicApp | null => {
  const first = topicSources.at(0);
  if (
    first === undefined ||
    topicSources.some(
      ({ appIdentifier }) => appIdentifier !== first.appIdentifier,
    )
  ) {
    return null;
  }
  return {
    appIdentifier: first.appIdentifier,
    appName: first.appName,
    call: topicSources.every(({ call }) => call),
  };
};

/** Whether a part holds at least half of some recorded time: the one rule
 * that names an Activity block's topic and presets a selected range's
 * matter. */
const holdsMajority = (partMs: number, recordedMs: number) =>
  partMs * 2 >= recordedMs;

/** The topic holding at least half a stretch's recorded time, if any. */
const majorityTopic = (
  draft: TopicDraft,
  topicOf: (segment: MatchedSegment) => string,
): string | null => {
  if (draft.matter !== null) {
    return `matter:${draft.matter.id}`;
  }
  const topic = dominantTopic(draft.sources, topicOf);
  let topicMs = 0;
  for (const segment of draft.sources) {
    if (topicOf(segment) === topic) {
      topicMs += segment.endMs - segment.startMs;
    }
  }
  return holdsMajority(topicMs, draft.durationMs) ? topic : null;
};

const rawSegmentTitle = (segment: MatchedSegment) => {
  // Evidence lists the document name before the window title.
  const detail = segment.evidence.at(0);
  return detail === undefined
    ? null
    : withoutAppSuffix(detail, segment.appName).trim();
};

/** What each segment block names, keyed by segment start: its document or
 * window title without the app's suffix or the context its app's titles
 * share; `null` when nothing beyond the app name was recorded. */
export const segmentTitles = (segments: readonly MatchedSegment[]) => {
  const byApp = new Map<string, Set<string>>();
  for (const segment of segments) {
    const title = rawSegmentTitle(segment);
    if (title) {
      const titles = byApp.get(segment.appIdentifier) ?? new Set();
      titles.add(title);
      byApp.set(segment.appIdentifier, titles);
    }
  }
  const cleaned = new Map(
    [...byApp].map(([app, titles]) => [app, cleanSharedContext([...titles])]),
  );
  return (segment: MatchedSegment) => {
    const raw = rawSegmentTitle(segment);
    if (!raw) {
      return null;
    }
    const title = cleaned.get(segment.appIdentifier)?.get(raw) ?? raw;
    return title.toLowerCase() === segment.appName.toLowerCase() ? null : title;
  };
};

/** Apps a block's hover lists before it only counts the rest. */
export const BLOCK_DETAIL_APP_LIMIT = 5;

export type BlockDetailRow = AppTotal & { title: string | null };

/** What an Activity block's hover lists: its apps, longest first, each with
 * the title it spent longest on, and how many apps past the limit it leaves
 * out. */
export const blockDetails = (
  sources: readonly MatchedSegment[],
  titleOf: (segment: MatchedSegment) => string | null,
): { hiddenCount: number; rows: BlockDetailRow[] } => {
  const rows = appTotals(sources).map((app) => {
    const titleTotals = new Map<string, number>();
    for (const segment of sources) {
      const title =
        segment.appIdentifier === app.identifier ? titleOf(segment) : null;
      if (title !== null) {
        titleTotals.set(
          title,
          (titleTotals.get(title) ?? 0) + segment.endMs - segment.startMs,
        );
      }
    }
    let title: string | null = null;
    let longestMs = 0;
    for (const [candidate, durationMs] of titleTotals) {
      if (durationMs > longestMs) {
        title = candidate;
        longestMs = durationMs;
      }
    }
    return { ...app, title };
  });
  return {
    hiddenCount: Math.max(0, rows.length - BLOCK_DETAIL_APP_LIMIT),
    rows: rows.slice(0, BLOCK_DETAIL_APP_LIMIT),
  };
};

/** Contiguous stretches of a suggestion's time; short idle gaps do not split
 * a stretch. */
export const contiguousRuns = (
  segments: readonly DayCalendarRange[],
): DayCalendarRange[] => {
  const runs: DayCalendarRange[] = [];
  for (const segment of [...segments].sort(
    (left, right) => left.startMs - right.startMs,
  )) {
    const last = runs.at(-1);
    if (last && segment.startMs - last.endMs <= SUGGESTION_RUN_GAP_MS) {
      last.endMs = Math.max(last.endMs, segment.endMs);
      continue;
    }
    runs.push({ endMs: segment.endMs, startMs: segment.startMs });
  }
  return runs;
};

/**
 * Why a selected range starts on the matter it does: one matter holds at
 * least half its recorded time; or none does, because most of that time
 * belongs to no matter or because it is split between matters; or nothing
 * was recorded in it.
 */
export type RangeMatterBasis =
  "majority" | "mostlyUnmatched" | "splitBetweenMatters" | "nothingRecorded";

export type ActivitySuggestion = Omit<DayReviewGroup, "segmentMinutes"> & {
  endMs: number;
  runs: DayCalendarRange[];
  startMs: number;
} & (
    | { segmentMinutes: DayReviewGroup["segmentMinutes"]; type: "matched" }
    /** Claims the selected range, not what was recorded in it. */
    | { matterBasis: RangeMatterBasis; type: "manual" }
  );

type MatchedSuggestion = Extract<ActivitySuggestion, { type: "matched" }>;

export const toSuggestion = (group: DayReviewGroup): MatchedSuggestion => {
  const runs = contiguousRuns(group.segments);
  return {
    ...group,
    endMs: runs.at(-1)?.endMs ?? 0,
    runs,
    startMs: runs.at(0)?.startMs ?? 0,
    type: "matched",
  };
};

const segmentClaim = (
  { segmentMinutes }: Pick<MatchedSuggestion, "segmentMinutes">,
  index: number,
) =>
  segmentMinutes[index] ??
  panic("Each segment of a suggestion has its minutes");

/** The id of the one entry several rows combine into: the same rows, in
 * any order, are the same entry. */
export const combinedSuggestionId = (ids: readonly string[]) =>
  // A copy sorted in place: older WebViews lack `toSorted`.
  `combined:${[...ids].sort().join("+")}`;

/**
 * Several rows as the one entry they combine into: all their recorded time
 * and its evidence, and the minutes each row claims, added up. It starts on
 * a matter only when every row is on that matter; otherwise the member
 * chooses one for all of them.
 */
export const combinedSuggestion = (
  parts: readonly MatchedSuggestion[],
): MatchedSuggestion => {
  // `flatMap` gives a fresh array to sort in place: older WebViews lack
  // `toSorted`.
  const claims = parts
    .flatMap((part) =>
      part.segments.map((segment, index) => ({
        minutes: segmentClaim(part, index),
        segment,
      })),
    )
    .sort((left, right) => left.segment.startMs - right.segment.startMs);
  const segments = claims.map(({ segment }) => segment);
  const runs = contiguousRuns(segments);
  const matter = parts.at(0)?.matter ?? null;
  const shared =
    matter !== null && parts.every((part) => part.matter?.id === matter.id);
  return {
    apps: appTotals(segments),
    confidence: "manual",
    durationMs: parts.reduce((sum, part) => sum + part.durationMs, 0),
    endMs: maxOf(parts.map((part) => part.endMs)),
    evidence: appEvidence(segments),
    id: combinedSuggestionId(parts.map((part) => part.id)),
    matter: shared ? matter : null,
    ranges: parts
      .flatMap((part) => part.ranges)
      .sort(
        (left, right) =>
          Temporal.Instant.from(left.start).epochMilliseconds -
          Temporal.Instant.from(right.start).epochMilliseconds,
      ),
    reason: { type: "none" },
    runs,
    segmentMinutes: claims.map(({ minutes }) => minutes),
    segments,
    session: null,
    slivers: [],
    startMs: minOf(parts.map((part) => part.startMs)),
    type: "matched",
    workedMinutes: parts.reduce((sum, part) => sum + part.workedMinutes, 0),
  };
};

/** One dashed piece of a suggestion in the Time entries column. */
export type SuggestionPiece = DayCalendarRange & {
  /** The whole minutes the piece claims; the pieces' add up to the
   * suggestion's. */
  minutes: number;
};

/**
 * A suggestion's pieces, each with its own time: what the segments recorded
 * in it claim for a matched suggestion, so pauses inside a piece never count,
 * and the whole claim for a selected range, which is one piece.
 */
export const suggestionPieces = (
  suggestion: ActivitySuggestion,
): SuggestionPiece[] => {
  if (suggestion.type === "manual") {
    const { runs, workedMinutes } = suggestion;
    return runs.map((run) => ({ ...run, minutes: workedMinutes }));
  }
  const { runs, segments } = suggestion;
  const pieces = runs.map((run) => ({ ...run, minutes: 0 }));
  for (const [index, segment] of segments.entries()) {
    const piece =
      pieces.find(
        ({ endMs, startMs }) =>
          segment.startMs >= startMs && segment.endMs <= endMs,
      ) ?? panic("Each segment of a suggestion is in one of its runs");
    piece.minutes += segmentClaim(suggestion, index);
  }
  return pieces;
};

/** What a suggestion card's header says about its time: the range for a
 * suggestion in one piece, else how many pieces; with the minutes the entry
 * claims and whether they were recorded, selected or set by the member. */
export type SuggestionSummary = {
  source: ActivitySuggestion["type"] | "set";
  workedMinutes: number;
} & (
  | { endMs: number; startMs: number; type: "range" }
  | { count: number; type: "pieces" }
);

export const suggestionSummary = (
  suggestion: ActivitySuggestion,
  /** The minutes the member set for the entry, `null` for none. */
  setMinutes: number | null = null,
): SuggestionSummary => {
  const workedMinutes = setMinutes ?? suggestion.workedMinutes;
  const source = setMinutes === null ? suggestion.type : "set";
  if (suggestion.runs.length > 1) {
    return {
      count: suggestion.runs.length,
      source,
      type: "pieces",
      workedMinutes,
    };
  }
  return {
    endMs: suggestion.endMs,
    source,
    startMs: suggestion.startMs,
    type: "range",
    workedMinutes,
  };
};

/** Earliest start first; of two starting together, the one ending first. */
const inDayOrder = (
  left: Pick<ActivitySuggestion, "endMs" | "id" | "startMs">,
  right: Pick<ActivitySuggestion, "endMs" | "id" | "startMs">,
) =>
  left.startMs - right.startMs ||
  left.endMs - right.endMs ||
  left.id.localeCompare(right.id);

/** Every matched group not yet drafted and not left out, in day order. */
export const matchedSuggestions = (
  groups: readonly DayReviewGroup[],
  leftOut: ReadonlySet<string>,
): MatchedSuggestion[] =>
  groups
    .filter((group) => group.matter !== null && !leftOut.has(group.id))
    .map(toSuggestion)
    .sort(inDayOrder);

/**
 * The day's work to review: every group not drafted and not skipped, a
 * matter's time and each piece of work no matter claimed, each with exactly
 * the ranges it recorded. In day order, earliest start first, as the
 * calendar reads.
 */
export const reviewSuggestions = (
  groups: readonly DayReviewGroup[],
  skipped: ReadonlySet<string>,
): MatchedSuggestion[] =>
  groups
    .filter((group) => !skipped.has(group.id))
    .map(toSuggestion)
    .sort(inDayOrder);

type ManualSuggestionOptions = {
  /** Stays the same while the user moves the range, so the card keeps what
   * was typed into it. */
  id: string;
  range: DayCalendarRange;
  segments: readonly MatchedSegment[];
};

/**
 * The selection determines the entry, even where another entry already
 * exists. Only the recorded time inside it is evidence. A matter is
 * the starting choice only when it holds at least half that time, the rule
 * that names Activity blocks; a minority matter never claims the range.
 */
export const manualSuggestion = ({
  id,
  range,
  segments,
}: ManualSuggestionOptions): Extract<
  ActivitySuggestion,
  { type: "manual" }
> => {
  const durationMs = Math.max(0, range.endMs - range.startMs);
  const parts = durationMs > 0 ? [range] : [];
  const clipped = segments.flatMap((segment) => {
    const startMs = Math.max(segment.startMs, range.startMs);
    const endMs = Math.min(segment.endMs, range.endMs);
    return endMs > startMs ? [{ ...segment, endMs, startMs }] : [];
  });
  const { basis, matter } = rangeMatter(clipped);
  return {
    apps: appTotals(clipped),
    confidence: "manual",
    reason: { type: "none" },
    durationMs,
    // The card and the selection show the range as the user set it.
    endMs: Math.max(range.startMs, range.endMs),
    evidence: appEvidence(clipped),
    id,
    matter,
    session: null,
    matterBasis: basis,
    ranges: parts.map(({ startMs, endMs }) => ({
      start: Temporal.Instant.fromEpochMilliseconds(startMs).toString(),
      end: Temporal.Instant.fromEpochMilliseconds(endMs).toString(),
    })),
    runs: parts,
    segments: clipped,
    slivers: [],
    startMs: range.startMs,
    type: "manual",
    workedMinutes: Math.floor(durationMs / MINUTE_MS),
  };
};

/** Where a selected range's time was recorded: each kind's exact time,
 * which decides whether it is shown, and its whole minutes, which add up to
 * the minutes the entry claims. With no matter chosen, every matter's time
 * is another matter's. */
export type RangeBreakdown = Record<
  "onMatter" | "onOtherMatters" | "noMatter" | "notRecorded",
  { durationMs: number; minutes: number }
>;

export const rangeBreakdown = (
  suggestion: Extract<ActivitySuggestion, { type: "manual" }>,
  matterId: string | null,
): RangeBreakdown => {
  let onMatterMs = 0;
  let onOtherMattersMs = 0;
  let noMatterMs = 0;
  for (const segment of suggestion.segments) {
    const durationMs = segment.endMs - segment.startMs;
    // Time recorded with a matter the review did not offer is still that
    // matter's.
    const recordedMatterId = segment.matter?.id ?? segment.matterId;
    if (recordedMatterId === null) {
      noMatterMs += durationMs;
    } else if (recordedMatterId === matterId) {
      onMatterMs += durationMs;
    } else {
      onOtherMattersMs += durationMs;
    }
  }
  const notRecordedMs = Math.max(
    0,
    suggestion.durationMs - onMatterMs - onOtherMattersMs - noMatterMs,
  );
  const exact = [onMatterMs, onOtherMattersMs, noMatterMs, notRecordedMs];
  const [onMatter = 0, onOtherMatters = 0, noMatter = 0, notRecorded = 0] =
    apportionWhole(
      exact.map((durationMs) => durationMs / MINUTE_MS),
      suggestion.workedMinutes,
    );
  return {
    onMatter: { durationMs: onMatterMs, minutes: onMatter },
    onOtherMatters: { durationMs: onOtherMattersMs, minutes: onOtherMatters },
    noMatter: { durationMs: noMatterMs, minutes: noMatter },
    notRecorded: { durationMs: notRecordedMs, minutes: notRecorded },
  };
};

/** The matter a selected range starts on, and why. */
const rangeMatter = (
  segments: readonly MatchedSegment[],
): {
  basis: RangeMatterBasis;
  matter: DesktopTimeEntryMatterCandidate | null;
} => {
  const recordedMs = totalDurationMs(segments);
  if (recordedMs === 0) {
    return { basis: "nothingRecorded", matter: null };
  }
  const { leading, unmatchedMs } = matterShare(segments);
  if (leading !== null && holdsMajority(leading.durationMs, recordedMs)) {
    return { basis: "majority", matter: leading.matter };
  }
  return {
    basis:
      unmatchedMs * 2 > recordedMs ? "mostlyUnmatched" : "splitBetweenMatters",
    matter: null,
  };
};

export type RangeEdge = "end" | "start";

/** A wall-clock time to the minute. */
type WallClock = { hour: number; minute: number };

/** The `HH:mm` wall-clock time an instant shows in `timeZone`. */
export const wallClockTime = (ms: number, timeZone: string): string =>
  Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(timeZone)
    .toPlainTime()
    .toString({ smallestUnit: "minute" });

type MovedEdgeOptions = {
  /** The calendar day, `YYYY-MM-DD`, both edges stay on. */
  date: string;
  edge: RangeEdge;
  range: DayCalendarRange;
  time: WallClock;
  timeZone: string;
};

/**
 * Where a range added by hand starts: on the reviewed day, the half hour
 * that ends at the current minute; on a past day, 09:30 to 10:00. It stays
 * within the day, and on the day itself never ends after now, so shortly
 * after midnight it is shorter than half an hour, and a window left open
 * past midnight ends it at the day's end.
 */
export const manualDefaultRange = ({
  date,
  nowMs,
  timeZone,
  today,
}: {
  date: string;
  nowMs: number;
  timeZone: string;
  today: string;
}): { endMs: number; startMs: number } => {
  const day = Temporal.PlainDate.from(date);
  const dayStartMs = day.toZonedDateTime({ timeZone }).epochMilliseconds;
  const dayEndMs = day
    .add({ days: 1 })
    .toZonedDateTime({ timeZone }).epochMilliseconds;
  const endMs =
    date === today
      ? Math.min(dayEndMs, Math.max(dayStartMs, nowMs - (nowMs % MINUTE_MS)))
      : day.toZonedDateTime({
          plainTime: Temporal.PlainTime.from("10:00"),
          timeZone,
        }).epochMilliseconds;
  return { endMs, startMs: Math.max(dayStartMs, endMs - 30 * MINUTE_MS) };
};

/**
 * The range with one edge set to a wall-clock time on `date`. A new start
 * moves the range and keeps its length, as far as the day allows; a new end
 * resizes it and may land at or before the start, which the card reports
 * rather than corrects. An end at midnight is the day's end, the only
 * midnight after a start on the same day. A time a daylight-saving change
 * skips resolves forward, as clocks read once it has passed.
 */
export const withMovedEdge = ({
  date,
  edge,
  range,
  time,
  timeZone,
}: MovedEdgeOptions): DayCalendarRange => {
  const day = Temporal.PlainDate.from(date);
  const dayEndMs = day
    .add({ days: 1 })
    .toZonedDateTime({ timeZone }).epochMilliseconds;
  const atMs = day.toZonedDateTime({
    plainTime: Temporal.PlainTime.from(time),
    timeZone,
  }).epochMilliseconds;
  switch (edge) {
    case "start": {
      const lengthMs = Math.max(0, range.endMs - range.startMs);
      return { endMs: Math.min(atMs + lengthMs, dayEndMs), startMs: atMs };
    }
    case "end":
      return {
        endMs: time.hour === 0 && time.minute === 0 ? dayEndMs : atMs,
        startMs: range.startMs,
      };
    default:
      edge satisfies never;
      return panic("Unhandled range edge");
  }
};

/** The suggestion to triage next: the first one after `afterMs`, else the
 * day's first. */
export const nextSuggestion = (
  suggestions: readonly ActivitySuggestion[],
  { afterMs, excludeId }: { afterMs: number; excludeId: string },
) => {
  const remaining = suggestions.filter(({ id }) => id !== excludeId);
  return (
    remaining.find(({ startMs }) => startMs >= afterMs) ??
    remaining.at(0) ??
    null
  );
};

export type EvidenceRow = {
  /** The app the row's time was recorded in; it picks the row's icon. */
  appIdentifier: string;
  durationMs: number;
  id: string;
  /** A title or app name as recorded; for `untitled`, the app's name. */
  label: string;
  /** The matter holding most of the row's time, if any. */
  matter: DesktopTimeEntryMatterCandidate | null;
  /** Share of the suggestion's time, 0 to 1. */
  share: number;
  /** `untitled` is an app's time with no title beyond the app's name. */
  type: "named" | "untitled";
};

/** Whether a segment recorded a title beyond its app's name, read as the
 * Titles tab reads it. */
const hasOwnTitle = (segment: MatchedSegment) =>
  segment.evidence.some((detail) => {
    const title = withoutAppSuffix(detail, segment.appName).trim();
    return (
      title.length > 0 && title.toLowerCase() !== segment.appName.toLowerCase()
    );
  });

/** The Titles tab: every title across the suggestion's apps, and each app's
 * time without one, so the tab accounts for all of the suggestion's time. */
/** Whether any of a suggestion's time recorded a window title of its own;
 * untitled time alone is not a title. */
export const hasWindowTitles = (suggestion: ActivitySuggestion) =>
  titleRows(suggestion).some(({ type }) => type === "named");

export const titleRows = (suggestion: ActivitySuggestion): EvidenceRow[] => {
  const named = suggestion.evidence.flatMap(({ identifier, details }) =>
    details.map(({ title, durationMs, matter }): EvidenceRow => ({
      appIdentifier: identifier,
      durationMs,
      id: `${identifier}:${title}`,
      label: title,
      matter,
      share: shareOf(durationMs, suggestion.durationMs),
      type: "named",
    })),
  );
  const untitled = suggestion.apps.flatMap(
    ({ identifier, name }): EvidenceRow[] => {
      const segments = suggestion.segments.filter(
        (segment) =>
          segment.appIdentifier === identifier && !hasOwnTitle(segment),
      );
      let durationMs = 0;
      for (const segment of segments) {
        durationMs += segment.endMs - segment.startMs;
      }
      return durationMs > 0
        ? [
            {
              appIdentifier: identifier,
              durationMs,
              id: `untitled:${identifier}`,
              label: name,
              matter: leadingMatter(segments),
              share: shareOf(durationMs, suggestion.durationMs),
              type: "untitled",
            },
          ]
        : [];
    },
  );
  return [...named, ...untitled].sort(
    (left, right) =>
      right.durationMs - left.durationMs ||
      left.label.localeCompare(right.label),
  );
};

/** The Apps tab: each app's time in the suggestion. */
export const appRows = (suggestion: ActivitySuggestion): EvidenceRow[] =>
  suggestion.apps.map(({ identifier, name, durationMs }) => ({
    appIdentifier: identifier,
    durationMs,
    id: identifier,
    label: name,
    matter: leadingMatter(
      suggestion.segments.filter(
        ({ appIdentifier }) => appIdentifier === identifier,
      ),
    ),
    share: shareOf(durationMs, suggestion.durationMs),
    type: "named",
  }));

function shareOf(durationMs: number, totalMs: number) {
  return totalMs > 0 ? Math.min(1, durationMs / totalMs) : 0;
}

type SavedTime = { matterId: string; durationMinutes: number };
export type DraftedRange = {
  start: string;
  end: string;
  entryId: string;
  saved?: SavedTime;
};

type DraftedBlock = DayCalendarRange & {
  entryId: string;
  matter: { id: string; name: string; color: string | null } | null;
  durationMinutes: number | null;
};

type RecordedEntry = SavedTime & {
  id: string;
  matterName: string;
  splitFrom: string | null;
};

/** What the day's read holds of an entry: its own record or, once it was split
 * elsewhere, its parts' minutes and the matter they share. */
const recordedTime = (entryId: string, entries: readonly RecordedEntry[]) => {
  const own = entries.find(({ id }) => id === entryId);
  const records =
    own === undefined
      ? entries.filter(({ splitFrom }) => splitFrom === entryId)
      : [own];
  const first = records.at(0);
  if (first === undefined) {
    return undefined;
  }
  let durationMinutes = 0;
  for (const record of records) {
    durationMinutes += record.durationMinutes;
  }
  return {
    durationMinutes,
    matter: records.every(({ matterId }) => matterId === first.matterId)
      ? { id: first.matterId, name: first.matterName }
      : null,
  };
};

/** The range locates a block. Only the saved entry knows its matter and
 * worked minutes, both of which can change independently of the range. */
export const draftedBlocks = (
  draftedEntries: readonly DraftedRange[],
  entries: readonly RecordedEntry[],
  matters: ReadonlyMap<string, DesktopTimeEntryMatterCandidate>,
): DraftedBlock[] => {
  const byEntry = new Map<string, DayCalendarRange[]>();
  const receipts = new Map<string, SavedTime>();
  for (const { start, end, entryId, saved } of draftedEntries) {
    const ranges = byEntry.get(entryId) ?? [];
    ranges.push({
      endMs: Temporal.Instant.from(end).epochMilliseconds,
      startMs: Temporal.Instant.from(start).epochMilliseconds,
    });
    byEntry.set(entryId, ranges);
    if (saved) {
      receipts.set(entryId, saved);
    }
  }
  return [...byEntry].flatMap(([entryId, ranges]) => {
    const recorded = recordedTime(entryId, entries);
    const receipt = receipts.get(entryId);
    const saved = recorded ?? receipt;
    const matter = (() => {
      if (recorded !== undefined) {
        return recorded.matter === null
          ? null
          : {
              ...recorded.matter,
              color: matters.get(recorded.matter.id)?.color ?? null,
            };
      }
      return receipt === undefined
        ? null
        : (matters.get(receipt.matterId) ?? null);
    })();
    const runs = contiguousRuns(ranges);
    // The minutes are the whole entry's, so no one piece of several shows them.
    const durationMinutes =
      runs.length === 1 ? (saved?.durationMinutes ?? null) : null;
    return runs.map((run) => ({ ...run, entryId, matter, durationMinutes }));
  });
};

/**
 * Who set an entry's billable flag. The matter's default stands until the
 * member sets the flag; a stella AI draft's choice holds only for the matter
 * it was drafted for, and never over the member's own.
 */
export type BillableChoice =
  | { by: "matter" }
  | { billable: boolean; by: "member" }
  | { billable: boolean; by: "draft"; matterId: string };

/**
 * Whether an entry bills: `true` or `false` once known; `reading` while its
 * matter's default is still being read for the day; `unavailable` when the
 * member cannot record time on the matter; `failed` when the read failed.
 */
export type BillableState = boolean | "reading" | "unavailable" | "failed";

/**
 * Whether the entry bills on `matterId`: the member's choice, a draft's for
 * that matter, else the matter's default on the reviewed day, as the firm's
 * rule gives it. With no matter yet, the entry shows as billable; it cannot
 * be created before one is chosen.
 */
export const entryBillable = (
  choice: BillableChoice,
  matterId: string | null,
  defaultOf: (matterId: string) => BillableState,
): BillableState => {
  switch (choice.by) {
    case "member":
      return choice.billable;
    case "draft":
      if (choice.matterId === matterId) {
        return choice.billable;
      }
      break;
    case "matter":
      break;
    default:
      choice satisfies never;
      return panic("Unknown billable choice");
  }
  return matterId === null ? TIME_ENTRY_BILLABLE_DEFAULT : defaultOf(matterId);
};

/** A draft's billable proposal for `matterId` over `choice`: a member's own
 * choice stands, and a draft proposing nothing keeps the choice. */
export const draftedBillable = (
  choice: BillableChoice,
  proposed: boolean | null,
  matterId: string,
): BillableChoice =>
  choice.by === "member" || proposed === null
    ? choice
    : { billable: proposed, by: "draft", matterId };

/** The billing Undo leaves when it takes back a draft: the member's own
 * choice, made after the draft, stays; otherwise the choice before it. */
export const undoneBillable = (
  current: BillableChoice,
  before: BillableChoice,
): BillableChoice => (current.by === "member" ? current : before);
