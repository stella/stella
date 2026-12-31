import { panic } from "better-result";

import { isEligibleLegislationExpression } from "@stll/api-contract/legislation-expression";
import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { isLegislationWindowStatus } from "@stll/api-contract/legislation-status";
import {
  closingDayOf,
  lastCoveredDay,
  versionCoversDate,
} from "@stll/api-contract/statute-version";
import { maxOf, minOf } from "@stll/collections";
import { DAY_IN_MS } from "@stll/time";
import { diffWords } from "@stll/ui/review-word-diff";

import type { ProvisionVersion, StatuteTimelineHistory } from "./parse";

export const mergeHistory = (
  history: StatuteTimelineHistory,
  page: StatuteTimelineHistory,
) => {
  if (history.eli !== page.eli || history.anchor !== page.anchor) {
    return page;
  }
  const versions = new Map(
    history.items.map((item) => [item.documentId, item]),
  );
  for (const item of page.items) {
    versions.set(item.documentId, item);
  }
  return {
    eli: history.eli,
    anchor: history.anchor,
    items: [...versions.values()],
    nextCursor: page.nextCursor,
  };
};

/**
 * Both bounds of a version, with the publisher's stated limit where given. An
 * ended window closes on its last covered day, whatever its disposition;
 * `closingDayOf` says what an empty or reversed one shows.
 */
export const windowLabel = (
  version: ProvisionVersion,
  {
    date,
    t,
  }: {
    date: (value: string) => string;
    t: (
      key:
        | "timelineOpenStart"
        | "timelineOpenEnd"
        | "timelineEndNotStated"
        | "timelineForceUnknownFrom"
        | "timelineStatedUntil"
        | "timelineWordingStatedUntil",
      values?: { date?: string; from?: string },
    ) => string;
  },
): string => {
  const { versionValidFrom, windowEnd } = version;
  const from = versionValidFrom === null ? null : date(versionValidFrom);
  const start = from ?? t("timelineOpenStart");
  switch (windowEnd.type) {
    case "ended": {
      const end = closingDayOf({ ...version, on: windowEnd.on });
      return `${start} – ${end === null ? t("timelineEndNotStated") : date(end)}`;
    }
    case "stated-until": {
      const lastDay = lastCoveredDay({ versionValidFrom, on: windowEnd.on });
      if (lastDay === null) {
        return t("timelineForceUnknownFrom", { from: start });
      }
      const until = date(lastDay);
      return from === null
        ? t("timelineStatedUntil", { date: until })
        : t("timelineWordingStatedUntil", { from, date: until });
    }
    case "open":
      return `${start} – ${t("timelineOpenEnd")}`;
    case "not-stated":
      return `${start} – ${t("timelineEndNotStated")}`;
    default:
      return panic("Unknown window end", windowEnd satisfies never);
  }
};

/** Publisher statements stand even when the displayed UTC day falls in the window. */
export const isCurrentVersion = (version: ProvisionVersion, today: string) =>
  isLegislationWindowStatus(version.documentStatus) &&
  versionCoversDate(version, today) &&
  (version.windowEnd.type !== "stated-until" || today < version.windowEnd.on);

export const versionWording = (version: ProvisionVersion) => {
  switch (version.status) {
    case "found":
      return {
        type: "wording",
        text: version.text,
        truncated: version.truncated,
      } as const;
    case "text_withheld":
      return { type: "withheld", message: version.message } as const;
    case "unavailable":
      return { type: "unavailable", message: version.message } as const;
    default:
      return panic("Unknown provision status", version satisfies never);
  }
};

export const compareAdjacentVersions = (
  items: ProvisionVersion[],
  documentId: string,
) => {
  const index = items.findIndex((item) => item.documentId === documentId);
  if (index === -1) {
    return null;
  }
  const newer = items.at(index);
  const older = items.at(index + 1);
  if (newer?.status !== "found" || older?.status !== "found") {
    return null;
  }
  return {
    segments: diffWords(older.text, newer.text).map(({ type, token }) => ({
      type,
      text: token,
    })),
    truncated: newer.truncated || older.truncated,
  };
};

type DrawnEndOptions = { start: Date; edge: number; stub: number };

const drawnEnd = (
  end: LegislationWindowEnd,
  { start, edge, stub }: DrawnEndOptions,
): string | number => {
  switch (end.type) {
    case "ended":
      return end.on;
    case "stated-until":
      return new Date(end.on) > start ? end.on : start.getTime() + stub;
    case "open":
      return edge;
    case "not-stated":
      return start.getTime() + stub;
    default:
      return panic("Unknown window end", end satisfies never);
  }
};

/**
 * Where the chart draws a version. An open bound is clipped to the visible
 * domain; an end the source does not state, or a stated limit that leaves no
 * day, is a stub at the start, so the bar never spans days the version may not
 * have applied on.
 */
export const timelineWindows = (items: ProvisionVersion[], today: string) => {
  const bounds = items
    .flatMap(({ versionValidFrom, windowEnd }) =>
      "on" in windowEnd ? [versionValidFrom, windowEnd.on] : [versionValidFrom],
    )
    .filter((date) => date !== null)
    .map((date) => new Date(date).getTime());
  const now = new Date(today).getTime();
  const minimum = minOf([now, ...bounds]);
  const maximum = maxOf([now, ...bounds]);
  const padding = Math.max((maximum - minimum) * 0.05, DAY_IN_MS);
  return {
    domain: [new Date(minimum - padding), new Date(maximum + padding)] as const,
    rows: items.map((item) => {
      const start = new Date(item.versionValidFrom ?? minimum - padding);
      const end = item.windowEnd;
      return {
        id: item.documentId,
        current: isCurrentVersion(item, today),
        eligible: isEligibleLegislationExpression(item),
        start,
        end: new Date(
          drawnEnd(end, { start, edge: maximum + padding, stub: padding }),
        ),
        openStart: item.versionValidFrom === null,
        endType: end.type,
      };
    }),
  };
};
