import * as v from "valibot";

/** The metadata key of a row's {@link NoticeDate}. */
export const NOTICE_MODIFIED_AT_METADATA_KEY = "noticeModifiedAt";

const datedNotice = v.object({ type: v.literal("dated"), at: v.string() });
const undatedNotice = v.object({ type: v.literal("undated") });
const noticeDateSchema = v.variant("type", [
  datedNotice,
  undatedNotice,
  v.object({
    type: v.literal("unread"),
    reason: v.picklist(["absent", "damaged", "foreign", "pending", "refused"]),
    lastRead: v.optional(v.variant("type", [datedNotice, undatedNotice])),
  }),
]);

/**
 * When the publisher last changed the notice a row's facts were read from.
 * Every language version of an EU work states the date of the work's one
 * notice.
 * - `dated`: one UTC instant of a whole notice of this very work.
 * - `undated`: a whole notice of this work that states no single instant.
 * - `unread`: no notice was read for this work. That replaces no stored
 *   review: `lastRead` is the date of the notice they were read from, and is
 *   left out where the row never kept one. The notice was `damaged` or
 *   `foreign` (another work's), its request is `pending` or was `refused`, or
 *   it is `absent`: the row's payload holds none.
 *
 * A row without a value was parsed before the date was kept and waits for its
 * replay. Its notice may be the newest of its work, so the work's reviews are
 * held back until every language version states one.
 */
export type NoticeDate = v.InferOutput<typeof noticeDateSchema>;

/**
 * The metadata of a row whose publisher dates its notices. The date is
 * required, so a producer that leaves it out does not compile.
 */
export type NoticeDatedMetadata = Record<string, unknown> & {
  [NOTICE_MODIFIED_AT_METADATA_KEY]: NoticeDate;
};

/**
 * Whether a notice speaks for this work. `work` holds the CELEX a whole
 * notice was read for, and is empty for a damaged one.
 */
export const isNoticeOfWork = (
  work: readonly string[],
  celex: string,
): boolean => work.includes(celex);

/** The one owner of which parsed notice may date a row. */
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

const parsedNoticeDate = (metadata: Record<string, unknown> | null) => {
  const parsed = v.safeParse(
    noticeDateSchema,
    metadata?.[NOTICE_MODIFIED_AT_METADATA_KEY],
  );
  return parsed.success ? parsed.output : undefined;
};

/**
 * The metadata a row stores when it replaces `stored`. An observation that
 * read no notice leaves the row's reviews in place, so the date of the notice
 * they came from stays beside the new marker, however often that repeats.
 */
export const withLastReadNotice = (
  incoming: Record<string, unknown>,
  stored: Record<string, unknown> | null,
): Record<string, unknown> => {
  const date = parsedNoticeDate(incoming);
  const held = parsedNoticeDate(stored);
  if (date?.type !== "unread" || held === undefined) {
    return incoming;
  }
  const lastRead = held.type === "unread" ? held.lastRead : held;
  return lastRead === undefined
    ? incoming
    : {
        ...incoming,
        [NOTICE_MODIFIED_AT_METADATA_KEY]: {
          ...date,
          lastRead,
        } satisfies NoticeDate,
      };
};
