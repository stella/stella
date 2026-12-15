/** The metadata key of a row's {@link NoticeDate}. */
export const NOTICE_MODIFIED_AT_METADATA_KEY = "noticeModifiedAt";

/**
 * When the publisher last changed the notice a row's facts were read from.
 * Every language version of an EU work states the date of the work's one
 * notice.
 * - `dated`: one UTC instant of a whole notice of this very work.
 * - `undated`: a whole notice of this work that states no single instant.
 * - `unread`: a damaged notice, or one of another work. It replaces no stored
 *   review, so the row's reviews are older than this notice and its date
 *   never speaks for them.
 *
 * A row parsed before the date was kept has no value at all.
 */
export type NoticeDate =
  | { type: "dated"; at: string }
  | { type: "undated" }
  | { type: "unread"; reason: "damaged" | "foreign" };

/**
 * Whether a notice speaks for this work. `work` holds the CELEX a whole
 * notice was read for, and is empty for a damaged one.
 */
export const isNoticeOfWork = (
  work: readonly string[],
  celex: string,
): boolean => work.includes(celex);

/** The one owner of which notice may date a row. */
export const noticeDateOf = ({
  celex,
  work,
  modifiedAt,
}: {
  celex: string;
  work: readonly string[];
  modifiedAt: string | undefined;
}): NoticeDate => {
  if (!isNoticeOfWork(work, celex)) {
    return {
      type: "unread",
      reason: work.length === 0 ? "damaged" : "foreign",
    };
  }
  return modifiedAt === undefined
    ? { type: "undated" }
    : { type: "dated", at: modifiedAt };
};
