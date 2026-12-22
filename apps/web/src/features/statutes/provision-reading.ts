import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  lastDayBefore,
  wordingDayOf,
} from "@stll/api-contract/statute-version";
import type { Block } from "@stll/legal-ast/document-ast";
import { chosenAnchors } from "@stll/legal-ast/provision-wording";
import type {
  AnchorReader,
  ProvisionWordingChoice,
} from "@stll/legal-ast/provision-wording";

export type StatuteTextVersion = {
  country: string;
  versionValidFrom: string | null;
  versionValidTo: string | null;
};

type VersionAnchorsOptions = {
  blocks: readonly Block[];
  version: StatuteTextVersion;
  wording: ProvisionWordingChoice;
};

/**
 * A reader of anchors for one consolidation. A day outside the consolidation's
 * own window is read as the nearest day inside it, as the API reads it.
 */
export const versionAnchors = ({
  blocks,
  version,
  wording,
}: VersionAnchorsOptions): AnchorReader =>
  chosenAnchors(
    { blocks, scheme: statuteAnchorSchemeFor(version.country) },
    wording.type === "on_day"
      ? { type: "on_day", day: wordingDayOf(version, wording.day) }
      : wording,
  );

/** The wording a reader who names no day is shown. */
export const wordingToday = (country: string): ProvisionWordingChoice => ({
  type: "on_day",
  day: legalToday(country),
});

type WordingDayInTextOptions = {
  blocks: readonly Block[];
  version: StatuteTextVersion;
  /** The provision or subdivision, by its number. */
  anchorId: string;
  wording: ProvisionWordingChoice;
};

/**
 * The day a link into a consolidation's text carries for the wording shown:
 * none where the text prints the provision undated. A wording picked off the
 * page is named by a day of its own.
 */
export const wordingDayInText = ({
  anchorId,
  blocks,
  version,
  wording,
}: WordingDayInTextOptions): string | undefined => {
  if (wording.type === "on_day") {
    const read = versionAnchors({ blocks, version, wording })(anchorId);
    return read.type === "applied" && read.wording === null
      ? undefined
      : wording.day;
  }
  const picked = blocks.find((block) => block.anchorId === wording.anchorId);
  const stated = picked?.type === "heading" ? picked.wording : undefined;
  const date = stated?.date ?? null;
  if (stated === undefined || date === null) {
    return undefined;
  }
  return stated.type === "from" ? date : lastDayBefore(date);
};
