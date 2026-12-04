// parser-output-unchanged: [cz-us] Range keys bound listing requests and track coverage without changing parsed decisions.
import { panic } from "better-result";

import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { SourceSliceWalk } from "@stll/case-law-ingestion-core/ingestion-types";
import { Temporal } from "@stll/time";

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/u;
// Below every legacy decision-year floor, including on an older writer.
export const PUBLICATION_RANGE_PREFIX = "0000pub:";
export const publicationRangeLabel = (slice: string): string =>
  slice.startsWith(PUBLICATION_RANGE_PREFIX)
    ? slice.slice(PUBLICATION_RANGE_PREFIX.length)
    : slice;
const RANGE =
  /^0000pub:(\d{4}-(?:0[1-9]|1[0-2]))(?:-(0[1-9]|[12][0-9]|3[01]|first|last))?$/u;

export const isPublicationMonth = (month: string): boolean => MONTH.test(month);

export const publicationMonthKey = (month: string): string =>
  `${PUBLICATION_RANGE_PREFIX}${month}`;

export const CZ_US_FIRST_PUBLICATION_SLICE = publicationMonthKey(
  ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_US].dateRange.fromInclusive.slice(0, 7),
);

export const latestClosedPublicationMonth = (now: Date): string =>
  Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO("UTC")
    .toPlainDate()
    .toPlainYearMonth()
    .subtract({ months: 1 })
    .toString();

export const movePublicationMonth = (key: string, months: number): string =>
  publicationMonthKey(
    Temporal.PlainYearMonth.from(key.slice(PUBLICATION_RANGE_PREFIX.length))
      .add({ months })
      .toString(),
  );

const latestPublicationSlice = (now: Date): string =>
  publicationMonthKey(latestClosedPublicationMonth(now));

export const publicationMonthWalk = (now: Date): SourceSliceWalk => ({
  firstSlice: CZ_US_FIRST_PUBLICATION_SLICE,
  sliceOf: latestPublicationSlice,
  nextSlice: (slice) => {
    const next = movePublicationMonth(slice, 1);
    return next > latestPublicationSlice(now) ? null : next;
  },
  previousSlice: (slice) => {
    const previous = movePublicationMonth(slice, -1);
    return previous < CZ_US_FIRST_PUBLICATION_SLICE ? null : previous;
  },
  tipWindowDays: 1,
});

export const publicationRange = (key: string) => {
  const parsed = RANGE.exec(key);
  const month = parsed?.[1];
  if (month === undefined) {
    return panic(`Invalid publication range ${key}`);
  }
  const part = parsed?.[2];
  const calendar = Temporal.PlainYearMonth.from(month);
  const last = calendar.daysInMonth;
  let start = 1;
  let end = last;
  let children = [`${key}-first`, `${key}-last`];
  if (part === "first" || part === "last") {
    start = part === "first" ? 1 : 16;
    end = part === "first" ? 15 : last;
    children = Array.from({ length: end - start + 1 }, (_, index) => {
      const day = String(start + index).padStart(2, "0");
      return `${publicationMonthKey(month)}-${day}`;
    });
  } else if (part !== undefined) {
    start = Temporal.PlainDate.from(`${month}-${part}`).day;
    end = start;
    children = [];
  }
  return {
    month,
    root: part === undefined,
    from: calendar.toPlainDate({ day: start }).toString(),
    to: calendar.toPlainDate({ day: end }).toString(),
    children,
  };
};

export const PUBLICATION_RANGE_FAILURE = {
  split: "split",
  cannotFit: "cannot-fit",
} as const;

/** A newer proof supersedes these markers. Splits instead replace the parent. */
export const PUBLICATION_OPEN_MARKERS = {
  cannotFit: {
    suffix: PUBLICATION_RANGE_FAILURE.cannotFit,
    yearField: "cannotFitSlices",
  },
  refused: { suffix: "refused", yearField: "cannotFitSlices" },
  recheck: { suffix: "recheck", yearField: "incompleteRechecks" },
} as const;

export type PublicationRangeFailure =
  (typeof PUBLICATION_RANGE_FAILURE)[keyof typeof PUBLICATION_RANGE_FAILURE];

export const publicationFailureKey = (
  slice: string,
  failure: PublicationRangeFailure,
): string => `${slice}:${failure}`;

export const publicationRecheckKey = (slice: string): string =>
  `${slice}:${PUBLICATION_OPEN_MARKERS.recheck.suffix}`;

export const PUBLICATION_LISTING_TIMEOUT_LIMIT = 2;
export const PUBLICATION_WIDE_LISTING_FAILED = "wide-listing-failed";

export type PublicationCoverageRow = {
  slice: string;
  reported: number | null;
  collected: number | null;
  checkedAt: Date;
  walkError?: string | null | undefined;
  proofObservedAt?: Date | null | undefined;
};

/** A split replaces the parent proof. Only unsplit ranges can answer for dates. */
export const publicationCoverageLeaves = <Row extends PublicationCoverageRow>(
  roots: readonly string[],
  rows: ReadonlyMap<string, Row>,
): {
  slice: string;
  row: Row | undefined;
  cannotFit: boolean;
  wideDay: boolean;
  recheck: Row | undefined;
  needsWiderBudget: boolean;
}[] =>
  roots.flatMap((slice) => {
    if (
      rows.has(publicationFailureKey(slice, PUBLICATION_RANGE_FAILURE.split))
    ) {
      return publicationCoverageLeaves(publicationRange(slice).children, rows);
    }
    const observed = rows.get(slice);
    const proofAt =
      observed?.reported === null ? undefined : observed?.checkedAt;
    const refused = [
      PUBLICATION_OPEN_MARKERS.cannotFit,
      PUBLICATION_OPEN_MARKERS.refused,
    ]
      .flatMap(({ suffix }) => {
        const row = rows.get(`${slice}:${suffix}`);
        return row === undefined ? [] : [row];
      })
      .toSorted(
        (left, right) => right.checkedAt.getTime() - left.checkedAt.getTime(),
      )
      .at(0);
    const cannotFit =
      refused !== undefined &&
      (proofAt === undefined || refused.checkedAt >= proofAt);
    const attempt = rows.get(publicationRecheckKey(slice));
    const recheck =
      attempt !== undefined &&
      (proofAt === undefined || attempt.checkedAt >= proofAt)
        ? attempt
        : undefined;
    return [
      {
        slice,
        row: observed ?? refused,
        cannotFit,
        wideDay: refused !== undefined,
        recheck,
        needsWiderBudget:
          (recheck?.reported ?? 0) >= PUBLICATION_LISTING_TIMEOUT_LIMIT,
      },
    ];
  });

export const publicationMonths = (first: string, last: string): string[] => {
  const months = [];
  for (
    let month = last;
    month >= first;
    month = movePublicationMonth(month, -1)
  ) {
    months.push(month);
  }
  return months;
};

const PUBLICATION_TURN_MS = 20 * 60_000;
export const PUBLICATION_LISTING_MS = 15 * 60_000;
export const PUBLICATION_SETTLEMENT_MS = 60_000;
export const PUBLICATION_APPLY_MS =
  PUBLICATION_TURN_MS - PUBLICATION_LISTING_MS - PUBLICATION_SETTLEMENT_MS;
// Three publisher requests, each with a gate slot and a wire-time allowance.
export const PUBLICATION_PAGE_ALLOWANCE_MS = 3 * (18_000 + 10_000);
