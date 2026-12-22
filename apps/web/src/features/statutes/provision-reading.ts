import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { wordingDayOf } from "@stll/api-contract/statute-version";
import type { AppliedAnchor, Block } from "@stll/legal-ast/document-ast";
import { chosenAnchors } from "@stll/legal-ast/provision-wording";
import type { ProvisionWordingChoice } from "@stll/legal-ast/provision-wording";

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
}: VersionAnchorsOptions): ((anchorId: string) => AppliedAnchor) =>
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
