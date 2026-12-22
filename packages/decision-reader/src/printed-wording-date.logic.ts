import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";

import type { ProvisionPreviewData } from "./reader-types";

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
