import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";

import type { caseLawCorpusStatusOptions } from "@/features/case-law/queries/decisions";
import type { TranslationKey } from "@/i18n/types";

type CaseLawCorpusStatus = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof caseLawCorpusStatusOptions>["queryFn"]>
  >
>;

type CaseLawStatusSource = CaseLawCorpusStatus["sources"][number];

/**
 * What the badge says, as a statement about the data: the subject and how
 * fresh it is. A state that is judged by a sync states when the country's
 * case law last changed and how many sources lag behind it; the others say
 * why there is no such instant.
 */
type CaseLawFreshnessHeadline =
  | { type: "synced"; latestSourceSyncAt: string; sourcesBehind: number }
  | { type: "unsynced"; key: TranslationKey };

type SyncedHealth = "current" | "delayed" | "stalled";

const UNSYNCED_FRESHNESS_KEYS = {
  disabled: "caseLaw.freshness.disabled",
  snapshot: "caseLaw.freshness.snapshot",
  unknown: "caseLaw.freshness.unknown",
} as const satisfies Record<
  Exclude<CaseLawCorpusStatus["health"], SyncedHealth>,
  TranslationKey
>;

export const caseLawFreshnessHeadline = ({
  health,
  latestSourceSyncAt,
  sourcesBehind,
}: Pick<
  CaseLawCorpusStatus,
  "health" | "latestSourceSyncAt" | "sourcesBehind"
>): CaseLawFreshnessHeadline => {
  switch (health) {
    case "current":
    case "delayed":
    case "stalled":
      // A country whose sources expected to update never synced is behind
      // with no instant to state.
      return latestSourceSyncAt === null
        ? { type: "unsynced", key: UNSYNCED_FRESHNESS_KEYS.unknown }
        : { type: "synced", latestSourceSyncAt, sourcesBehind };
    case "disabled":
    case "snapshot":
    case "unknown":
      return { type: "unsynced", key: UNSYNCED_FRESHNESS_KEYS[health] };
    default:
      health satisfies never;
      return panic("Unhandled case-law health");
  }
};

/** How many behind sources the popover names before it points to coverage. */
export const SOURCES_BEHIND_SHOWN = 4;

type CaseLawSourcesBehind = {
  /** Sources expected to keep syncing: neither switched off nor fixed releases. */
  tracked: number;
  /** Of those, the ones that are current. */
  current: number;
  /** The rest, oldest sync first, a source that never synced before all. */
  behind: readonly CaseLawStatusSource[];
};

/**
 * The reader's next question after the headline: which sources are behind
 * it and since when. A switched-off source and a fixed release are not
 * behind anything, so they are neither counted nor listed.
 */
export const caseLawSourcesBehind = (
  sources: readonly CaseLawStatusSource[],
): CaseLawSourcesBehind => {
  const tracked = sources.filter(
    ({ health }) => health.state !== "disabled" && health.state !== "snapshot",
  );
  const behind = tracked
    .filter(({ health }) => health.state !== "current")
    // ISO 8601 UTC instants compare correctly as strings.
    .toSorted(({ lastSyncAt: left }, { lastSyncAt: right }) => {
      if (left === null) {
        return right === null ? 0 : -1;
      }
      return right === null ? 1 : compareCodeUnit(left, right);
    });
  return {
    tracked: tracked.length,
    current: tracked.length - behind.length,
    behind,
  };
};
