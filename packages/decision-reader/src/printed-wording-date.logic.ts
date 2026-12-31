import { panic } from "better-result";

import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";
import { lastDayBefore } from "@stll/api-contract/statute-version";

import type { ReaderMessages } from "./reader-adapters";
import type { ProvisionPreviewData } from "./reader-types";

export const wordingFromLabel = (
  messages: ReaderMessages,
  from: string | null,
  end: LegislationWindowEnd,
) => {
  switch (end.type) {
    case "stated-until": {
      const date = messages.formatValidityDate(lastDayBefore(end.on));
      if (date === null) {
        return messages["statutes.wordingVersionUnknown"];
      }
      return from === null
        ? messages.statedUntil(date)
        : messages.wordingStatedUntil({ from, date });
    }
    case "open":
    case "ended":
    case "not-stated":
      return from === null
        ? messages["statutes.wordingVersionUnknown"]
        : messages.provisionEffectiveFrom(from);
    default:
      return panic("Unknown window end", end satisfies never);
  }
};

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
> & { windowEnd: LegislationWindowEnd };

/**
 * The dates to print above a preview's blocks, by the block each printed
 * wording begins with: only where the day determines none of them, so all are
 * shown and none stands as the valid one.
 */
export const printedWordingDates = (
  { wordingOnDay }: Pick<ProvisionPreviewData, "wordingOnDay">,
  windowEnd: LegislationWindowEnd,
): ReadonlyMap<string, PrintedWordingDate> =>
  new Map(
    wordingOnDay?.status === "undetermined"
      ? wordingOnDay.printed.flatMap(({ blockId, type, date }) =>
          blockId === null ? [] : [[blockId, { type, date, windowEnd }]],
        )
      : [],
  );
