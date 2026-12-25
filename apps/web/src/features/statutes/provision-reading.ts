import type { LegislationWindowDispositionBasis } from "@stll/api-contract/legislation-expression";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  lastDayBefore,
  wordingDayOf,
} from "@stll/api-contract/statute-version";
import { resolveDocumentAnchor } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { anchorsRead, chosenAnchors } from "@stll/legal-ast/provision-wording";
import type {
  AnchorReader,
  ProvisionWordingChoice,
} from "@stll/legal-ast/provision-wording";

export type StatuteTextVersion = {
  country: string;
  versionValidFrom: string | null;
  versionValidTo: string | null;
  windowDispositionBasis: LegislationWindowDispositionBasis | null;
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

type PlaceInTextOptions = {
  /** The provision, by its number. */
  anchorId: string;
  /** The subdivision to open at, when one is asked for. */
  highlightAnchorId: string | undefined;
  blocks: readonly Block[];
  version: StatuteTextVersion;
  wording: ProvisionWordingChoice;
};

/**
 * Where a link into a consolidation's text opens the wording shown. A
 * provision printed undated is named as it was asked for. A dated one carries
 * the day, and is opened at the provision where its wording has no such
 * subdivision. A wording picked off the page is named by a day of its own.
 */
export const placeInText = ({
  anchorId,
  blocks,
  highlightAnchorId,
  version,
  wording,
}: PlaceInTextOptions): { anchorId: string; wordingDay?: string } => {
  if (wording.type === "printed") {
    const day = statedDay(blocks, wording.anchorId);
    return {
      anchorId: wording.anchorId,
      ...(day === undefined ? {} : { wordingDay: day }),
    };
  }
  const asked = highlightAnchorId ?? anchorId;
  const read = versionAnchors({ blocks, version, wording })(asked);
  if (read.type === "applied" && read.wording === null) {
    return { anchorId: asked };
  }
  const statute = { blocks, scheme: statuteAnchorSchemeFor(version.country) };
  const held = anchorsRead(read).some(
    (anchor) => resolveDocumentAnchor(statute, anchor) !== null,
  );
  return { anchorId: held ? asked : anchorId, wordingDay: wording.day };
};

/** A day the wording printed under this heading covers, by its own date. */
const statedDay = (
  blocks: readonly Block[],
  headingAnchorId: string,
): string | undefined => {
  const picked = blocks.find((block) => block.anchorId === headingAnchorId);
  const stated = picked?.type === "heading" ? picked.wording : undefined;
  const date = stated?.date ?? null;
  if (stated === undefined || date === null) {
    return undefined;
  }
  return stated.type === "from" ? date : lastDayBefore(date);
};
