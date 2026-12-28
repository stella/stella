import type { TimeReviewRowData } from "@/features/time-review/time-approvals.logic";

/** A return being written, about the entry as it was when that began. */
export type ReturnDraft = {
  about: TimeReviewRowData;
  comment: string;
  /** The version last sent; null until then. */
  sent: TimeReviewRowData | null;
};

/** Whether the entry is another version than the one the return is about. */
export const isOutdated = (
  { about }: ReturnDraft,
  { updatedAt }: Pick<TimeReviewRowData, "updatedAt">,
): boolean => about.updatedAt !== updatedAt;
