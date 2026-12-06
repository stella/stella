/** Why a ratio is shown but not stated as complete or incomplete. */
export const CASE_LAW_COMPLETENESS_REASON = {
  /** The total is the length of the source's own listing, counted by us. */
  SELF_MEASURED: "self-measured",
  /** The total belongs to the fixed release the source reads. */
  SNAPSHOT_DENOMINATOR: "snapshot-denominator",
  /** The total was recorded by hand. */
  OPERATOR_STATED: "operator-stated",
  /** The total is a round figure the publisher's query may have capped. */
  WINDOW_SUSPECT: "window-suspect",
  /** More decisions are held than the total says exist. */
  HELD_EXCEEDS_PUBLISHED: "held-exceeds-published",
  /** The adapter declares that its publisher counts another unit. */
  UNITS_DIFFER: "units-differ",
  /** The corpus count is older than its freshness window. */
  HELD_COUNT_STALE: "held-count-stale",
  /** The publisher's total is older than its freshness window. */
  PUBLISHED_COUNT_STALE: "published-count-stale",
  /** There is no recorded successful read for this polled total. */
  PUBLISHED_COUNT_READ_NOT_RECORDED: "published-count-read-not-recorded",
  /** The latest attempts to read the publisher's total failed. */
  PUBLISHED_COUNT_UNREADABLE: "published-count-unreadable",
  /** The source is not current, so its counts say nothing about today. */
  UPDATES_NOT_CURRENT: "updates-not-current",
} as const;
