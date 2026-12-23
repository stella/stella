import { panic } from "better-result";

import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";
import { STATUTE_WORDING_DAY_PARAM } from "@stll/api-contract/statute-route";
import { lacksCitedPart } from "@stll/decision-reader/printed-wording-date.logic";

type ProvisionInTextOptions = {
  /** The provision or subdivision, by its number. */
  anchorId: string;
  /** The day it is read for, where its printed wordings are known as dated. */
  wordingDay: string | undefined;
};

/**
 * Where in a consolidation's text a link opens a provision: its number, and
 * the day only where the text prints it in dated wordings. A link made before
 * anything of the text was read leaves the day out, and the page decides.
 */
export const provisionInText = ({
  anchorId,
  wordingDay,
}: ProvisionInTextOptions) => ({
  hash: anchorId,
  search:
    wordingDay === undefined ? {} : { [STATUTE_WORDING_DAY_PARAM]: wordingDay },
});

/** The day a link carries for a provision whose preview may have been read. */
export const previewWordingDay = (
  preview: { wordingOnDay?: ProvisionWordingOnDay | undefined } | null,
  day: string,
): string | undefined => {
  const status = preview?.wordingOnDay?.status;
  switch (status) {
    case "dated":
    case "undetermined":
      return day;
    case "undated":
    case undefined:
      return undefined;
    default:
      status satisfies never;
      return panic("Unhandled wording status");
  }
};

type ProvisionAsReadOptions = {
  /** The provision's number. */
  anchorId: string;
  /** The subdivision cited, when one is. */
  citedAnchorId: string | undefined;
  day: string;
  /** What the preview beside the link shows; null before it is read. */
  preview: {
    citedAnchorId: string | null;
    wordingOnDay?: ProvisionWordingOnDay | undefined;
  } | null;
};

/**
 * Where a link opens the provision its preview shows: on the preview's day
 * where the wordings are dated, and at the provision itself where the wording
 * of that day has no such subdivision.
 */
export const provisionAsRead = ({
  anchorId,
  citedAnchorId,
  day,
  preview,
}: ProvisionAsReadOptions) =>
  provisionInText({
    anchorId:
      preview !== null && lacksCitedPart(preview)
        ? anchorId
        : (citedAnchorId ?? anchorId),
    wordingDay: previewWordingDay(preview, day),
  });
