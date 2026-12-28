/**
 * The Inbox: what waits for one person, as one list of rows. Shared by API
 * and clients, which show the same rows the count is made of.
 */

export const INBOX_LIST = {
  /** Waiting for the reader now; its length is the number in the menu. */
  NEEDS_YOU: "needs-you",
  /** Waiting for the reader, who asked to see it again on a later day. */
  LATER: "later",
  /** Passed on or asked for by the reader, and not finished yet. */
  WITH_OTHERS: "with-others",
  /** Finished, answered or seen in the last days. */
  DONE: "done",
} as const;
export type InboxList = (typeof INBOX_LIST)[keyof typeof INBOX_LIST];
export const INBOX_LISTS = [
  INBOX_LIST.NEEDS_YOU,
  INBOX_LIST.LATER,
  INBOX_LIST.WITH_OTHERS,
  INBOX_LIST.DONE,
] as const satisfies readonly InboxList[];

/** The headings the waiting rows stand under, in reading order. */
export const INBOX_GROUP = {
  OVERDUE: "overdue",
  TODAY: "today",
  NEXT_DAYS: "next-days",
  NO_DATE: "no-date",
} as const;
export type InboxGroup = (typeof INBOX_GROUP)[keyof typeof INBOX_GROUP];
export const INBOX_GROUPS = [
  INBOX_GROUP.OVERDUE,
  INBOX_GROUP.TODAY,
  INBOX_GROUP.NEXT_DAYS,
  INBOX_GROUP.NO_DATE,
] as const satisfies readonly InboxGroup[];

/** A dated task enters the list this many days before its day. */
export const INBOX_DAYS_AHEAD = 7;
/** How long a finished row can be found, and brought back, under Done. */
export const INBOX_DONE_DAYS = 30;

export const INBOX_ITEM_TYPE = {
  TASK: "task",
  SIGNAL: "signal",
} as const;
export type InboxItemType =
  (typeof INBOX_ITEM_TYPE)[keyof typeof INBOX_ITEM_TYPE];

/** Why a row is on the reader's list. */
export const INBOX_REASON = {
  /** Their task, or addressed to them by name. */
  YOURS: "yours",
  /** A colleague passed it on to them. */
  PASSED_ON: "passed-on",
  /** Nobody who can open the matter has it, so its people all see it. */
  NOBODYS: "nobodys",
} as const;
export type InboxReason = (typeof INBOX_REASON)[keyof typeof INBOX_REASON];
export const INBOX_REASONS = [
  INBOX_REASON.YOURS,
  INBOX_REASON.PASSED_ON,
  INBOX_REASON.NOBODYS,
] as const satisfies readonly InboxReason[];
