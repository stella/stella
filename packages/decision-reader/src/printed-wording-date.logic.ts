import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";

import type { ProvisionPreviewData } from "./reader-types";

/**
 * Whether the dated wording a preview shows has no such part as was cited: it
 * then shows the whole provision and names no cited anchor.
 */
export const lacksCitedPart = ({
  citedAnchorId,
  wordingOnDay,
}: Pick<ProvisionPreviewData, "citedAnchorId" | "wordingOnDay">): boolean =>
  citedAnchorId === null &&
  wordingOnDay !== undefined &&
  wordingOnDay.status !== "undated";

/** The date one printed wording states for itself. */
export type PrintedWordingDate = Pick<
  Extract<ProvisionWordingOnDay, { status: "undetermined" }>["printed"][number],
  "type" | "date"
>;

/**
 * The dates to print above a preview's blocks, by the block each printed
 * wording begins with: only where the day determines none of them, so all are
 * shown and none stands as the valid one.
 */
export const printedWordingDates = ({
  wordingOnDay,
}: Pick<ProvisionPreviewData, "wordingOnDay">): ReadonlyMap<
  string,
  PrintedWordingDate
> =>
  new Map(
    wordingOnDay?.status === "undetermined"
      ? wordingOnDay.printed.flatMap(({ firstBlockId, type, date }) =>
          firstBlockId === null ? [] : [[firstBlockId, { type, date }]],
        )
      : [],
  );
